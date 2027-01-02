import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { AuthenticatedUser, JwtPayload } from './auth.types';
import { isErased } from './erased-user';
import { passwordMark } from './password-mark';
import { PrismaService } from '../prisma.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(private readonly prisma: PrismaService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: process.env.JWT_SECRET ?? 'change-me-in-production',
    });
  }

  async validate(payload: JwtPayload): Promise<AuthenticatedUser> {
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, email: true, role: true, email_verified_at: true, password: true },
    });

    // An access token outlives the erasure of its account, and the password that it was issued for, by up to 15 minutes.
    if (!user || isErased(user.email) || payload.pwd !== passwordMark(user.password)) {
      throw new UnauthorizedException('User not found');
    }

    return {
      id: Number(user.id),
      email: user.email,
      role: user.role as AuthenticatedUser['role'],
      emailVerifiedAt: user.email_verified_at,
    };
  }
}

