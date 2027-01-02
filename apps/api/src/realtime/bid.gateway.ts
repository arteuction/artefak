import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { JwtPayload } from '../auth/auth.types';
import { isErased } from '../auth/erased-user';
import { passwordMark } from '../auth/password-mark';
import { PrismaService } from '../prisma.service';
import jwt from 'jsonwebtoken';
import type { Server, Socket } from 'socket.io';

export interface BidPlacedEvent {
  lotId: number;
  bidId: number;
  amount_cents: number;
  currency: string;
  /** Internal only — stripped before public broadcast */
  bidder_id: number;
  placed_at: string;
}

/** Sent only to the bidder who has just lost the lead. */
export interface BidOutbidEvent {
  user_id: number;
  lotId: number;
  previous_bid_cents: number;
  leading_bid_cents: number;
  currency: string;
}

export interface LotClosedEvent {
  lotId: number;
  winner_user_id: number | null;
  winning_bid_cents: number | null;
  currency: string;
}

/** Sent only to admins and operators. */
export interface AdminAlertEvent {
  alert_type: string;
  message: string;
  context: Record<string, unknown>;
  fired_at: string;
}

/** Publicly broadcast shape — bidder_id deliberately omitted */
interface BidPlacedPublic {
  lotId: number;
  bidId: number;
  amount_cents: number;
  currency: string;
  placed_at: string;
}

/** More than the lots of an auction. Anybody can connect, also without an account. */
const MAX_ROOMS = 500;

const tokenOf = (client: Socket): string =>
  (client.handshake.auth as Record<string, string>)?.token ?? (client.handshake.headers.authorization ?? '').replace(/^Bearer\s+/i, '');

/**
 * Real-time bid gateway — emits public auction events to lot-specific rooms.
 *
 * Authentication strategy:
 *   - Public connections (no JWT): allowed for public lot event subscriptions.
 *     Bid amounts are public information. Unauthenticated users may watch auctions.
 *   - Authenticated connections (valid JWT): allowed everywhere.
 *     Private channels (e.g. user-specific notifications) require authentication.
 *
 * Clients subscribe to a lot room:  socket.emit('subscribe-lot', { lotId: 42 })
 * They then receive:
 *   - 'bid:placed'  on every new accepted bid (amount only, no bidder identity)
 *   - 'lot:closed'  when the lot is sold or unsold
 */
