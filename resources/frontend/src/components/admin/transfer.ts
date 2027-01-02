export interface Attempt { attempt: number; external_ref: string | null; stripe_transfer_id: string | null }

/** An older attempt left no mark in Stripe, so the server cannot find out whether the money was sent. */
export const needsLook = (row: Attempt) => row.external_ref === null && row.stripe_transfer_id === null && row.attempt > 0;
