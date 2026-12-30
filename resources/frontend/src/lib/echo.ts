/**
 * Real-time bid gateway client.
 *
 * Connects to the NestJS BidGateway (socket.io, namespace /bids).
 * The API host is derived from VITE_API_BASE_URL at build time.
 *
 * Usage:
 *   import { subscribeLot, unsubscribeLot, onBidPlaced, onLotClosed } from './echo';
 *
 *   const cleanup = onBidPlaced(42, (event) => console.log(event));
 *   subscribeLot(42);
 *   // ... cleanup() when unmounting
 */

import { io, Socket } from 'socket.io-client';

const apiBase = import.meta.env.VITE_API_BASE_URL as string ?? '/api/v1';
// Strip /api/v1 path — socket.io connects to the host root, then to the /bids namespace.
const socketHost = apiBase.startsWith('http') ? new URL(apiBase).origin : '';

export type RealtimeStatus = 'connecting' | 'connected' | 'disconnected';

let socket: Socket | null = null;
let status: RealtimeStatus = 'connecting';
const subscribedLots = new Set<number>();
const statusHandlers = new Set<(status: RealtimeStatus) => void>();

function setStatus(next: RealtimeStatus): void {
  if (next === status) return;
  status = next;
  statusHandlers.forEach((handler) => handler(next));
}

function getSocket(): Socket {
  if (!socket) {
    const s = io(`${socketHost}/bids`, {
      transports: ['websocket'],
      autoConnect: false,
    });
    s.on('connect', () => {
      // Rooms live on the server connection, so every (re)connect must rejoin them.
      subscribedLots.forEach((lotId) => s.emit('subscribe-lot', { lotId }));
      setStatus('connected');
    });
    s.on('connect_error', () => setStatus('disconnected'));
    s.on('disconnect', (reason) => {
      setStatus('disconnected');
      // socket.io retries by itself except when the server closed the connection.
      if (reason === 'io server disconnect') s.connect();
    });
    socket = s;
  }
  return socket;
}

export function subscribeLot(lotId: number): void {
  const s = getSocket();
  subscribedLots.add(lotId);
  if (s.connected) s.emit('subscribe-lot', { lotId });
  else s.connect(); // the connect handler joins every subscribed lot
}

export function unsubscribeLot(lotId: number): void {
  const s = getSocket();
  if (!subscribedLots.delete(lotId)) return;
  if (s.connected) s.emit('unsubscribe-lot', { lotId });
  if (subscribedLots.size === 0) {
    s.disconnect();
    setStatus('connecting');
  }
}

/** Reports the current status immediately, then every change. */
export function onRealtimeStatus(handler: (status: RealtimeStatus) => void): () => void {
  statusHandlers.add(handler);
  handler(status);
  return () => {
    statusHandlers.delete(handler);
  };
}

export function onBidPlaced(lotId: number, handler: (event: BidPlacedEvent) => void): () => void {
  const s = getSocket();
  const wrappedHandler = (event: BidPlacedEvent) => {
    if (event.lotId === lotId) handler(event);
  };
  s.on('bid:placed', wrappedHandler);
  return () => {
    s.off('bid:placed', wrappedHandler);
  };
}

export function onLotClosed(lotId: number, handler: (event: LotClosedEvent) => void): () => void {
  const s = getSocket();
  const wrappedHandler = (event: LotClosedEvent) => {
    if (event.lotId === lotId) handler(event);
  };
  s.on('lot:closed', wrappedHandler);
  return () => {
    s.off('lot:closed', wrappedHandler);
  };
}

/** Public payloads: the gateway strips bidder and winner identities. */
export interface BidPlacedEvent {
  lotId: number;
  bidId: number;
  amount_cents: number;
  currency: string;
  placed_at: string;
}

export interface LotClosedEvent {
  lotId: number;
  winning_bid_cents: number | null;
  currency: string;
}
