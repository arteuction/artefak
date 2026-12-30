import { useParams, Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import axios from 'axios';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { onBidPlaced, onLotClosed, onRealtimeStatus, subscribeLot, unsubscribeLot } from '@/lib/echo';
import type { BidPlacedEvent, LotClosedEvent, RealtimeStatus } from '@/lib/echo';
import type { Auction, AuctionItem } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { useAuth } from '@/context/AuthContext';
import { Badge, Spinner } from '@/components/ui';
import { useDocTitle } from '@/lib/useDocTitle';
import AuctionTimer from '@/components/AuctionTimer';
import CardForm, { CardProblem, type CardFormHandle } from '@/components/CardForm';
import BidControl from '@/components/BidControl';
import type { BidResult, OutbidEvent as BidControlOutbidEvent } from '@/components/BidControl';

/** Events can be missed, so a live auction is also re-read from the API. */
const RECONCILE_MS = 15_000;

type AuctionWithItems = Auction & { items?: AuctionItem[] };

const LOT_STATUS_LABEL: Record<string, string> = {
    pending:         'Not open yet',
    open:            'Open',
    reserve_not_met: 'Reserve not met',
    sold:            'Sold',
    passed:          'Not sold',
    canceled:        'Cancelled',
};

function formatEur(cents: number, currency = 'EUR'): string {
    return new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(cents / 100);
}

/** What the API answers when the bank asks the bidder to confirm. */
function toConfirm(error: unknown): { payment_intent_id: string; client_secret: string } | null {
    const data = axios.isAxiosError(error) && error.response?.status === 402 ? error.response.data : null;
    return data?.code === 'confirmation_required' ? data : null;
}

export default function AuctionRoomPage() {
    const { id } = useParams<{ id: string }>();
    const queryClient = useQueryClient();
    const { user, loading: signingIn } = useAuth();
    const card = useRef<CardFormHandle>(null);
    const [liveBids, setLiveBids] = useState<Record<number, BidPlacedEvent>>({});
    const [recentBids, setRecentBids] = useState<BidPlacedEvent[]>([]);
    const [outbidByLot, setOutbidByLot] = useState<Record<number, BidControlOutbidEvent>>({});
    const [closedLots, setClosedLots] = useState<Record<number, LotClosedEvent>>({});
    const [connStatus, setConnStatus] = useState<RealtimeStatus>('connecting');
    // Highest bid of ours the server accepted, per lot, and lots with a bid in flight.
    const [myBids, setMyBids] = useState<Record<number, number>>({});
    const [pendingLots, setPendingLots] = useState<Record<number, boolean>>({});

    const { data: auction, isLoading } = useQuery({
        queryKey: ['auction', id],
        queryFn: async () => {
            const res = await api.get<AuctionWithItems>(`/auctions/${id}`);
            return res.data;
        },
        enabled: !!id,
        refetchInterval: (query) => (query.state.data?.status === 'live' ? RECONCILE_MS : false),
    });

    useDocTitle(auction?.title ?? null);

    const lotKey = (auction?.items ?? []).map((lot) => lot.id).join(',');

    // Live updates from the NestJS bid gateway, one room per lot
    useEffect(() => {
        if (!lotKey) return;
        const lotIds = lotKey.split(',').map(Number);
        const refetch = () => void queryClient.invalidateQueries({ queryKey: ['auction', id] });

        const cleanups = lotIds.flatMap((lotId) => [
            onBidPlaced(lotId, (e) => {
                setLiveBids((prev) => ({ ...prev, [lotId]: e }));
                setRecentBids((prev) => [e, ...prev].slice(0, 20));
                refetch();
            }),
            onLotClosed(lotId, (e) => {
                setClosedLots((prev) => ({ ...prev, [lotId]: e }));
                refetch();
            }),
        ]);

        let dropped = false;
        cleanups.push(
            onRealtimeStatus((next) => {
                setConnStatus(next);
                if (next === 'disconnected') dropped = true;
                if (next === 'connected' && dropped) {
                    dropped = false;
                    refetch(); // recover whatever was missed while offline
                }
            }),
        );
        lotIds.forEach(subscribeLot);

        return () => {
            cleanups.forEach((cleanup) => cleanup());
            lotIds.forEach(unsubscribeLot);
        };
    }, [id, lotKey, queryClient]);

    // The gateway sends no outbid event and hides bidder identity, so compare our
    // last accepted bid with the leading one. Skipped while a bid is in flight:
    // its own broadcast can arrive before the HTTP response.
    useEffect(() => {
        setOutbidByLot((prev) => {
            const next: Record<number, BidControlOutbidEvent> = {};
            for (const lot of auction?.items ?? []) {
                const mine = myBids[lot.id];
                const leading = Math.max(lot.current_bid_cents ?? 0, liveBids[lot.id]?.amount_cents ?? 0);
                if (mine === undefined || pendingLots[lot.id] || leading <= mine) continue;
                // BidControl reacts to identity, so keep the object while nothing changed.
                next[lot.id] = prev[lot.id]?.newLeadingBidCents === leading
                    ? prev[lot.id]
                    : { auctionItemId: lot.id, newLeadingBidCents: leading, currency: lot.currency };
            }
            return next;
        });
    }, [auction, liveBids, myBids, pendingLots]);

    const bidMutation = useMutation({
        mutationFn: async ({ lotId, amountCents }: { lotId: number; amountCents: number }) => {
            const send = async (payment: { payment_method_id: string } | { payment_intent_id: string }) =>
                (await api.post<{ bid_id: string; amount_cents: string }>(
                    `/auctions/${id}/items/${lotId}/bids`, { amount_cents: amountCents, ...payment },
                )).data;
            if (!card.current) throw new CardProblem('Please enter your card first.');
            try {
                return await send({ payment_method_id: await card.current.paymentMethod() });
            } catch (error) {
                const bank = toConfirm(error);
                if (!bank) throw error;
                await card.current.confirm(bank.client_secret);
                return send({ payment_intent_id: bank.payment_intent_id });
            }
        },
        // Also after a failure: somebody else may have been faster, or only the answer was lost.
        onSettled: () => {
            void queryClient.invalidateQueries({ queryKey: ['auction', id] });
        },
    });

    const handleBid = useCallback(
        (lotId: number) =>
            async (amountCents: number): Promise<BidResult> => {
                setPendingLots((prev) => ({ ...prev, [lotId]: true }));
                try {
                    const data = await bidMutation.mutateAsync({ lotId, amountCents });
                    const accepted = Number(data.amount_cents);
                    setMyBids((prev) => ({ ...prev, [lotId]: accepted }));
                    return { status: 'accepted', amountCents: accepted };
                } catch (err: unknown) {
                    if (err instanceof CardProblem) return { status: 'rejected', message: err.message };
                    return {
                        status: 'rejected',
                        message: errorMessage(err, 'We do not know if your bid was placed. Look at the current bid before you try again.'),
                    };
                } finally {
                    setPendingLots((prev) => ({ ...prev, [lotId]: false }));
                }
            },
        [id, bidMutation],
    );

    if (isLoading) {
        return (
            <div className="flex justify-center py-24">
                <Spinner size="lg" />
            </div>
        );
    }

    if (!auction) {
        return <p className="text-red-600">Auction not found.</p>;
    }

    const isLive = auction.status === 'live';

    return (
        <div className="max-w-4xl">
            {/* Header */}
            <nav className="text-sm text-[var(--color-text-faint)] mb-4 flex items-center gap-1.5">
                <Link to="/auctions" className="hover:text-[var(--color-text)] transition-colors">
                    Auctions
                </Link>
                <span>/</span>
                <span className="text-[var(--color-text-muted)] truncate">{auction.title}</span>
            </nav>

            <div className="flex items-center gap-3 mb-6 flex-wrap">
                <h1 className="text-3xl font-semibold flex-1">{auction.title}</h1>

                {isLive && (
                    <Badge variant="live" pulse>
                        LIVE
                    </Badge>
                )}

                {/* Countdown */}
                {isLive && (
                    <span className="text-sm bg-[var(--color-bg-muted)] px-3 py-1 rounded-[var(--radius-sm)]">
                        <AuctionTimer endsAt={auction.ends_at ?? null} />
                    </span>
                )}

                {/* Connection indicator */}
                <span
                    className={[
                        'flex items-center gap-1.5 text-xs px-2 py-1 rounded-[var(--radius-full)]',
                        connStatus === 'connected'
                            ? 'bg-green-50 text-green-700'
                            : connStatus === 'disconnected'
                            ? 'bg-red-50 text-red-700'
                            : 'bg-[var(--color-bg-muted)] text-[var(--color-text-faint)]',
                    ].join(' ')}
                >
                    <span
                        className={[
                            'h-1.5 w-1.5 rounded-full',
                            connStatus === 'connected'
                                ? 'bg-green-500'
                                : connStatus === 'disconnected'
                                ? 'bg-red-500 animate-pulse'
                                : 'bg-gray-400 animate-pulse',
                        ].join(' ')}
                    />
                    {connStatus === 'connected' ? 'Connected' : connStatus === 'disconnected' ? 'Reconnecting…' : 'Connecting…'}
                </span>
            </div>



            {(!auction.items || auction.items.length === 0) && (
                <p className="text-[var(--color-text-muted)] text-sm">No lots in this auction yet.</p>
            )}

            <div className="grid md:grid-cols-3 gap-6">
                {/* Lots */}
                <div className="md:col-span-2 space-y-4">
                    {isLive && user && <CardForm ref={card} />}
                    {(auction.items ?? []).map((lot) => {
                        const live = liveBids[lot.id];
                        const closed = closedLots[lot.id];
                        // The API wins once it reports a final status; the event covers the gap before.
                        const effectiveStatus = closed && lot.status === 'open'
                            ? (closed.winning_bid_cents !== null ? 'sold' : 'passed')
                            : lot.status;
                        const currentBidCents = closed?.winning_bid_cents
                            ?? (Math.max(lot.current_bid_cents ?? 0, live?.amount_cents ?? 0) || null);
                        // A newer bid can arrive before the API is read again. Its step is the same.
                        const step = lot.current_bid_cents === null ? 0 : lot.next_bid_cents - lot.current_bid_cents;
                        const minNextCents = Math.max(lot.next_bid_cents, (currentBidCents ?? 0) + step);

                        const lotOutbidEvent = outbidByLot[lot.id] ?? null;

                        return (
                            <div
                                key={lot.id}
                                className={[
                                    'rounded-[var(--radius-lg)] border px-5 py-5 transition-all',
                                    lotOutbidEvent ? 'border-amber-400 bg-amber-50' : live ? 'border-[var(--color-border-strong)]' : 'border-[var(--color-border)]',
                                ].join(' ')}
                            >
                                <div className="flex items-start justify-between mb-3">
                                    <div>
                                        <p className="text-xs text-[var(--color-text-faint)]">Lot {lot.lot_number}</p>
                                        <Link to={`/artworks/${lot.artwork.slug}`} className="text-sm hover:underline">
                                            {lot.artwork.title}
                                        </Link>
                                        <p className="font-semibold text-xl mt-0.5">
                                            {currentBidCents
                                                ? formatEur(currentBidCents, lot.currency)
                                                : lot.starting_bid_cents
                                                ? `Starting ${formatEur(lot.starting_bid_cents, lot.currency)}`
                                                : 'No bids yet'}
                                        </p>
                                        <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                                            {lot.bid_count} bid{lot.bid_count !== 1 ? 's' : ''}
                                            {live && (
                                                <span className="ml-2 text-green-700 font-medium">● Just updated</span>
                                            )}
                                        </p>
                                    </div>
                                    <Badge variant={effectiveStatus === 'open' ? 'default' : 'draft'}>
                                        {LOT_STATUS_LABEL[effectiveStatus] ?? effectiveStatus}
                                    </Badge>
                                </div>

                                {isLive && effectiveStatus === 'open' && !user && !signingIn && (
                                    <Link to="/login" className="mt-3 inline-block text-sm underline">Sign in to bid</Link>
                                )}
                                {isLive && effectiveStatus === 'open' && user && (
                                    <div className="mt-3">
                                        <BidControl
                                            minBidCents={minNextCents}
                                            currency={lot.currency}
                                            connectionStatus={connStatus}
                                            outbidEvent={lotOutbidEvent}
                                            onBid={handleBid(lot.id)}
                                        />
                                    </div>
                                )}
                            </div>
                        );
                    })}
                </div>

                {/* Bid history sidebar */}
                <div className="space-y-2">
                    <h2 className="text-sm font-medium text-[var(--color-text)] mb-3">Recent bids</h2>
                    {recentBids.length === 0 && (
                        <p className="text-xs text-[var(--color-text-faint)]">
                            {isLive ? 'No bids yet — be the first!' : 'No live bid stream available.'}
                        </p>
                    )}
                    {recentBids.map((bid, i) => (
                        <div
                            key={`${bid.bidId}-${i}`}
                            className="flex justify-between items-center text-xs border-b border-[var(--color-border)] pb-2"
                        >
                            <span className="text-[var(--color-text-muted)]">
                                Lot {auction.items?.find((lot) => lot.id === bid.lotId)?.lot_number}
                            </span>
                            <span className="font-medium text-[var(--color-text)]">
                                {formatEur(bid.amount_cents, bid.currency)}
                            </span>
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}
