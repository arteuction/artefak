import { Throttle } from '@nestjs/throttler';

/** At most `limit` requests per minute from one address to this route. Every other route has the limit of AppModule. */
export const PerMinute = (limit: number) => Throttle({ default: { limit, ttl: 60_000 } });

/**
 * Which proxies may say who the visitor is (X-Forwarded-For). Without this, every visitor behind
 * Caddy has the address of Caddy, so they share one limit and the audit log shows no real address.
 * TRUST_PROXY: addresses or ranges, with commas. By default only a proxy on this machine.
 */
export const trustProxy = () => process.env.TRUST_PROXY?.trim() || 'loopback';
