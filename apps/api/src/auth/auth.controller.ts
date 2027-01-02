import {
  Controller,
  Post,
  Body,
  Res,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
  BadRequestException,
} from '@nestjs/common';
import { Response, Request } from 'express';
import { AccountService } from './account.service';
import { AuthService } from './auth.service';
import { PasswordResetService } from './password-reset.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { JwtRefreshGuard } from './jwt-refresh.guard';
import { CurrentUser } from './current-user.decorator';
import { AuthenticatedUser } from './auth.types';
import { PerMinute } from '../common/rate-limit';

const REFRESH_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'strict' as const,
  maxAge: 30 * 24 * 60 * 60, // 30 days: Fastify counts in seconds
  path: '/api/v1/auth',
};

/** One plain address. A comma, colon or bracket would make a mail program read a list or another address. */
const PART = '[^\\s@<>"(),:;[\\]\\\\]+';
const ADDRESS = new RegExp(`^${PART}@${PART}\\.${PART}$`);

function address(email: unknown): string {
  if (typeof email !== 'string' || email.trim().length > 255 || !ADDRESS.test(email.trim())) throw new BadRequestException('email must be an e-mail address');
  return email.trim();
}

function newPassword(password: unknown): string {
  if (typeof password !== 'string' || password.length < 8) throw new BadRequestException('password must be at least 8 characters');
  return password;
}

