/** Erased accounts keep their row, for the financial records. `.invalid` addresses never exist, so nobody else can own one. */
export const ERASED_DOMAIN = '@erased.invalid';
export const isErased = (email: string): boolean => email.toLowerCase().endsWith(ERASED_DOMAIN);