// The limit of requests per minute belongs to HTTP. On a live connection it fails, and every message with it.
@SkipThrottle()
@WebSocketGateway({
  cors: {
    origin: process.env.CORS_ORIGINS?.split(',').map(o => o.trim()) ?? ['http://localhost:5173', 'http://localhost:5174'],
    credentials: true,
  },
  namespace: 'bids',
})
export class BidGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer() server!: Server;

  private readonly logger = new Logger(BidGateway.name);

  constructor(private readonly prisma: PrismaService) {}

  afterInit() {
    this.logger.log('BidGateway initialized');
  }

  handleConnection(client: Socket) {
    // Attempt JWT verification — sets client.data.userId when valid.
    // Unauthenticated connections are allowed for public lot subscriptions.
    const jwtSecret = process.env.JWT_SECRET;
    if (jwtSecret) {
      const token = tokenOf(client);

      if (token) {
        try {
          const payload = jwt.verify(token, jwtSecret) as { sub?: number | string };
          client.data.userId = payload.sub ? Number(payload.sub) : null;
          client.data.authenticated = true;
        } catch {
          // Invalid/expired token — treat as anonymous rather than disconnecting,
          // so public viewers with a stale token still see public bid updates.
          this.logger.debug(`WS: invalid JWT from ${client.id} — treating as anonymous`);
          client.data.authenticated = false;
        }
      } else {
        client.data.authenticated = false;
      }
    } else {
      // No JWT_SECRET configured (development) — allow all
      client.data.authenticated = true;
    }

    this.logger.debug(`Client connected: ${client.id} (authenticated=${client.data.authenticated as boolean})`);
  }

  handleDisconnect(client: Socket) {
    this.logger.debug(`Client disconnected: ${client.id}`);
  }

  @SubscribeMessage('subscribe-lot')
  handleSubscribeLot(@ConnectedSocket() client: Socket, @MessageBody() data: { lotId: number }) {
    if (!Number.isSafeInteger(data?.lotId) || client.rooms.size >= MAX_ROOMS) {
      client.emit('error', { code: 'BAD_LOT', message: `lotId must be a number, and one connection follows at most ${MAX_ROOMS} lots` });
      return;
    }
    // Public lot rooms — open to all connected clients (authenticated or not)
    const room = `lot:${data.lotId}`;
    void client.join(room);
    client.emit('subscribed', { lotId: data.lotId });
    this.logger.debug(`Client ${client.id} subscribed to ${room}`);
  }

  @SubscribeMessage('unsubscribe-lot')
  handleUnsubscribeLot(@ConnectedSocket() client: Socket, @MessageBody() data: { lotId: number }) {
    void client.leave(`lot:${data?.lotId}`);
    client.emit('unsubscribed', { lotId: data?.lotId });
  }

  /** Subscribe to private user-specific events. Requires authentication. */
  @SubscribeMessage('subscribe-user')
  async handleSubscribeUser(@ConnectedSocket() client: Socket): Promise<void> {
    const user = await this.currentUser(client);
    if (!user) return;
    // Room is derived from the server-side JWT payload, never from a client-supplied body
    // parameter — cross-user subscription is structurally impossible.
    void client.join(`user:${user.id}`);
    client.emit('subscribed-user', { userId: user.id });
    this.logger.debug(`Client ${client.id} subscribed to private user:${user.id}`);
  }

  /** Operational alerts, for admins and operators (channel `admin` in Laravel). */
  @SubscribeMessage('subscribe-admin')
  async handleSubscribeAdmin(@ConnectedSocket() client: Socket): Promise<void> {
    const user = await this.currentUser(client);
    if (!user) return;
    if (user.role !== 'admin' && user.role !== 'operator') {
      client.emit('error', { code: 'FORBIDDEN', message: 'Only for admins and operators' });
      return;
    }
    void client.join('admin');
    client.emit('subscribed-admin', {});
  }

  /**
   * The account behind a connection. Checked at subscribe time, not only at connect time: a
   * long-lived connection may hold a token that has expired or was issued for an older password, or belong
   * to an erased account.
   */
  private async currentUser(client: Socket): Promise<{ id: number; role: string } | null> {
    const refuse = (code: string, message: string) => {
      client.data.authenticated = false;
      client.emit('error', { code, message });
      return null;
    };
    const id = client.data.userId as number | null | undefined;
    if (!client.data.authenticated || !id) return refuse('UNAUTHORIZED', 'Authentication required for private subscriptions');
    let mark: string;
    try {
      mark = (jwt.verify(tokenOf(client), process.env.JWT_SECRET ?? '') as unknown as JwtPayload).pwd;
    } catch {
      return refuse('TOKEN_EXPIRED', 'Token has expired — re-authenticate to access private subscriptions');
    }
    const user = await this.prisma.user.findUnique({ where: { id: BigInt(id) }, select: { email: true, role: true, password: true } });
    if (!user || isErased(user.email) || mark !== passwordMark(user.password)) return refuse('UNAUTHORIZED', 'Authentication required for private subscriptions');
    return { id, role: String(user.role) };
  }

  /** Ends the live connections of an account to this server. They can come back, but not to a private room with an old token. */
  async disconnectUser(userId: number): Promise<void> {
    for (const client of (await this.server?.fetchSockets()) ?? []) if (client.data.userId === userId) client.disconnect(true);
  }

  emitAdminAlert(event: AdminAlertEvent): void {
    this.server?.to('admin').emit('admin:alert', event);
  }

  /** Called by BidConcurrencyService when a bid is accepted. */
  emitBidPlaced(event: BidPlacedEvent): void {
    // Strip bidder_id before broadcast — bid amounts are public, identities are not
    const { bidder_id: _stripped, ...publicEvent }: { bidder_id: number } & BidPlacedPublic = event;
    this.server?.to(`lot:${event.lotId}`).emit('bid:placed', publicEvent);
  }

  emitBidOutbid({ user_id, ...event }: BidOutbidEvent): void {
    this.server?.to(`user:${user_id}`).emit('bid:outbid', event);
  }

  /** Called by CloseAuctionItemService after a lot has closed. */
  emitLotClosed(event: LotClosedEvent): void {
    // winner_user_id is included only in the private user room notification,
    // not in the public lot room broadcast
    const { winner_user_id: _winnerId, ...publicEvent } = event;
    this.server?.to(`lot:${event.lotId}`).emit('lot:closed', publicEvent);

    // Notify winner privately
    if (event.winner_user_id) {
      this.server?.to(`user:${event.winner_user_id}`).emit('lot:won', event);
    }
  }
}
