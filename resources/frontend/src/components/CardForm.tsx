import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import type { Stripe, StripeCardElement } from '@stripe/stripe-js';
import { cardPayments, getStripe } from '@/lib/stripe';

/** Something that the bidder can solve. The message is for them. */
export class CardProblem extends Error {}

export interface CardFormHandle {
    /** Stripe accepts it for one payment only, so every bid needs a new one. */
    paymentMethod(): Promise<string>;
    /** Opens the window of the bank (3-D Secure), and returns after the bidder has confirmed. */
    confirm(clientSecret: string): Promise<void>;
}

const NOT_READY = 'The card form is not ready yet. Please wait a moment.';

/** The card number stays in a frame of Stripe. Neither this website nor our server sees it. */
export default function CardForm({ ref }: { ref: Ref<CardFormHandle> }) {
    const frame = useRef<HTMLDivElement>(null);
    const form = useRef<{ stripe: Stripe; card: StripeCardElement } | null>(null);
    const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
    const [problem, setProblem] = useState<string | null>(null);

    useEffect(() => {
        if (!cardPayments) return;
        let gone = false;
        getStripe().then((stripe) => {
            if (gone || !frame.current) return;
            const card = stripe.elements({ locale: 'en' }).create('card', { hidePostalCode: true });
            card.on('ready', () => setState('ready'));
            card.on('loaderror', () => setState('failed'));
            card.on('change', (event) => setProblem(event.error?.message ?? null));
            card.mount(frame.current);
            form.current = { stripe, card };
        }).catch(() => { if (!gone) setState('failed'); });
        return () => {
            gone = true;
            form.current?.card.destroy();
            form.current = null;
        };
    }, []);

    useImperativeHandle(ref, () => ({
        async paymentMethod() {
            if (!form.current) throw new CardProblem(NOT_READY);
            const { stripe, card } = form.current;
            const { paymentMethod, error } = await stripe.createPaymentMethod({ type: 'card', card });
            if (error) {
                if (error.type === 'validation_error') card.focus();
                throw new CardProblem(error.message ?? 'The card cannot be used.');
            }
            return paymentMethod.id;
        },
        async confirm(clientSecret) {
            if (!form.current) throw new CardProblem(NOT_READY);
            const { error } = await form.current.stripe.handleNextAction({ clientSecret });
            if (error) throw new CardProblem(error.message ?? 'The bank did not confirm the payment.');
        },
    }), []);

    if (!cardPayments || state === 'failed') {
        return (
            <p role="alert" className="mb-4 rounded-[var(--radius-md)] border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-800">
                {cardPayments
                    ? 'The card form could not be loaded. Turn off content blockers for this page and load it again.'
                    : 'Bids are not possible at the moment, because card payments are not set up.'}
            </p>
        );
    }

    return (
        <section aria-labelledby="card-form" className="mb-4 rounded-[var(--radius-lg)] border border-[var(--color-border)] px-5 py-4">
            <h2 id="card-form" className="mb-2 text-sm font-medium">Your card for bids</h2>
            <div ref={frame} data-testid="card-frame" aria-busy={state === 'loading'}
                className="min-h-10 rounded-[var(--radius-md)] border border-[var(--color-border)] bg-white px-3 py-2.5" />
            {problem && <p role="alert" className="mt-1.5 text-xs text-red-700">{problem}</p>}
            <p className="mt-2 text-xs text-[var(--color-text-muted)]">
                You pay only if you win. Until then your bank reserves the amount of every bid you make, so two bids on one lot
                reserve both amounts. When the lot closes, the bids that did not win are released.
            </p>
        </section>
    );
}
