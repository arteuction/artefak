import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  ForbiddenException,
  BadRequestException,
  Logger, NotFoundException, ServiceUnavailableException, UnprocessableEntityException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { EmailService } from '../email/email.service';
import { AuthenticatedUser, CheckedUser, JwtPayload, TokenPair, UserRole } from './auth.types';
import { isErased } from './erased-user';
import { passwordMark } from './password-mark';

const ACCESS_TOKEN_TTL  = 15 * 60;         // 15 minutes
const REFRESH_TOKEN_TTL = 30 * 24 * 3600;  // 30 days
const USED_TOKEN_SECONDS = 20;             // how long a used refresh token still works

/** Its own key, so that a link from an e-mail can never be used as an access token. */
const verificationSecret = () =>
  crypto.createHmac('sha256', process.env.JWT_SECRET ?? 'change-me-in-production').update('verify-email').digest('hex');

/** MariaDB ends one of two deadlocked transactions with error 1213 and expects a retry. */
export async function retryOnDeadlock<T>(run: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err: any) {
      const deadlock = err?.code === 'P2034' || /deadlock|1213/i.test(String(err?.message));
      if (!deadlock || attempt === attempts) throw err;
    }
  }
}

/**
 * PHP's password_hash() produces $2y$ prefixed bcrypt hashes.
 * Node's bcrypt library only accepts $2b$ and silently returns false for $2y$.
 * This shim normalises the prefix in memory — the stored hash is never modified.
 * Reference: https://github.com/kelektiv/node.bcrypt.js#readme (compatibility notes)
 */
function normalizeBcryptHash(hash: string): string {
  return hash.startsWith('$2y$') ? '$2b$' + hash.slice(4) : hash;
}

export const samePassword = (password: string, hash: string): Promise<boolean> => bcrypt.compare(password, normalizeBcryptHash(hash));

