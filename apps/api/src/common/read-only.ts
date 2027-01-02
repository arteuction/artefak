/**
 * READ_ONLY=true: this instance only reads. It can run beside another application that owns the database,
 * to compare answers and speed. Three things hold, each without the others: every request that could
 * change something gets 503, no background job runs, and the database refuses every write of our connections.
 * Nobody can sign in, because that stores a token.
 */
export function readOnly(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.READ_ONLY ?? '';
  // "1" or "yes" must not start an instance that writes.
  if (!['', 'true', 'false'].includes(value)) throw new Error('READ_ONLY has to be "true" or "false".');
  return value === 'true';
}

/** The same address, and MariaDB refuses every write on its connections. Other options, such as `ssl`, stay. */
export function readOnlyAddress(address: string): string {
  const url = new URL(address);
  url.searchParams.set('initSql', 'SET@@session.tx_read_only=1'); // the driver would keep a "+" for a space
  return url.toString();
}
