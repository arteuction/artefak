import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { AuthService } from './auth.service';
import { AccountService } from './account.service';
import { AuthController } from './auth.controller';
import { PasswordResetService } from './password-reset.service';
import { AuthorizationService } from './authorization.service';
import { JwtStrategy } from './jwt.strategy';
import { JwtRefreshStrategy } from './jwt-refresh.strategy';
import { RolesGuard } from './roles.guard';
import { EmailService } from '../email/email.service';
import { GatewayModule } from '../realtime/gateway.module';

@Module({
  imports: [
    GatewayModule,
    PassportModule.register({ defaultStrategy: 'jwt' }),
    JwtModule.register({
      secret: process.env.JWT_SECRET ?? 'change-me-in-production',
      signOptions: { expiresIn: '15m' },
    }),
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    PasswordResetService,
    AccountService,
    AuthorizationService,
    JwtStrategy,
    JwtRefreshStrategy,
    RolesGuard,
    EmailService,
  ],
  exports: [AuthService, AccountService, AuthorizationService, JwtStrategy, JwtRefreshStrategy, RolesGuard],
})
export class AuthModule {}

