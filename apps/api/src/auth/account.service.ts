import {
  BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, Logger, ServiceUnavailableException, UnprocessableEntityException,
} from '@nestjs/common';
import { JsonWebTokenError, JwtService } from '@nestjs/jwt';
import { InjectThrottlerStorage, type ThrottlerStorage } from '@nestjs/throttler';
import { createHmac } from 'node:crypto';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma.service';
import { BidGateway } from '../realtime/bid.gateway';
import { retryOnDeadlock, samePassword } from './auth.service';
import type { CheckedUser, UserRole } from './auth.types';
import { isErased } from './erased-user';
import { endSessions, replacePassword } from './replace-password';

const HOUR = 60 * 60; // seconds. A link works this long
const TRIES_PER_HOUR = 10; // of the current password of one account
const USER = { id: true, email: true, password: true, role: true, email_verified_at: true } as const;

/** As for a forgotten password: a link stops working when the address or the password changes, so it works once. */
const linkSecret = ({ email, password }: { email: string; password: string }) =>
  createHmac('sha256', process.env.JWT_SECRET ?? 'change-me-in-production').update(`change-email\n${email}\n${password}`).digest('hex');

/** What people change about their own account. The important steps ask for the current password again, because a computer can be left alone. */
@Injectable()
export class AccountService {
  private readonly logger = new Logger(AccountService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly email: EmailService,
    private readonly live: BidGateway,
    @InjectThrottlerStorage() private readonly hits: ThrottlerStorage,
  ) {}

  /** Refuses a wrong password. Not with 401, which means that the session has ended. */
  async confirm(userId: number, password: unknown) {
    if (typeof password !== 'string' || !password) throw new BadRequestException('Please enter your current password.');
    const { isBlocked } = await this.hits.increment(`current-password:${userId}`, HOUR * 1000, TRIES_PER_HOUR, 0, 'default');
    if (isBlocked) throw new HttpException('Too many attempts. Please try again in an hour.', HttpStatus.TOO_MANY_REQUESTS);
    const user = await this.prisma.user.findUnique({ where: { id: BigInt(userId) }, select: USER });
    if (!user || isErased(user.email) || !(await samePassword(password, user.password))) throw new UnprocessableEntityException('Your current password is wrong.');
    return user;
  }

  /** Every other device is signed out. The caller opens a new session for this one. */
  async changePassword(userId: number, current: unknown, password: string): Promise<CheckedUser> {
    const user = await this.confirm(userId, current);
    if (current === password) throw new UnprocessableEntityException('This is your current password. Please choose another one.');
    const passwordHash = await replacePassword(this.prisma, user, password, false);
    if (!passwordHash) throw new ConflictException('Your account has just been changed somewhere else. Please sign in again.');

    await this.live.disconnectUser(userId)
      .catch((error: Error) => this.logger.warn(`Live connections of user ${userId} were not ended: ${error.message}`));
    if (this.email.enabled) void this.email.sendPasswordChanged(user.email, false)
      .catch((error: Error) => this.logger.warn(`E-mail about the new password of user ${userId} failed: ${error.message}`));
    return { id: userId, email: user.email, role: user.role as UserRole, emailVerifiedAt: user.email_verified_at, passwordHash };
  }

  /** Also this device. An access token that was given out before still works until it ends, at most 15 minutes. */
  async signOutEverywhere(userId: number): Promise<void> {
    const id = BigInt(userId);
    await retryOnDeadlock(() => this.prisma.$transaction(async (tx) => {
      await tx.user.updateMany({ where: { id }, data: { remember_token: null } });
      await endSessions(tx, id);
    }, { isolationLevel: 'ReadCommitted' }));
    await this.live.disconnectUser(userId)
      .catch((error: Error) => this.logger.warn(`Live connections of user ${userId} were not ended: ${error.message}`));
  }

  /** The address changes only when its owner opens the link that is sent to it. */
  async sendEmailLink(userId: number, password: unknown, email: string): Promise<void> {
    if (!this.email.enabled) throw new ServiceUnavailableException('E-mail cannot be sent right now.');
    const user = await this.confirm(userId, password);
    if (isErased(email)) throw new UnprocessableEntityException('This e-mail address cannot be used.');
    if (user.email === email) throw new UnprocessableEntityException('This is your address already.');
    await this.assertFree(email, user.id);
    const token = this.jwt.sign({ sub: userId, email }, { secret: linkSecret(user), expiresIn: HOUR });
    try {
      await this.email.sendEmailChange(email, token);
    } catch (error) {
      this.logger.warn(`E-mail for the new address of user ${userId} failed: ${(error as Error).message}`);
      throw new ServiceUnavailableException('The e-mail could not be sent. Please try again later.');
    }
  }

  /**
   * Opened from the new mailbox by somebody who is signed in to the account. The link alone is not enough: after
   * a typing mistake it is in the mailbox of a stranger, who could then ask for a new password and take the account.
   */
  async confirmEmail(userId: number, token: string): Promise<void> {
    const found = await this.owner(token);
    if (!found) throw new BadRequestException('This link is wrong or too old, or it was used already.');
    if (Number(found.user.id) !== userId) throw new ForbiddenException('This link is for another account. Please sign in to that one first.');
    const { user, email } = found;
    await this.assertFree(email, user.id);
    const now = new Date();
    const { count } = await this.prisma.user.updateMany({
      where: { id: user.id, email: user.email, password: user.password }, data: { email, email_verified_at: now, updated_at: now },
    }).catch((error: { code?: string }) => {
      throw error.code === 'P2002' ? new ConflictException('This address belongs to another account.') : error; // two people at once
    });
    if (count === 0) throw new BadRequestException('This link is wrong or too old, or it was used already.');
    await this.prisma.password_reset_tokens.deleteMany({ where: { email: user.email } });
    if (this.email.enabled) void this.email.sendEmailChanged(user.email)
      .catch((error: Error) => this.logger.warn(`E-mail to the old address of user ${user.id} failed: ${error.message}`));
  }

  private async assertFree(email: string, userId: bigint): Promise<void> {
    const owner = await this.prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (owner && owner.id !== userId) throw new ConflictException('This address belongs to another account.');
  }

  /** The account and the new address of a link, or null when the link does not work. */
  private async owner(token: string) {
    try {
      const id = this.jwt.decode<{ sub?: unknown } | null>(token)?.sub; // throws when only a part of the link is damaged
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return null;
      const user = await this.prisma.user.findUnique({ where: { id: BigInt(id) }, select: USER });
      if (!user || isErased(user.email)) return null;
      return { user, email: this.jwt.verify<{ email: string }>(token, { secret: linkSecret(user) }).email };
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof JsonWebTokenError) return null;
      throw error; // the database is away: the link may be good
    }
  }
}
