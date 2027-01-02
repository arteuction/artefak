export type UserRole = 'buyer' | 'artist' | 'admin' | 'operator' | 'curator';

export interface JwtPayload {
  sub: number;
  email: string;
  role: UserRole;
  /** `passwordMark` of the password at that moment */
  pwd: string;
  /** Issued-at (seconds) */
  iat?: number;
  /** Expires-at (seconds) */
  exp?: number;
}

export interface AuthenticatedUser {
  id: number;
  email: string;
  role: UserRole;
  emailVerifiedAt: Date | null;
}

/** Who has just proved who they are. The hash goes only into the check of new tokens, never into an answer. */
export interface CheckedUser extends AuthenticatedUser {
  passwordHash: string;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

/** What AuthController writes into the audit log for everybody who has an account. */
export const SIGN_INS = ['register', 'login', 'logout', 'password_reset', 'password_change', 'email_change'];