/** Name, e-mail address and password of a new account, checked as in Laravel. */
function registration(body: Record<string, unknown> | undefined): [name: string, email: string, password: string] {
  const { name, email, password } = body ?? {};
  if (typeof name !== 'string' || typeof email !== 'string' || typeof password !== 'string' || !name.trim() || !email.trim() || !password) {
    throw new BadRequestException('name, email and password are required');
  }
  if (name.trim().length > 255) throw new BadRequestException('name must be at most 255 characters');
  return [name.trim(), address(email), newPassword(password)];
}

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService, private readonly passwords: PasswordResetService, private readonly accounts: AccountService) {}

  // â”€â”€ POST /api/v1/auth/register â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  @Post('register')
  @PerMinute(10)
  @HttpCode(HttpStatus.CREATED)
  async register(
    @Body() body: Record<string, unknown>,
    @Res({ passthrough: true }) res: Response,
    @Req() req: Request,
  ) {
    const user = await this.authService.register(...registration(body));
    const { accessToken, refreshToken } = await this.authService.issueTokenPair(user);

    await this.authService.logAuthEvent(user.id, 'register', req.ip);

    res.cookie('refresh_token', refreshToken, REFRESH_COOKIE_OPTIONS);

    return {
      user: { id: user.id, email: user.email, role: user.role },
      access_token: accessToken,
    };
  }

  // â”€â”€ POST /api/v1/auth/login â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  @Post('login')
  @PerMinute(10)
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() body: { email?: string; password?: string },
    @Res({ passthrough: true }) res: Response,
    @Req() req: Request,
  ) {
    const { email, password } = body;
    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
      throw new BadRequestException('email and password are required');
    }

    const user = await this.authService.validateCredentials(email, password);
    const { accessToken, refreshToken } = await this.authService.issueTokenPair(user);

    await this.authService.logAuthEvent(user.id, 'login', req.ip);

    res.cookie('refresh_token', refreshToken, REFRESH_COOKIE_OPTIONS);

    return {
      user: { id: user.id, email: user.email, role: user.role },
      access_token: accessToken,
    };
  }

  // â”€â”€ POST /api/v1/auth/refresh â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtRefreshGuard)
  async refresh(
    @Req() req: Request & { user: { refreshToken: string } },
    @Res({ passthrough: true }) res: Response,
  ) {
    const { refreshToken: incomingToken } = req.user;
    const { accessToken, refreshToken: newRefresh } =
      await this.authService.rotateRefreshToken(incomingToken);

    res.cookie('refresh_token', newRefresh, REFRESH_COOKIE_OPTIONS);

    return { access_token: accessToken };
  }

  // â”€â”€ POST /api/v1/auth/logout â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(JwtAuthGuard)
  async logout(
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const refreshToken: string | undefined = req.cookies?.refresh_token;
    if (refreshToken) {
      await this.authService.revokeToken(refreshToken);
    }

    await this.authService.logAuthEvent(user.id, 'logout', req.ip);

    res.clearCookie('refresh_token', { path: '/api/v1/auth' });
  }

  // ── POST /api/v1/auth/logout-all ─────────────────────────────────────────────
  @Post('logout-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(JwtAuthGuard)
  async logoutAll(
    @CurrentUser() user: AuthenticatedUser,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.accounts.signOutEverywhere(user.id);
    res.clearCookie('refresh_token', { path: '/api/v1/auth' });
  }

  // ── POST /api/v1/auth/send-verification-email ─────────────────────────────
  @Post('send-verification-email')
  @PerMinute(3)
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  async sendVerificationEmail(@CurrentUser() user: AuthenticatedUser) {
    return this.authService.sendVerificationEmail(user.id);
  }

  // ── POST /api/v1/auth/verify-email ────────────────────────────────────────
  @Post('verify-email')
  @HttpCode(HttpStatus.OK)
  async verifyEmail(@Body() body: { token?: unknown }) {
    if (typeof body?.token !== 'string' || !body.token) throw new BadRequestException('token is required');
    return this.authService.verifyEmail(body.token);
  }

  // ── POST /api/v1/auth/forgot-password ─────────────────────────────────────
  /** The same answer for every address, so nobody can find out who has an account. */
  @Post('forgot-password')
  @PerMinute(5)
  @HttpCode(HttpStatus.OK)
  async forgotPassword(@Body() body: { email?: unknown }) {
    await this.passwords.sendLink(address(body?.email));
    return { requested: true };
  }

  // ── POST /api/v1/auth/reset-password ──────────────────────────────────────
  /** Signs nobody in. It also signs out this browser, whoever used it, because the next step is to sign in. */
  @Post('reset-password')
  @PerMinute(10)
  @HttpCode(HttpStatus.OK)
  async resetPassword(
    @Body() body: { token?: unknown; password?: unknown },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (typeof body?.token !== 'string' || !body.token) throw new BadRequestException('token is required');
    const userId = await this.passwords.reset(body.token, newPassword(body.password));
    await this.authService.logAuthEvent(userId, 'password_reset', req.ip);

    const refreshToken: string | undefined = req.cookies?.refresh_token;
    if (refreshToken) await this.authService.revokeToken(refreshToken);
    res.clearCookie('refresh_token', { path: '/api/v1/auth' });
    return { reset: true };
  }

  // ── POST /api/v1/auth/change-password ─────────────────────────────────────
  /** Ends every session of the account and opens a new one for this browser. */
  @Post('change-password')
  @PerMinute(10)
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  async changePassword(
    @CurrentUser() { id }: AuthenticatedUser,
    @Body() body: { current_password?: unknown; password?: unknown },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const user = await this.accounts.changePassword(id, body?.current_password, newPassword(body?.password));
    await this.authService.logAuthEvent(id, 'password_change', req.ip);
    const { accessToken, refreshToken } = await this.authService.issueTokenPair(user);
    res.cookie('refresh_token', refreshToken, REFRESH_COOKIE_OPTIONS);
    return { access_token: accessToken };
  }

  // ── POST /api/v1/auth/change-email ────────────────────────────────────────
  @Post('change-email')
  @PerMinute(5)
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  async changeEmail(@CurrentUser() { id }: AuthenticatedUser, @Body() body: { password?: unknown; email?: unknown }) {
    await this.accounts.sendEmailLink(id, body?.password, address(body?.email));
    return { sent: true };
  }

  // ── POST /api/v1/auth/confirm-email-change ────────────────────────────────
  @Post('confirm-email-change')
  @PerMinute(10)
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard)
  async confirmEmailChange(@CurrentUser() { id }: AuthenticatedUser, @Body() body: { token?: unknown }, @Req() req: Request) {
    if (typeof body?.token !== 'string' || !body.token) throw new BadRequestException('token is required');
    await this.accounts.confirmEmail(id, body.token);
    await this.authService.logAuthEvent(id, 'email_change', req.ip);
    return { changed: true };
  }
}
