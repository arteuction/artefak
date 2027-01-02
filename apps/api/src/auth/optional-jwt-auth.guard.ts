import { Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

/** For public routes that show more to the owner or staff. A missing or invalid token means a guest. */
@Injectable()
export class OptionalJwtAuthGuard extends AuthGuard('jwt') {
  handleRequest(_err: unknown, user: any): any {
    return user || null;
  }
}
