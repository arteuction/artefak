import { useEffect, useRef, useState } from 'react';
import type { AutomaticBidding } from '@/lib/api';
import { toCents } from '@/lib/money';

// ── Public types ─────────────────────────────────────────────────────────────

export type BidResult =
    | { status: 'accepted'; amountCents: number }
    | { status: 'rejected'; message: string };

export type OutbidEvent = {
    auctionItemId: number;
    newLeadingBidCents: number;
    currency: string;
    /** Somebody else offered the same amount. Who leads then depends on the auction: the first or the last one. */
    tie?: boolean;
};

export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected';

// ── Internal state machine ───────────────────────────────────────────────────

type BidState =
    | { kind: 'idle' }
    | { kind: 'submitting' }
    | { kind: 'confirmed'; amountCents: number; maximumCents: number | null }
    | { kind: 'rejected'; message: string };

// ── Helpers ──────────────────────────────────────────────────────────────────

function formatCurrency(cents: number, currency: string): string {
    return new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(cents / 100);
}

// ── Props ────────────────────────────────────────────────────────────────────

export type BidControlProps = {
    /** Minimum acceptable bid in cents. */
    minBidCents: number;
    currency: string;
    connectionStatus: ConnectionStatus;
    /**
     * Non-null when Reverb delivered an outbid event for this lot.
     * BidControl reflects it immediately without HTTP round-trip.
     * The parent should pass the latest event object; identity change drives the update.
     */
    outbidEvent: OutbidEvent | null;
    /**
     * Injected bid action — keeps HTTP concerns out of the component and
     * makes the submission path fully deterministic in tests.
     */
    onBid: (amountCents: number, automatic: boolean) => Promise<BidResult>;
    automaticBidding?: AutomaticBidding;
    /** The active maximum of this bidder, who leads then. */
    maximumCents?: number | null;
    /** When true the component renders but bidding is not possible (e.g. lot closed). */
    disabled?: boolean;
};

// ── Component ────────────────────────────────────────────────────────────────

