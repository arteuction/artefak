import { beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (payload?: unknown) => void;

class FakeSocket {
  connected = false;
  handlers = new Map<string, Set<Handler>>();
  emit = vi.fn();
  connect = vi.fn();
  disconnect = vi.fn(() => {
    this.connected = false;
  });
  on(event: string, cb: Handler) {
    if (!this.handlers.has(event)) this.handlers.set(event, new Set());
    this.handlers.get(event)!.add(cb);
  }
  off(event: string, cb: Handler) {
    this.handlers.get(event)?.delete(cb);
  }
  fire(event: string, payload?: unknown) {
    if (event === 'connect') this.connected = true;
    if (event === 'disconnect') this.connected = false;
    this.handlers.get(event)?.forEach((cb) => cb(payload));
  }
}

const io = vi.hoisted(() => vi.fn());
vi.mock('socket.io-client', () => ({ io }));

let socket: FakeSocket;
let echo: typeof import('./echo');

beforeEach(async () => {
  socket = new FakeSocket();
  io.mockReset().mockReturnValue(socket);
  vi.resetModules();
  echo = await import('./echo');
});

describe('bid gateway client', () => {
  it('connects to the /bids namespace and joins rooms once connected', () => {
    echo.subscribeLot(1);
    expect(io.mock.calls[0][0]).toBe('/bids');
    expect(socket.connect).toHaveBeenCalled();
    expect(socket.emit).not.toHaveBeenCalled();

    socket.fire('connect');
    expect(socket.emit).toHaveBeenCalledExactlyOnceWith('subscribe-lot', { lotId: 1 });
  });

  it('rejoins every room after a reconnect', () => {
    echo.subscribeLot(1);
    socket.fire('connect');
    echo.subscribeLot(2);
    socket.emit.mockClear();

    socket.fire('disconnect', 'transport close');
    socket.fire('connect');
    expect(socket.emit.mock.calls).toEqual([
      ['subscribe-lot', { lotId: 1 }],
      ['subscribe-lot', { lotId: 2 }],
    ]);
  });

  it('reconnects itself when the server closes the connection', () => {
    echo.subscribeLot(1);
    socket.fire('connect');
    socket.connect.mockClear();
    socket.fire('disconnect', 'io server disconnect');
    expect(socket.connect).toHaveBeenCalledOnce();
  });

  it('reports status changes until unsubscribed', () => {
    const seen: string[] = [];
    const stop = echo.onRealtimeStatus((s) => seen.push(s));
    echo.subscribeLot(1);
    socket.fire('connect');
    socket.fire('disconnect', 'transport close');
    stop();
    socket.fire('connect');
    expect(seen).toEqual(['connecting', 'connected', 'disconnected']);
  });

  it('delivers events only for the requested lot and stops after cleanup', () => {
    const handler = vi.fn();
    const stop = echo.onBidPlaced(1, handler);
    socket.fire('bid:placed', { lotId: 2 });
    socket.fire('bid:placed', { lotId: 1 });
    expect(handler).toHaveBeenCalledOnce();
    stop();
    socket.fire('bid:placed', { lotId: 1 });
    expect(handler).toHaveBeenCalledOnce();
  });

  it('disconnects after the last lot is left', () => {
    echo.subscribeLot(1);
    echo.subscribeLot(2);
    socket.fire('connect');
    echo.unsubscribeLot(1);
    expect(socket.disconnect).not.toHaveBeenCalled();
    echo.unsubscribeLot(2);
    expect(socket.disconnect).toHaveBeenCalledOnce();
  });
});
