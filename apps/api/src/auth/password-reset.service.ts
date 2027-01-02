import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { JsonWebTokenError, JwtService } from '@nestjs/jwt';
import { InjectThrottlerStorage, type ThrottlerStorage } from '@nestjs/throttler';
import { createHash, createHmac } from 'node:crypto';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma.service';
import { BidGateway } from '../realtime/bid.gateway';
import { hashPassword, retryOnDeadlock } from './auth.service';
import { isErased } from './erased-user';

const HOUR = 60 * 60; // seconds. A link works this long
const LINKS_PER_HOUR = 5; // for one account, from all visitors together

interface Account { id: bigint; email: string; password: string }

/**
 * The key of a link contains the password and the address of the account. When either changes, every older
 * link stops working, so a link works once and nothing has to be stored.
 */
const linkSecret = ({ email, password }: Account) =>
  createHmac('sha256', process.env.JWT_SECRET ?? 'change-me-in-production').update(`reset-password\n${email}\n${password}`).digest('hex');

@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly email: EmailService,
    private readonly live: BidGateway,
    @InjectThrottlerStorage() private readonly hits: ThrottlerStorage,
  ) {}

  /** Sends a link when there is such an account. The caller learns nothing about that, also not from the time it takes. */
  async sendLink(email: string): Promise<void> {
    if (!this.email.enabled) throw new ServiceUnavailableException('E-mail cannot be sent right now.');
    const user = await this.account({ email });
    if (!user) return;

    // Nobody can fill a mailbox. Whoever is stopped here was sent five links that still work: a used one changes
    // the key, and the count starts again. (Letters that the mail server refused count too.)
    const links = createHash('sha256').update(linkSecret(user)).digest('hex');
    const { isBlocked } = await this.hits.increment(`password-reset:${links}`, HOUR * 1000, LINKS_PER_HOUR, 0, 'default');
    if (isBlocked) return;

    const token = this.jwt.sign({ sub: Number(user.id) }, { secret: linkSecret(user), expiresIn: HOUR });
    // To the stored address, never to the typed one: the database ignores case and accents when it compares,
    // so the typed one can be the mailbox of somebody else.
    void this.email.sendPasswordReset(user.email, token)
      .catch((error: Error) => this.logger.warn(`Password e-mail of user ${user.id} failed: ${error.message}`));
  }

  /** Sets the password and ends every session of the account, in both applications. Returns the id of the account. */
  async reset(token: string, password: string): Promise<number> {
    const user = await this.owner(token);
    const hash = user && await hashPassword(password);
    const done = hash && await retryOnDeadlock(() => this.prisma.$transaction(async (tx) => {
      const now = new Date();
      // The old password in the condition: of two requests with the same link only one succeeds.
      const { count } = await tx.user.updateMany({
        where: { id: user.id, email: user.email, password: user.password },
        data: { password: hash, remember_token: null, updated_at: now },
      });
      if (count === 0) return false;
      await tx.user.updateMany({ where: { id: user.id, email_verified_at: null }, data: { email_verified_at: now } }); // the link was in this mailbox
      // Deleted, not revoked: a revoked token that comes back means theft and would end the new sessions too.
      await tx.refresh_tokens.deleteMany({ where: { user_id: user.id } });
      await tx.sessions.deleteMany({ where: { user_id: user.id } });
      await tx.personal_access_tokens.deleteMany({ where: { tokenable_type: 'App\\Models\\User', tokenable_id: user.id } });
      return true;
    }, { isolationLevel: 'ReadCommitted' }));
    if (!done) throw new BadRequestException('This link is wrong or too old, or it was used already.');

    // Access tokens stop by themselves, because they carry a mark of the old password.
    await this.live.disconnectUser(Number(user.id))
      .catch((error: Error) => this.logger.warn(`Live connections of user ${user.id} were not ended: ${error.message}`));
    void this.email.sendPasswordChanged(user.email)
      .catch((error: Error) => this.logger.warn(`E-mail about the new password of user ${user.id} failed: ${error.message}`));
    return Number(user.id);
  }

  /** The account that a link was made for, or null when the link does not work. */
  private async owner(token: string): Promise<Account | null> {
    try {
      const id = this.jwt.decode<{ sub?: unknown } | null>(token)?.sub; // throws when only a part of the link is damaged
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return null;
      const user = await this.account({ id: BigInt(id) });
      return user && this.jwt.verify(token, { secret: linkSecret(user) }) ? user : null;
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof JsonWebTokenError) return null;
      throw error; // the database is away: the link may be good
    }
  }

  private async account(where: { id: bigint } | { email: string }): Promise<Account | null> {
    const user = await this.prisma.user.findUnique({ where, select: { id: true, email: true, password: true } });
    return user && !isErased(user.email) ? user : null;
  }
}