export default function BidControl({
    minBidCents,
    currency,
    connectionStatus,
    outbidEvent,
    onBid,
    automaticBidding = 'disabled',
    maximumCents = null,
    disabled = false,
}: BidControlProps) {
    const [bidState, setBidState] = useState<BidState>({ kind: 'idle' });
    const [inputValue, setInputValue] = useState('');
    const [wantsMaximum, setWantsMaximum] = useState(false);
    const mustGiveMaximum = automaticBidding === 'required' || maximumCents !== null;
    const automatic = mustGiveMaximum || (automaticBidding === 'enabled' && wantsMaximum);
    const minCents = maximumCents !== null ? maximumCents + 1 : minBidCents;

    // A number that was typed as a maximum must stay one when the lead is lost before the click.
    useEffect(() => { if (maximumCents !== null) setWantsMaximum(true); }, [maximumCents]);

    // Hard guard: prevents duplicate submissions regardless of React render timing.
    const submittingRef = useRef(false);

    // ── Reverb outbid event ─────────────────────────────────────────────────
    // Reflect a competing bid immediately. The identity of outbidEvent (not its
    // content) triggers the effect — the parent must pass a new object reference
    // for each distinct event.
    const outbidEventRef = useRef<OutbidEvent | null>(null);
    useEffect(() => {
        if (!outbidEvent) return;
        if (outbidEvent === outbidEventRef.current) return; // same reference, skip
        outbidEventRef.current = outbidEvent;

        // Show outbid state even if currently submitting — the competing bid landed.
        // The user's in-flight request may still succeed on the backend; that will
        // be reflected when the HTTP response arrives and setBidState is called.
        // The reason of a rejection stays: it is why the bidder is still outbid.
        setBidState((state) => (state.kind === 'rejected' ? state : { kind: 'idle' }));
    }, [outbidEvent]);

    // ── Auto-reset confirmed → idle ─────────────────────────────────────────
    useEffect(() => {
        if (bidState.kind !== 'confirmed') return;
        const id = setTimeout(() => setBidState({ kind: 'idle' }), 3_000);
        return () => clearTimeout(id);
    }, [bidState]);

    // ── Submit handler ──────────────────────────────────────────────────────
    const handleSubmit = async () => {
        if (submittingRef.current || disabled) return;

        const rawCents = toCents(inputValue);
        if (rawCents === null || rawCents < minCents) {
            const least = formatCurrency(minCents, currency);
            setBidState({ kind: 'rejected', message: maximumCents !== null ? `The new maximum must be at least ${least}` : `Minimum bid is ${least}` });
            return;
        }

        submittingRef.current = true;
        setBidState({ kind: 'submitting' });

        try {
            // HTTP response is authoritative. Confirmed = server accepted the bid.
            // We do NOT wait for a Reverb event to reflect success.
            const result = await onBid(rawCents, automatic);

            if (result.status === 'accepted') {
                setInputValue('');
                setBidState({ kind: 'confirmed', amountCents: result.amountCents, maximumCents: automatic ? rawCents : null });
            } else {
                setBidState({ kind: 'rejected', message: result.message });
            }
        } catch (err: unknown) {
            const msg =
                (err as { response?: { data?: { message?: string } } })?.response?.data?.message
                ?? 'Something went wrong. Please try again.';
            setBidState({ kind: 'rejected', message: msg });
        } finally {
            submittingRef.current = false;
        }
    };

    // ── Derived flags ───────────────────────────────────────────────────────
    const isSubmitting = bidState.kind === 'submitting';
    const isDisabled   = disabled || isSubmitting;
    const minEur       = formatCurrency(minCents, currency);

    return (
        <div data-testid="bid-control">
            {/* Disconnection warning — shown but does NOT prevent bidding by default.
                The server validates every bid; the UI exposes the connection state
                and leaves the product decision (allow/block) to the caller via `disabled`. */}
            {connectionStatus === 'disconnected' && (
                <div
                    role="alert"
                    data-testid="disconnection-warning"
                    style={{
                        background: 'var(--color-bg-muted)',
                        border: '1px solid var(--color-border-strong)',
                        borderRadius: 'var(--radius-md)',
                        padding: '0.625rem 0.875rem',
                        marginBottom: '0.75rem',
                        fontSize: '0.8125rem',
                        color: 'var(--color-text-muted)',
                        fontFamily: 'var(--font-ui)',
                    }}
                >
                    Live updates paused — bids will still be validated by the server.
                </div>
            )}

            {connectionStatus === 'connecting' && (
                <div
                    data-testid="connecting-notice"
                    style={{
                        fontSize: '0.75rem',
                        color: 'var(--color-text-faint)',
                        marginBottom: '0.5rem',
                        fontFamily: 'var(--font-ui)',
                    }}
                >
                    Connecting to live auction…
                </div>
            )}

            {/* Outbid banner */}
            {outbidEvent && (bidState.kind === 'idle' || bidState.kind === 'rejected') && (
                <div
                    role="status"
                    data-testid="outbid-banner"
                    style={{
                        background: '#fffbeb',
                        border: '1px solid #d97706',
                        borderRadius: 'var(--radius-md)',
                        padding: '0.625rem 0.875rem',
                        marginBottom: '0.75rem',
                        fontSize: '0.8125rem',
                        fontFamily: 'var(--font-ui)',
                        color: '#92400e',
                    }}
                >
                    You've been outbid. New leading bid:{' '}
                    <strong>{formatCurrency(outbidEvent.newLeadingBidCents, outbidEvent.currency)}</strong>
                    {outbidEvent.tie && '. Somebody else offered the same amount and leads by the rules of this auction.'}
                </div>
            )}

            {/* Confirmed banner */}
            {bidState.kind === 'confirmed' && (
                <div
                    role="status"
                    data-testid="confirmed-banner"
                    style={{
                        background: '#f0fdf4',
                        border: '1px solid #22c55e',
                        borderRadius: 'var(--radius-md)',
                        padding: '0.625rem 0.875rem',
                        marginBottom: '0.75rem',
                        fontSize: '0.8125rem',
                        fontFamily: 'var(--font-ui)',
                        color: '#166534',
                    }}
                >
                    Bid confirmed — {formatCurrency(bidState.amountCents, currency)}
                    {bidState.maximumCents !== null && `, your maximum is ${formatCurrency(bidState.maximumCents, currency)}`}
                </div>
            )}

            {/* Rejected banner */}
            {bidState.kind === 'rejected' && (
                <div
                    role="alert"
                    data-testid="rejected-banner"
                    style={{
                        background: 'var(--color-live-bg)',
                        border: '1px solid var(--color-live)',
                        borderRadius: 'var(--radius-md)',
                        padding: '0.625rem 0.875rem',
                        marginBottom: '0.75rem',
                        fontSize: '0.8125rem',
                        fontFamily: 'var(--font-ui)',
                        color: 'var(--color-live)',
                    }}
                >
                    {bidState.message}
                </div>
            )}

            {maximumCents !== null && (
                <p className="mb-2 text-sm">You lead. We bid for you up to {formatCurrency(maximumCents, currency)}.</p>
            )}

            {/* Bid input row */}
            {!disabled && (
                <div style={{ display: 'flex', gap: '0.5rem' }}>
                    <input
                        type="number"
                        data-testid="bid-input"
                        aria-label={`${automatic ? 'Your maximum' : 'Bid amount'} in ${currency}, minimum ${minEur}`}
                        min={(minCents / 100).toFixed(2)}
                        step="0.01"
                        placeholder={`Min ${minEur}`}
                        value={inputValue}
                        disabled={isDisabled}
                        onChange={(e) => {
                            setInputValue(e.target.value);
                            // Clear rejection when user starts typing a new value
                            if (bidState.kind === 'rejected') setBidState({ kind: 'idle' });
                        }}
                        style={{
                            flex: 1,
                            padding: '0.5rem 0.75rem',
                            border: '1px solid var(--color-border)',
                            borderRadius: 'var(--radius-md)',
                            fontFamily: 'var(--font-ui)',
                            fontSize: '0.875rem',
                            color: 'var(--color-text)',
                            background: isDisabled ? 'var(--color-bg-muted)' : 'var(--color-bg)',
                        }}
                    />
                    <button
                        type="button"
                        data-testid="bid-submit"
                        aria-label="Submit bid"
                        disabled={isDisabled || !inputValue}
                        onClick={handleSubmit}
                        style={{
                            padding: '0.5rem 1.25rem',
                            background: isDisabled ? 'var(--color-bg-muted)' : 'var(--color-action)',
                            color: isDisabled ? 'var(--color-text-faint)' : 'var(--color-action-fg)',
                            border: 'none',
                            borderRadius: 'var(--radius-md)',
                            fontFamily: 'var(--font-ui)',
                            fontSize: '0.875rem',
                            fontWeight: 500,
                            cursor: isDisabled ? 'not-allowed' : 'pointer',
                        }}
                    >
                        {isSubmitting ? '…' : maximumCents !== null ? 'Raise' : 'Bid'}
                    </button>
                </div>
            )}
            {!disabled && automaticBidding === 'enabled' && !mustGiveMaximum && (
                <label className="mt-2 flex items-start gap-2 text-xs text-[var(--color-text-muted)]">
                    <input type="checkbox" checked={wantsMaximum} disabled={isSubmitting} onChange={(e) => setWantsMaximum(e.target.checked)} />
                    This is my maximum. Bid for me, only as much as it takes to lead.
                </label>
            )}
            {!disabled && automaticBidding === 'required' && maximumCents === null && (
                <p className="mt-2 text-xs text-[var(--color-text-muted)]">Enter your maximum. We bid for you, only as much as it takes to lead.</p>
            )}
        </div>
    );
}
