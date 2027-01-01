/** Access tokens for scripts on the throwaway database, as AuthService makes them. */
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';

const jwt = createRequire(import.meta.url)('jsonwebtoken');
const passwordMark = (hash, secret) => createHmac('sha256', secret).update(`password-mark\n${hash}`).digest('base64url').slice(0, 22);

export const tokenFor = (user, secret) =>
  jwt.sign({ sub: Number(user.id), email: user.email, role: user.role, pwd: passwordMark(user.password, secret) }, secret, { expiresIn: '1h' });
