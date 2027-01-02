import { loadStripe } from '@stripe/stripe-js/pure';
import type { Stripe } from '@stripe/stripe-js';

/** Everybody can read this key. Only a publishable one is accepted. */
const key: unknown = import.meta.env.VITE_STRIPE_KEY;

export const cardPayments = typeof key === 'string' && /^pk_(test|live)_/.test(key);

/** Loads the script of Stripe from js.stripe.com. Only pages that take a card call this. */
export async function getStripe(): Promise<Stripe> {
    const stripe = cardPayments ? await loadStripe(key as string) : null;
    if (!stripe) throw new Error('Card payments are not configured');
    return stripe;
}
