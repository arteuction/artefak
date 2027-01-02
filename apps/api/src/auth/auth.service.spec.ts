/**
 * Phase 0.3V — AuthService unit tests
 *
 * AS1  validateCredentials — user not found: throws UnauthorizedException
 * AS2  validateCredentials — wrong password: throws UnauthorizedException
 * AS3  validateCredentials — correct credentials: returns AuthenticatedUser
 * AS4  register — email exists: throws ConflictException
 * AS5  register — new email: creates user and returns CheckedUser
 * AS6  rotateRefreshToken — token not found: throws UnauthorizedException
 * AS7  rotateRefreshToken — token revoked: throws ForbiddenException
 * AS8  rotateRefreshToken — token expired: throws UnauthorizedException
 * AS9  revokeToken — calls $executeRaw
 * AS10 revokeAllForUser — calls $executeRaw
 * AS11 sendVerificationEmail — already verified: throws BadRequestException
 * AS12 sendVerificationEmail — unverified: sends the code, and never returns it
 * AS13 verifyEmail — invalid token: throws BadRequestException
 * AS14 verifyEmail — valid token: returns { verified: true }
 * AS15 sendVerificationEmail — user not found: throws NotFoundException
 * AS16 rotateRefreshToken — user deleted after rotation: throws UnauthorizedException
 * AS17 verifyEmail — expired token: throws BadRequestException
 * AS18 validateCredentials — PHP $2y$ hash: authenticates correctly (bcrypt normalization)
 * AS19 validateCredentials — PHP $2y$ hash wrong password: throws UnauthorizedException
 * AS20 validateCredentials — standard $2b$ hash: still authenticates correctly
 */

