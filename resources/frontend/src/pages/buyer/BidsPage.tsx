import { useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { LIVE } from '@/components/admin/live';
import Pages from '@/components/Pages';
import { Badge, EmptyState, Spinner } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { api, imageUrl, type BidLot, type PaginatedResponse } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { price, time } from '@/lib/format';
import { useDocTitle } from '@/lib/useDocTitle';

const LINK = 'underline underline-offset-2';
const LABEL = { leading: 'You lead', outbid: 'Outbid', waiting: 'Not decided', won: 'Won', lost: 'Not won', not_sold: 'Not sold' } as const;
const RESULT = {
    leading: 'You have the highest bid.', outbid: 'Somebody else has the highest bid.',
    waiting: 'You have the highest bid, but it is below the reserve price. The seller decides.',
    won: 'You won this lot.', lost: 'Your bid did not win.', not_sold: 'This lot was not sold.',
} as const;

/** The time of the bidding, while the lot is still open. */
function bidding({ auction, result }: BidLot): string | null {
    if (result !== 'leading' && result !== 'outbid') return null;
    return new Date(auction.ends_at) > new Date() ? `The bidding ends on ${time(auction.ends_at)}.` : 'The bidding has ended. The result comes soon.';
}

/** The lots on which the user has bid, and how each of them stands. */
export default function BidsPage() {
    useDocTitle('My bids');
    const { user, loading } = useAuth();
    const [page, setPage] = useState(1);
    const { data, isLoading, isError, error } = useQuery({
        queryKey: ['my-bids', page], enabled: !!user, placeholderData: keepPreviousData, staleTime: 0, refetchInterval: 30_000, ...LIVE,
        queryFn: async () => (await api.get<PaginatedResponse<BidLot>>('/my/bids', { params: { page } })).data,
    });
    if (loading) return null;
    if (!user) return <p className="py-16 text-center text-[var(--color-text-muted)]"><Link to="/login" className={LINK}>Sign in</Link> to see your bids.</p>;
    return (
        <div className="max-w-3xl">
            <h1 className="mb-6 text-3xl font-semibold">My bids</h1>
            {isLoading && <div className="flex justify-center py-16"><Spinner size="lg" /></div>}
            {isError && <p role="alert" className="mb-4 text-sm text-red-600">{errorMessage(error, 'Your bids could not be loaded. Please try again.')}</p>}
            {data?.meta.total === 0 && <EmptyState title="No bids yet" description="Lots on which you bid in an auction appear here." action={<Link to="/auctions" className={LINK}>See the auctions</Link>} />}
            <ul className="space-y-4">
                {data?.data.map((lot) => {
                    const picture = imageUrl(lot.artwork.image_derivatives?.thumb);
                    return (
                        <li key={lot.id} className="flex gap-4 rounded-[var(--radius-lg)] border border-[var(--color-border)] px-5 py-4">
                            {picture && <img src={picture} alt="" className="h-20 w-20 shrink-0 rounded-[var(--radius-sm)] object-cover" />}
                            <div className="min-w-0 flex-1 text-sm">
                                <div className="flex items-start justify-between gap-3">
                                    <div className="min-w-0">
                                        <Link to={`/artworks/${lot.artwork.slug}`} className="block truncate text-base font-medium hover:underline">{lot.artwork.title}</Link>
                                        <p className="text-xs text-[var(--color-text-muted)]"><Link to={`/auctions/${lot.auction.id}`} className={LINK}>{lot.auction.title}</Link>, lot {lot.lot_number}</p>
                                    </div>
                                    <Badge variant={lot.result === 'won' ? 'sold' : lot.result === 'leading' ? 'auction' : 'default'}>{LABEL[lot.result]}</Badge>
                                </div>
                                <p className="mt-1">Your highest bid: <span className="font-semibold">{price(lot.amount_cents, lot.currency)}</span></p>
                                {lot.maximum_cents !== null && <p>We bid for you up to {price(lot.maximum_cents, lot.currency)}.</p>}
                                <p className="mt-1">{RESULT[lot.result]} {bidding(lot)} {lot.result === 'won' && <Link to="/wins" className={LINK}>See your won lots</Link>}</p>
                                {(lot.reserved || lot.result !== 'won') && <p className="mt-1 text-[var(--color-text-muted)]">{lot.reserved ? 'Money for this lot is still reserved on your card.' : 'No money for this lot is reserved on your card.'}</p>}
                            </div>
                        </li>
                    );
                })}
            </ul>
            {data && <Pages page={page} last={data.meta.last_page} onChange={setPage} />}
        </div>
    );
}
