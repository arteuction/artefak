/**
 * Phase 0.3V — AuthController unit tests (direct controller method calls)
 *
 * AC1  register — missing fields: throws BadRequestException
 * AC2  register — short password: throws BadRequestException
 * AC3  register — valid: returns user + access_token
 * AC4  login — missing fields: throws BadRequestException
 * AC5  login — valid: returns user + access_token
 * AC6  logout — revokes token and clears cookie
 * AC7  verify-email — missing token: throws BadRequestException
 * AC8  verify-email — valid token: returns { verified: true }
 * AC9  send-verification-email — delegates to authService
 */

import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { AccountService } from './account.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { PasswordResetService } from './password-reset.service';

const mockAuthService = {
  register: jest.fn() as any,
  validateCredentials: jest.fn() as any,
  issueTokenPair: jest.fn() as any,
  logAuthEvent: jest.fn() as any,
  revokeToken: jest.fn() as any,
  revokeAllForUser: jest.fn() as any,
  sendVerificationEmail: jest.fn() as any,
  verifyEmail: jest.fn() as any,
};

const mockPasswords = { sendLink: jest.fn() as any, reset: jest.fn() as any };

// Minimal Express-like res/req stubs
const makeRes = () => {
  const cookies: Record<string, string> = {};
  return {
    cookie: jest.fn() as any,
    clearCookie: jest.fn() as any,
    _cookies: cookies,
  };
};

const makeReq = (overrides: object = {}) => ({
  ip: '127.0.0.1',
  cookies: {},
  ...overrides,
});

const mockAccounts = { changePassword: jest.fn() as any, sendEmailLink: jest.fn() as any, confirmEmail: jest.fn() as any, signOutEverywhere: jest.fn() as any };

