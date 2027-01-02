import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import type { PaginatedResponse, SellNowOffer } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { useAuth } from '@/context/AuthContext';
import { LIVE } from '@/components/admin/live';
import DeliveryAddress from '@/components/DeliveryAddress';
import Pages from '@/components/Pages';
import ReportProblem from '@/components/ReportProblem';
import { Badge, Button, EmptyState, Spinner } from '@/components/ui';
import { useDocTitle } from '@/lib/useDocTitle';

const STATUS_VARIANT: Record<string, 'default' | 'live' | 'sold' | 'draft' | 'auction'> = {
    submitted:  'default',
    countered:  'auction',
    accepted:   'sold',
    rejected:   'draft',
    expired:    'draft',
    paid:       'sold',
    delivered:  'sold',
    closed:     'draft',
};

const STATUS_LABEL: Record<string, string> = {
    submitted:  'Submitted',
    countered:  'Countered',
    accepted:   'Accepted',
    rejected:   'Rejected',
    expired:    'Expired',
    paid:       'Paid',
    delivered:  'Delivered',
    closed:     'Closed',
};

function formatEur(cents: number, currency = 'EUR'): string {
    return new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(cents / 100);
}

function CounterOfferRow({ offer, onAction }: { offer: SellNowOffer; onAction: () => void }) {
    const acceptMutation = useMutation({
        mutationFn: async () => api.post(`/sell-now-offers/${offer.id}/accept`),
        onSuccess: onAction,
    });

    const rejectMutation = useMutation({
        mutationFn: async () => api.post(`/sell-now-offers/${offer.id}/reject`),
        onSuccess: onAction,
    });

    return (
        <div className="mt-3 rounded-[var(--radius-md)] bg-[var(--color-bg-subtle)] border border-[var(--color-border)] p-4">
            <p className="text-sm font-medium text-[var(--color-text)]">
                Counter-offer received:{' '}
                <span className="text-amber-700">
                    {formatEur(offer.counter_price_cents!, offer.currency)}
                </span>
            </p>
            <p className="text-xs text-[var(--color-text-muted)] mt-1 mb-3">
                The gallery has proposed a new price. Accept or decline below.
            </p>
            <div className="flex gap-2">
                <Button
                    size="sm"
                    loading={acceptMutation.isPending}
                    disabled={rejectMutation.isPending}
                    onClick={() => acceptMutation.mutate()}
                >
                    Accept counter-offer
                </Button>
                <Button
                    variant="secondary"
                    size="sm"
                    loading={rejectMutation.isPending}
                    disabled={acceptMutation.isPending}
                    onClick={() => rejectMutation.mutate()}
                >
                    Decline
                </Button>
            </div>
            {(acceptMutation.isError || rejectMutation.isError) && (
                <p role="alert" className="text-xs text-red-600 mt-2">{errorMessage(acceptMutation.error ?? rejectMutation.error, 'Action failed. Please try again.')}</p>
            )}
        </div>
    );
}

function PayNowButton({ offerId }: { offerId: number }) {
    const checkoutMutation = useMutation({
        mutationFn: async () => {
            const res = await api.post<{ url: string }>(`/sell-now-offers/${offerId}/checkout-session`);
            return res.data;
        },
        onSuccess: ({ url }) => {
            window.location.href = url;
        },
    });

    return (
        <div className="mt-2">
            <Button
                size="sm"
                loading={checkoutMutation.isPending}
                onClick={() => checkoutMutation.mutate()}
            >
                Pay now
            </Button>
            {checkoutMutation.isError && (
                <p className="text-xs text-red-600 mt-1">
                    {errorMessage(checkoutMutation.error, 'Could not start checkout. Please try again.')}
                </p>
            )}
        </div>
    );
}

/** What happens with a work that was bought. */
function purchase({ status, delivery, refunded }: SellNowOffer): string | null {
    if (!['paid', 'delivered', 'closed'].includes(status)) return null;
    if (refunded) return 'Your payment was refunded.';
    if (status !== 'paid') return delivery?.delivered_at ? `Delivered on ${new Date(delivery.delivered_at).toLocaleDateString('en-GB', { dateStyle: 'medium' })}.` : 'Delivered.';
    if (delivery?.shipped_at) return `Sent with ${delivery.carrier}. Tracking number: ${delivery.tracking_number}`;
    return delivery ? 'Payment complete. We are preparing the shipment to this address.' : 'Payment complete. Where should we send the work?';
}

