/** A new idempotency key for the same order. Only for a caller that has first looked for what the old one made. */
export const nextKey = (key: string): string => `${key.replace(/_retry_\d+$/, '')}_retry_${Date.now()}`;

/**
 * The key for the attempt after a failed one. Stripe stores its answer to a key, also a refusal, and
 * repeats it for at least 24 hours: after an answer the next attempt needs a new key. When there was no
 * answer the key stays, because Stripe may have done the work.
 */
export const keyAfter = (key: string, error: any): string => (typeof error?.statusCode === 'number' ? nextKey(key) : key);