describe('Phase 0.3V — AuthController', () => {
  let ctrl: AuthController;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [{ provide: AuthService, useValue: mockAuthService }, { provide: PasswordResetService, useValue: mockPasswords }, { provide: AccountService, useValue: mockAccounts }],
    }).compile();
    ctrl = module.get(AuthController);
  });

  beforeEach(() => { jest.clearAllMocks(); });

  it('AC1: register — missing fields: throws BadRequestException', async () => {
    const res = makeRes();
    await expect(ctrl.register({}, res as any, makeReq() as any)).rejects.toThrow(BadRequestException);
  });

  it('AC2: register — short password: throws BadRequestException', async () => {
    const res = makeRes();
    await expect(ctrl.register({ name: 'X', email: 'x@x.com', password: 'short' }, res as any, makeReq() as any)).rejects.toThrow(BadRequestException);
  });

  it('AC2b: register — refuses what is not a name, an e-mail address and a password', async () => {
    const good = { name: 'Ana', email: 'ana@test.com', password: 'password123' };
    for (const bad of [
      undefined, { ...good, name: '  ' }, { ...good, name: ['Ana'] }, { ...good, name: 'a'.repeat(256) },
      { ...good, email: 'ana' }, { ...good, email: 'ana@test' }, { ...good, email: { contains: '@' } }, { ...good, email: `${'a'.repeat(250)}@test.com` },
      { ...good, email: 'Ana <ana@test.com>' }, { ...good, password: 12345678 },
    ]) await expect(ctrl.register(bad as any, makeRes() as any, makeReq() as any)).rejects.toThrow(BadRequestException);
    expect(mockAuthService.register).not.toHaveBeenCalled();
  });

  it.each(['1,ana@test.com', 'ana@test.com,x.y', '(3)ana@test.com', 'a;ana@test.com', 'group:ana@test.com', 'ana@[test.com', 'a\\b@test.com'])(
    'AC2c: register — %s is not one plain address', async (email) => {
      await expect(ctrl.register({ name: 'X', email, password: 'password123' }, makeRes() as any, makeReq() as any)).rejects.toThrow('must be an e-mail address');
    });

  it('AC4b: login — an object instead of an address never reaches the database', async () => {
    await expect(ctrl.login({ email: { contains: '@' } as any, password: 'x' }, makeRes() as any, makeReq() as any)).rejects.toThrow(BadRequestException);
    expect(mockAuthService.validateCredentials).not.toHaveBeenCalled();
  });

  it('AC3: register — valid: returns user + access_token', async () => {
    mockAuthService.register.mockResolvedValueOnce({ id: 1, email: 'test@test.com', role: 'buyer', emailVerifiedAt: null });
    mockAuthService.issueTokenPair.mockResolvedValueOnce({ accessToken: 'tok', refreshToken: 'ref' });
    mockAuthService.logAuthEvent.mockResolvedValueOnce(undefined);

    const res = makeRes();
    const result = await ctrl.register({ name: 'Test', email: 'test@test.com', password: 'password123' }, res as any, makeReq() as any);
    expect(result.access_token).toBe('tok');
    expect(result.user.email).toBe('test@test.com');
    expect(res.cookie).toHaveBeenCalledWith('refresh_token', 'ref', expect.any(Object));
  });

  it('AC4: login — missing fields: throws BadRequestException', async () => {
    const res = makeRes();
    await expect(ctrl.login({}, res as any, makeReq() as any)).rejects.toThrow(BadRequestException);
  });

  it('AC5: login — valid: returns user + access_token', async () => {
    mockAuthService.validateCredentials.mockResolvedValueOnce({ id: 1, email: 'user@test.com', role: 'buyer', emailVerifiedAt: null });
    mockAuthService.issueTokenPair.mockResolvedValueOnce({ accessToken: 'tok', refreshToken: 'ref' });
    mockAuthService.logAuthEvent.mockResolvedValueOnce(undefined);

    const res = makeRes();
    const result = await ctrl.login({ email: 'user@test.com', password: 'password123' }, res as any, makeReq() as any);
    expect(result.access_token).toBe('tok');
    expect(result.user.role).toBe('buyer');
  });

  it('AC6: logout — revokes cookie and calls revokeToken', async () => {
    mockAuthService.revokeToken.mockResolvedValueOnce(undefined);
    mockAuthService.logAuthEvent.mockResolvedValueOnce(undefined);

    const res = makeRes();
    const user = { id: 1, role: 'buyer' as const, email: 'u@u.com', emailVerifiedAt: null };
    await ctrl.logout(user, makeReq({ cookies: { refresh_token: 'old-token' } }) as any, res as any);
    expect(mockAuthService.revokeToken).toHaveBeenCalledWith('old-token');
    expect(res.clearCookie).toHaveBeenCalled();
  });

  it('AC7: verify-email — missing token: throws BadRequestException', async () => {
    await expect(ctrl.verifyEmail({})).rejects.toThrow(BadRequestException);
  });

  it('AC8: verify-email — valid token: returns verified', async () => {
    mockAuthService.verifyEmail.mockResolvedValueOnce({ verified: true });
    const result = await ctrl.verifyEmail({ token: 'abc123' });
    expect(result.verified).toBe(true);
    expect(mockAuthService.verifyEmail).toHaveBeenCalledWith('abc123');
  });

  it('AC9: send-verification-email — delegates to service', async () => {
    mockAuthService.sendVerificationEmail.mockResolvedValueOnce({ sent: true });
    const user = { id: 5, role: 'buyer' as const, email: 'u@u.com', emailVerifiedAt: null };
    const result = await ctrl.sendVerificationEmail(user);
    expect(result).toEqual({ sent: true });
    expect(mockAuthService.sendVerificationEmail).toHaveBeenCalledWith(5);
  });

  it('AC10: forgot-password — takes one address and gives every one the same answer', async () => {
    for (const email of [undefined, '', 'ana', ['ana@test.com'], { contains: '@' }, 'ana@test.com,eve@test.com', `${'a'.repeat(250)}@test.com`])
      await expect(ctrl.forgotPassword({ email })).rejects.toThrow(BadRequestException);
    expect(mockPasswords.sendLink).not.toHaveBeenCalled();
    expect(await ctrl.forgotPassword({ email: ' ana@test.com ' })).toEqual({ requested: true });
    expect(mockPasswords.sendLink).toHaveBeenCalledWith('ana@test.com');
  });

  it('AC11: reset-password — changes nothing without a code and a good password', async () => {
    for (const body of [undefined, {}, { token: 't' }, { token: 't', password: 'short' }, { token: 't', password: ['password123'] }, { token: { a: 1 }, password: 'password123' }])
      await expect(ctrl.resetPassword(body as any, makeReq() as any, makeRes() as any)).rejects.toThrow(BadRequestException);
    expect(mockPasswords.reset).not.toHaveBeenCalled();
  });

  it('AC12: reset-password — signs this browser out and nobody in', async () => {
    mockPasswords.reset.mockResolvedValue(7);
    const res = makeRes();
    expect(await ctrl.resetPassword({ token: 't', password: 'password123' }, makeReq({ cookies: { refresh_token: 'old' } }) as any, res as any)).toEqual({ reset: true });
    expect(mockAuthService.logAuthEvent).toHaveBeenCalledWith(7, 'password_reset', '127.0.0.1');
    expect(mockAuthService.revokeToken).toHaveBeenCalledWith('old');
    expect(res.clearCookie).toHaveBeenCalledWith('refresh_token', { path: '/api/v1/auth' });
    expect(res.cookie).not.toHaveBeenCalled();
  });

  const me = { id: 7, role: 'buyer' as const, email: 'u@test.com', emailVerifiedAt: null };

  it('AC13: change-password — a new session for this browser only when it worked', async () => {
    const res = makeRes();
    await expect(ctrl.changePassword(me, { current_password: 'old', password: 'short' }, makeReq() as any, res as any)).rejects.toThrow(BadRequestException);
    expect(mockAccounts.changePassword).not.toHaveBeenCalled();
    mockAccounts.changePassword.mockRejectedValueOnce(new Error('wrong'));
    await expect(ctrl.changePassword(me, { current_password: 'old', password: 'password123' }, makeReq() as any, res as any)).rejects.toThrow('wrong');
    expect(mockAuthService.issueTokenPair).not.toHaveBeenCalled();

    mockAccounts.changePassword.mockResolvedValueOnce(me);
    mockAuthService.issueTokenPair.mockResolvedValueOnce({ accessToken: 'tok', refreshToken: 'ref' });
    expect(await ctrl.changePassword(me, { current_password: 'old', password: 'password123' }, makeReq() as any, res as any)).toEqual({ access_token: 'tok' });
    expect(mockAccounts.changePassword).toHaveBeenLastCalledWith(7, 'old', 'password123');
    expect(res.cookie).toHaveBeenCalledWith('refresh_token', 'ref', expect.any(Object));
    expect(mockAuthService.logAuthEvent).toHaveBeenCalledWith(7, 'password_change', '127.0.0.1');
  });

  it('AC14: change-email and its link — for the person who is signed in', async () => {
    await expect(ctrl.changeEmail(me, { password: 'x', email: 'a@test.com,b@test.com' })).rejects.toThrow(BadRequestException);
    expect(await ctrl.changeEmail(me, { password: 'x', email: ' new@test.com ' })).toEqual({ sent: true });
    expect(mockAccounts.sendEmailLink.mock.calls).toEqual([[7, 'x', 'new@test.com']]);
    await expect(ctrl.confirmEmailChange(me, { token: 5 }, makeReq() as any)).rejects.toThrow(BadRequestException);
    expect(await ctrl.confirmEmailChange(me, { token: 't' }, makeReq() as any)).toEqual({ changed: true });
    expect(mockAccounts.confirmEmail.mock.calls).toEqual([[7, 't']]);
  });

  it('AC15: logout-all — ends every session and this one', async () => {
    const res = makeRes();
    await ctrl.logoutAll(me, res as any);
    expect(mockAccounts.signOutEverywhere).toHaveBeenCalledWith(7);
    expect(res.clearCookie).toHaveBeenCalledWith('refresh_token', { path: '/api/v1/auth' });
  });
});