export default function OfferListPage() {
    useDocTitle('My offers');
    const payment = useSearchParams()[0].get('payment'); // set when Stripe sends the buyer back
    const { user } = useAuth();
    const queryClient = useQueryClient();

    const [page, setPage] = useState(1);
    const { data, isLoading, isError } = useQuery({
        queryKey: ['my-offers', page], placeholderData: keepPreviousData, ...LIVE,
        queryFn: async () => {
            const res = await api.get<PaginatedResponse<SellNowOffer>>('/my/sell-now-offers', { params: { page } });
            return res.data;
        },
        enabled: !!user,
    });

    const refreshOffers = () => {
        void queryClient.invalidateQueries({ queryKey: ['my-offers'] });
    };

    if (!user) {
        return (
            <div className="text-center py-16">
                <p className="text-[var(--color-text-muted)] mb-4">Sign in to view your offers.</p>
                <Link
                    to="/login"
                    className="inline-flex items-center rounded-[var(--radius-sm)] bg-[var(--color-accent)] text-[var(--color-accent-fg)] px-4 py-2 text-sm font-medium hover:bg-[var(--color-accent-hover)] transition-colors"
                >
                    Sign in
                </Link>
            </div>
        );
    }

    return (
        <div className="max-w-3xl">
            <h1 className="text-3xl font-semibold mb-6">My offers</h1>

            {payment === 'success' && (
                <p role="status" className="mb-4 text-sm text-green-700">
                    Thank you. The offer is marked as paid as soon as Stripe confirms the payment.
                </p>
            )}
            {payment === 'cancelled' && (
                <p role="status" className="mb-4 text-sm text-[var(--color-text-muted)]">
                    The payment was cancelled. Nothing was charged.
                </p>
            )}

            {isLoading && (
                <div className="flex justify-center py-16">
                    <Spinner size="lg" />
                </div>
            )}

            {isError && <p role="alert" className="mb-4 text-sm text-red-600">Your offers could not be loaded. Please try again later.</p>}

            {data && data.data.length === 0 && (
                <EmptyState
                    title="No offers yet"
                    description="Browse artworks and make an offer to get started."
                    action={
                        <Link
                            to="/artworks"
                            className="inline-flex items-center rounded-[var(--radius-sm)] bg-[var(--color-accent)] text-[var(--color-accent-fg)] px-4 py-2 text-sm font-medium hover:bg-[var(--color-accent-hover)] transition-colors"
                        >
                            Browse artworks
                        </Link>
                    }
                />
            )}

            {data && data.data.length > 0 && (
                <div className="space-y-4">
                    {data.data.map((offer) => (
                        <div
                            key={offer.id}
                            className="rounded-[var(--radius-lg)] border border-[var(--color-border)] px-5 py-4 bg-[var(--color-bg)]"
                        >
                            <div className="flex items-start justify-between gap-4">
                                <div className="min-w-0">
                                    {offer.artwork && (
                                        <Link
                                            to={`/artworks/${offer.artwork.slug}`}
                                            className="font-medium hover:underline truncate block"
                                        >
                                            {offer.artwork.title}
                                        </Link>
                                    )}
                                    <div className="flex items-center gap-2 mt-1 text-sm text-[var(--color-text-muted)]">
                                        <span>
                                            Your offer:{' '}
                                            <span className="font-medium text-[var(--color-text)]">
                                                {formatEur(offer.offered_price_cents, offer.currency)}
                                            </span>
                                        </span>
                                        {offer.expires_at && offer.status === 'submitted' && (
                                            <span className="text-xs text-[var(--color-text-faint)]">
                                                · expires{' '}
                                                {new Date(offer.expires_at).toLocaleDateString('en-GB', {
                                                    day: 'numeric',
                                                    month: 'short',
                                                })}
                                            </span>
                                        )}
                                    </div>

                                    {purchase(offer) && <p className="text-sm mt-1">{purchase(offer)}</p>}
                                    {offer.status === 'accepted' && (
                                        <PayNowButton offerId={offer.id} />
                                    )}
                                </div>
                                <Badge variant={STATUS_VARIANT[offer.status] ?? 'default'}>
                                    {offer.refunded ? 'Refunded' : offer.status === 'paid' && offer.delivery?.shipped_at ? 'On its way' : STATUS_LABEL[offer.status] ?? offer.status}
                                </Badge>
                            </div>

                            {offer.status === 'countered' && offer.counter_price_cents != null && offer.counter_price_cents > 0 && (
                                <CounterOfferRow offer={offer} onAction={refreshOffers} />
                            )}
                            {!offer.refunded && (offer.status === 'paid' || (offer.delivery && ['delivered', 'closed'].includes(offer.status))) && (
                                <DeliveryAddress title={offer.artwork?.title ?? 'the work'} url={`/sell-now-offers/${offer.id}/shipping-address`} address={offer.delivery ?? null} onSaved={refreshOffers} />
                            )}
                            {purchase(offer) && <ReportProblem as="buyer" title={offer.artwork?.title ?? 'the work'} about={{ sell_now_offer_id: offer.id }} />}
                        </div>
                    ))}
                </div>
            )}
            {data && <Pages page={page} last={data.meta.last_page} onChange={setPage} />}
        </div>
    );
}