import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import {
  UnauthorizedException, ConflictException, ForbiddenException, BadRequestException, NotFoundException,
  ServiceUnavailableException, UnprocessableEntityException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import { PrismaService } from '../prisma.service';
import { EmailService } from '../email/email.service';

const HASH = bcrypt.hashSync('password123', 12);

const STUB_USER = {
  id: BigInt(1), email: 'user@test.com', role: 'buyer',
  password: HASH, email_verified_at: new Date(),
};

const fn = () => jest.fn() as any;
const mockPrisma = {
  user: { findUnique: fn(), findFirst: fn(), create: fn(), update: fn() },
  refresh_tokens: { count: fn() },
  $executeRaw: fn(),
  $queryRaw: fn(),
  $transaction: fn(),
};

const jwt = new JwtService({ secret: 'access-secret-0123456789' });
const mockEmail = { enabled: true, sendEmailVerification: jest.fn(async () => void 0) as any };

describe('Phase 0.3V — AuthService', () => {
  let svc: AuthService;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: JwtService, useValue: jwt },
        { provide: EmailService, useValue: mockEmail },
      ],
    }).compile();
    svc = module.get(AuthService);
  });

  beforeEach(() => {
    jest.resetAllMocks();
    mockEmail.enabled = true;
    mockEmail.sendEmailVerification.mockResolvedValue(undefined);
    mockPrisma.$transaction.mockImplementation((run: any) => run(mockPrisma));
  });

  it('AS1: validateCredentials — user not found: throws UnauthorizedException', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce(null);
    await expect(svc.validateCredentials('missing@test.com', 'pass')).rejects.toThrow(UnauthorizedException);
  });

  it('AS2: validateCredentials — wrong password: throws UnauthorizedException', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce(STUB_USER);
    await expect(svc.validateCredentials('user@test.com', 'wrongpass')).rejects.toThrow(UnauthorizedException);
  });

  it('AS3: validateCredentials — correct credentials: returns user', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce(STUB_USER);
    const result = await svc.validateCredentials('user@test.com', 'password123');
    expect(result.id).toBe(1);
    expect(result.email).toBe('user@test.com');
    expect(result.role).toBe('buyer');
  });

  it('AS4: register — email exists: throws ConflictException', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce(STUB_USER);
    await expect(svc.register('Test', 'user@test.com', 'password123')).rejects.toThrow(ConflictException);
  });

  it('AS5: register — new email: creates a buyer and sends the confirmation link', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce(null);
    mockPrisma.user.create.mockResolvedValueOnce(STUB_USER);
    const result = await svc.register('Test', 'user@test.com', 'password123');
    const { data } = mockPrisma.user.create.mock.calls[0][0];
    expect(result).toEqual({ id: 1, email: 'user@test.com', role: 'buyer', emailVerifiedAt: null, passwordHash: data.password });
    expect(data).toMatchObject({ role: 'buyer', email: 'user@test.com', password: expect.stringMatching(/^\$2y\$12\$/) });
    expect(mockEmail.sendEmailVerification).toHaveBeenCalledWith('user@test.com', expect.any(String));
  });

  it('AS5c: register — works when the message cannot be sent', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce(null);
    mockPrisma.user.create.mockResolvedValueOnce(STUB_USER);
    mockEmail.sendEmailVerification.mockRejectedValueOnce(new Error('SMTP down'));
    await expect(svc.register('Test', 'user@test.com', 'password123')).resolves.toMatchObject({ id: 1 });
  });

  it('AS5d: register — the second of two simultaneous requests is a conflict', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce(null);
    mockPrisma.user.create.mockRejectedValueOnce(Object.assign(new Error('Unique'), { code: 'P2002' }));
    await expect(svc.register('Test', 'user@test.com', 'password123')).rejects.toThrow(ConflictException);
  });

  it('AS5b: register — refuses the addresses of erased accounts', async () => {
    await expect(svc.register('Test', 'erased_user_57@Erased.invalid', 'password123')).rejects.toThrow(UnprocessableEntityException);
    expect(mockPrisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('AS6: rotateRefreshToken — token not found: throws UnauthorizedException', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([]);
    await expect(svc.rotateRefreshToken('bad-token')).rejects.toThrow(UnauthorizedException);
  });

  it('AS7: rotateRefreshToken — token revoked: throws ForbiddenException', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{
      id: 1, user_id: 1, revoked_at: new Date(), expires_at: new Date(Date.now() + 10000),
    }]);
    mockPrisma.$queryRaw.mockResolvedValueOnce([]); // used too long ago
    mockPrisma.$executeRaw.mockResolvedValue(1);
    mockPrisma.refresh_tokens.count.mockResolvedValueOnce(1);
    await expect(svc.rotateRefreshToken('revoked-token')).rejects.toThrow(ForbiddenException);
  });

  it('AS7b: rotateRefreshToken — a token that is deleted at this moment is no theft', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: 1, user_id: 1, revoked_at: null, expires_at: new Date(Date.now() + 10000) }]);
    mockPrisma.$queryRaw.mockResolvedValueOnce([]);
    mockPrisma.$executeRaw.mockClear().mockResolvedValue(0);
    mockPrisma.refresh_tokens.count.mockResolvedValueOnce(0);
    await expect(svc.rotateRefreshToken('deleted-token')).rejects.toThrow(UnauthorizedException);
    expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(1); // the sessions that were opened meanwhile are not ended
  });

  it('AS8: rotateRefreshToken — token expired: throws UnauthorizedException', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{
      id: 1, user_id: 1, revoked_at: null, expires_at: new Date(Date.now() - 10000),
    }]);
    await expect(svc.rotateRefreshToken('expired-token')).rejects.toThrow(UnauthorizedException);
  });

  it('AS9: revokeToken — calls $executeRaw', async () => {
    mockPrisma.$executeRaw.mockResolvedValueOnce(1);
    await svc.revokeToken('some-refresh-token');
    expect(mockPrisma.$executeRaw).toHaveBeenCalled();
  });

  it('AS10: revokeAllForUser — calls $executeRaw', async () => {
    mockPrisma.$executeRaw.mockResolvedValueOnce(1);
    await svc.revokeAllForUser(1);
    expect(mockPrisma.$executeRaw).toHaveBeenCalled();
  });

  it('AS11: sendVerificationEmail — already verified: throws BadRequestException', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce({ id: BigInt(1), email: 'u@u.com', email_verified_at: new Date() });
    await expect(svc.sendVerificationEmail(1)).rejects.toThrow(BadRequestException);
  });

  const unverified = { id: BigInt(1), name: 'Ana', email: 'u@u.com', email_verified_at: null };
  /** The code that the user finds in the mailbox. */
  const mailedToken = async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce(unverified);
    const answer = await svc.sendVerificationEmail(1);
    const token: string = mockEmail.sendEmailVerification.mock.calls[0][1];
    return { answer, token };
  };

  it('AS12: sendVerificationEmail — the code goes to the mailbox and not to the answer', async () => {
    const { answer, token } = await mailedToken();
    expect(answer).toEqual({ sent: true });
    expect(token.length).toBeGreaterThan(20);
  });

  it('AS12b: sendVerificationEmail — says so when nothing was sent', async () => {
    mockPrisma.user.findUnique.mockResolvedValue(unverified);
    mockEmail.sendEmailVerification.mockRejectedValueOnce(new Error('SMTP down'));
    await expect(svc.sendVerificationEmail(1)).rejects.toThrow(ServiceUnavailableException);
    mockEmail.enabled = false;
    await expect(svc.sendVerificationEmail(1)).rejects.toThrow(ServiceUnavailableException);
  });

  it('AS13: verifyEmail — refuses a wrong code and an access token', async () => {
    await expect(svc.verifyEmail('bad-token')).rejects.toThrow(BadRequestException);
    await expect(svc.verifyEmail(jwt.sign({ sub: 1, email: 'u@u.com' }))).rejects.toThrow(BadRequestException);
    expect(mockPrisma.user.findFirst).not.toHaveBeenCalled();
  });

  it('AS13b: the code is not an access token', async () => {
    const { token } = await mailedToken();
    expect(() => jwt.verify(token)).toThrow();
  });

  it('AS14: verifyEmail — confirms the address, also when the link is opened twice', async () => {
    const { token } = await mailedToken();
    mockPrisma.user.findFirst.mockResolvedValueOnce(unverified).mockResolvedValueOnce({ ...unverified, email_verified_at: new Date() });
    expect(await svc.verifyEmail(token)).toEqual({ verified: true });
    expect(await svc.verifyEmail(token)).toEqual({ verified: true });
    expect(mockPrisma.user.findFirst.mock.calls[0][0].where).toEqual({ id: BigInt(1), email: 'u@u.com' });
    expect(mockPrisma.user.update).toHaveBeenCalledTimes(1);
  });

  it('AS14b: verifyEmail — a link to an address that the account no longer has confirms nothing', async () => {
    const { token } = await mailedToken();
    mockPrisma.user.findFirst.mockResolvedValueOnce(null);
    await expect(svc.verifyEmail(token)).rejects.toThrow(BadRequestException);
    expect(mockPrisma.user.update).not.toHaveBeenCalled();
  });

  it('AS15: sendVerificationEmail — user not found: throws NotFoundException', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce(null);
    await expect(svc.sendVerificationEmail(999)).rejects.toThrow(NotFoundException);
  });

  it('AS16: rotateRefreshToken — user deleted after token rotation: throws UnauthorizedException', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{
      id: 1, user_id: 1, revoked_at: null, expires_at: new Date(Date.now() + 60_000),
    }]);
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ id: 1 }]);
    mockPrisma.$executeRaw.mockResolvedValueOnce(1); // revoke used token
    mockPrisma.user.findUnique.mockResolvedValueOnce(null); // user gone
    await expect(svc.rotateRefreshToken('valid-token')).rejects.toThrow(UnauthorizedException);
  });

  it('AS17: verifyEmail — expired link: throws BadRequestException', async () => {
    const { token } = await mailedToken();
    jest.useFakeTimers({ now: Date.now() + 25 * 60 * 60 * 1000 });
    try { await expect(svc.verifyEmail(token)).rejects.toThrow(BadRequestException); } finally { jest.useRealTimers(); }
  });

  // PHP bcrypt compatibility — $2y$ prefix normalization
  // PHP's password_hash() produces $2y$ hashes; Node bcrypt requires $2b$.
  // normalizeBcryptHash() must rewrite the prefix in memory without touching the DB.
  it('AS18: validateCredentials — PHP $2y$ hash: authenticates correctly', async () => {
    // Simulate a hash as PHP would store it: take a valid $2b$ hash and swap prefix
    const phpStyleHash = '$2y$' + HASH.slice(4);
    mockPrisma.user.findUnique.mockResolvedValueOnce({ ...STUB_USER, password: phpStyleHash });
    mockPrisma.$executeRaw.mockResolvedValueOnce(1);
    const result = await svc.validateCredentials('user@test.com', 'password123');
    expect(result.email).toBe('user@test.com');
  });

  it('AS19: validateCredentials — PHP $2y$ hash wrong password: throws UnauthorizedException', async () => {
    const phpStyleHash = '$2y$' + HASH.slice(4);
    mockPrisma.user.findUnique.mockResolvedValueOnce({ ...STUB_USER, password: phpStyleHash });
    await expect(svc.validateCredentials('user@test.com', 'wrongpassword')).rejects.toThrow(UnauthorizedException);
  });

  it('AS20: validateCredentials — standard $2b$ hash: authenticates correctly', async () => {
    mockPrisma.user.findUnique.mockResolvedValueOnce({ ...STUB_USER, password: HASH });
    mockPrisma.$executeRaw.mockResolvedValueOnce(1);
    const result = await svc.validateCredentials('user@test.com', 'password123');
    expect(result.email).toBe('user@test.com');
  });
});