/** Stored with the prefix of PHP: both applications read this table, and Laravel refuses `$2b$`. */
export const hashPassword = async (password: string): Promise<string> => '$2y$' + (await bcrypt.hash(password, 12)).slice(4);

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly email: EmailService,
  ) {}

  // â”€â”€ Credential validation â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  async validateCredentials(email: string, password: string): Promise<CheckedUser> {
    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, role: true, password: true, email_verified_at: true },
    });

    if (!user) {
      // Constant-time comparison to prevent user-enumeration via timing
      await bcrypt.compare(password, '$2b$12$invalidhashplaceholderXXXXXXXXXXXXXXXXXXXXXXXXXX');
      throw new UnauthorizedException('Invalid credentials');
    }

    const valid = await samePassword(password, user.password);
    if (!valid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    return {
      id: Number(user.id),
      email: user.email,
      role: user.role as UserRole,
      emailVerifiedAt: user.email_verified_at,
      passwordHash: user.password,
    };
  }

  // â”€â”€ Token issuance â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  /**
   * Opens a session only while `passwordHash` is still the password: its check is slow, so somebody can change
   * the password meanwhile. Alone, the statement waits for such a change. In a transaction the caller has
   * already locked the session that this one replaces.
   */
  async issueTokenPair(user: CheckedUser, tx?: Prisma.TransactionClient): Promise<TokenPair> {
    const payload: JwtPayload = { sub: user.id, email: user.email, role: user.role, pwd: passwordMark(user.passwordHash) };

    const accessToken = this.jwt.sign(payload, {
      expiresIn: ACCESS_TOKEN_TTL,
      secret: process.env.JWT_SECRET ?? 'change-me-in-production',
    });

    // Opaque random token — always unique, never deterministic
    const refreshToken = crypto.randomBytes(48).toString('hex');
    const refreshHash  = crypto.createHash('sha256').update(refreshToken).digest('hex');
    const expiresAt    = new Date(Date.now() + REFRESH_TOKEN_TTL * 1000);

    const stored = await (tx ?? this.prisma).$executeRaw`
      INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
      SELECT id, ${refreshHash}, ${expiresAt} FROM users WHERE id = ${user.id} AND password = ${user.passwordHash}
      ${tx ? Prisma.empty : Prisma.sql`LOCK IN SHARE MODE`}
    `;
    if (stored === 0) throw new UnauthorizedException('Invalid credentials');

    return { accessToken, refreshToken };
  }

  // â”€â”€ Refresh token rotation â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  /**
   * Exchanges a refresh token for a new pair. The owner comes from the stored row, never from the caller.
   * A page that is reloaded or loses its connection may never get the answer, and then sends the same
   * token again. So a token works for a few more seconds after its use. After that, a second use means theft.
   */
  async rotateRefreshToken(incomingRefreshToken: string): Promise<TokenPair> {
    const tokenHash = crypto.createHash('sha256').update(incomingRefreshToken).digest('hex');

    const [row] = await this.prisma.$queryRaw<
      Array<{ id: bigint; user_id: bigint; revoked_at: Date | null; expires_at: Date }>
    >`
      SELECT id, user_id, revoked_at, expires_at
      FROM refresh_tokens
      WHERE token_hash = ${tokenHash}
      LIMIT 1
    `;
    if (!row) throw new UnauthorizedException('Refresh token not found');
    if (row.revoked_at === null && new Date(row.expires_at) < new Date())
      throw new UnauthorizedException('Refresh token expired');

    const pair = await retryOnDeadlock(() => this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE refresh_tokens SET revoked_at = UTC_TIMESTAMP() WHERE id = ${row.id} AND revoked_at IS NULL`;
      const usable = await tx.$queryRaw<unknown[]>`
        SELECT id FROM refresh_tokens
        WHERE id = ${row.id} AND expires_at > UTC_TIMESTAMP() AND revoked_at >= UTC_TIMESTAMP() - INTERVAL ${USED_TOKEN_SECONDS} SECOND
        FOR UPDATE
      `;
      if (usable.length === 0) return null;

      const user = await tx.user.findUnique({
        where: { id: row.user_id },
        select: { id: true, email: true, role: true, email_verified_at: true, password: true },
      });
      if (!user || isErased(user.email)) throw new UnauthorizedException('User not found');

      return this.issueTokenPair({
        id: Number(user.id),
        email: user.email,
        role: user.role as UserRole,
        emailVerifiedAt: user.email_verified_at,
        passwordHash: user.password,
      }, tx);
    }, { isolationLevel: 'ReadCommitted' }));

    if (pair === null) {
      // Deleted since it was read: somebody has just changed the password or signed out everywhere. The new sessions stay.
      if (await this.prisma.refresh_tokens.count({ where: { id: row.id } }) === 0) throw new UnauthorizedException('Refresh token not found');
      // A used token came back: assume theft and end every session of its owner.
      await retryOnDeadlock(() => this.revokeAllForUser(Number(row.user_id)));
      throw new ForbiddenException('Refresh token reuse detected');
    }
    return pair;
  }

  // â”€â”€ Logout â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  async revokeToken(incomingRefreshToken: string): Promise<void> {
    const tokenHash = crypto.createHash('sha256').update(incomingRefreshToken).digest('hex');
    await this.prisma.$executeRaw`
      UPDATE refresh_tokens
      SET revoked_at = UTC_TIMESTAMP(), expires_at = UTC_TIMESTAMP()
      WHERE token_hash = ${tokenHash} AND revoked_at IS NULL
    `;
  }

  async revokeAllForUser(userId: number): Promise<void> {
    // Also the tokens that were just used: they expire now, so they get no more seconds.
    await this.prisma.$executeRaw`
      UPDATE refresh_tokens
      SET revoked_at = COALESCE(revoked_at, UTC_TIMESTAMP()), expires_at = UTC_TIMESTAMP()
      WHERE user_id = ${userId} AND expires_at > UTC_TIMESTAMP()
    `;
  }

  // â”€â”€ Registration â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  async register(
    name: string,
    email: string,
    password: string,
  ): Promise<CheckedUser> {
    if (isErased(email)) throw new UnprocessableEntityException('This e-mail address cannot be used.');
    if (await this.prisma.user.findUnique({ where: { email }, select: { id: true } })) throw new ConflictException('Email already registered');

    const now = new Date();
    const passwordHash = await hashPassword(password);
    const user = await this.prisma.user.create({
      data: { name, email, password: passwordHash, role: 'buyer', created_at: now, updated_at: now },
      select: { id: true, email: true, role: true },
    }).catch((error: { code?: string }) => {
      throw error.code === 'P2002' ? new ConflictException('Email already registered') : error; // two requests at once
    });

    // The account works without the message, and the user can ask for it again.
    if (this.email.enabled) {
      void this.email.sendEmailVerification(email, this.verificationToken(user.id, email))
        .catch((error: Error) => this.logger.warn(`Confirmation e-mail of user ${user.id} failed: ${error.message}`));
    }

    return { id: Number(user.id), email: user.email, role: user.role as UserRole, emailVerifiedAt: null, passwordHash };
  }

  // ── Email verification ────────────────────────────────────────────────────────

  /** The code goes only to the mailbox. In the answer it would let anybody confirm any address. */
  async sendVerificationEmail(userId: number): Promise<{ sent: true }> {
    const user = await this.prisma.user.findUnique({
      where: { id: BigInt(userId) },
      select: { id: true, email: true, email_verified_at: true },
    });
    if (!user) throw new NotFoundException('User not found');
    if (user.email_verified_at) throw new BadRequestException('Email already verified');
    if (!this.email.enabled) throw new ServiceUnavailableException('E-mail cannot be sent right now.');

    try {
      await this.email.sendEmailVerification(user.email, this.verificationToken(user.id, user.email));
    } catch (error) {
      this.logger.warn(`Confirmation e-mail of user ${user.id} failed: ${(error as Error).message}`);
      throw new ServiceUnavailableException('The e-mail could not be sent. Please try again later.');
    }
    return { sent: true };
  }

  async verifyEmail(token: string): Promise<{ verified: true }> {
    let claim: { sub: number; email: string };
    try {
      claim = this.jwt.verify(token, { secret: verificationSecret() });
    } catch {
      throw new BadRequestException('Invalid or expired verification link');
    }
    // A link to an address that the account no longer has confirms nothing.
    const user = await this.prisma.user.findFirst({ where: { id: BigInt(claim.sub), email: claim.email }, select: { id: true, email_verified_at: true } });
    if (!user) throw new BadRequestException('Invalid or expired verification link');
    if (!user.email_verified_at) await this.prisma.user.update({ where: { id: user.id }, data: { email_verified_at: new Date() } });
    return { verified: true }; // also when the link is opened twice
  }

  /** Signed and short-lived, so nothing has to be stored. */
  private verificationToken(id: bigint, email: string): string {
    return this.jwt.sign({ sub: Number(id), email }, { secret: verificationSecret(), expiresIn: '24h' });
  }

  // ── Auth audit log ────────────────────────────────────────────────────────────

  async logAuthEvent(
    userId: number,
    action: string,
    ipAddress?: string,
  ): Promise<void> {
    // admin_audit_log schema: actor_id, subject_type, subject_id, action, payload
    try {
      const payload = JSON.stringify({ ip: ipAddress ?? 'unknown' });
      await this.prisma.$executeRaw`
        INSERT INTO admin_audit_log (actor_id, subject_type, subject_id, action, payload, created_at)
        VALUES (${userId}, 'User', ${userId}, ${action}, ${payload}, UTC_TIMESTAMP())
      `;
    } catch {
      // Audit log failure must not block authentication
    }
  }
}

