import { useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import Action from '@/components/admin/Action';
import { LIVE } from '@/components/admin/live';
import Status from '@/components/admin/Status';
import Pages from '@/components/Pages';
import ReportProblem from '@/components/ReportProblem';
import SaleForm from '@/components/SaleForm';
import { Button, EmptyState, Spinner } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { api, imageUrl, type LotForSale, type PaginatedResponse } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { price, time } from '@/lib/format';
import { useDocTitle } from '@/lib/useDocTitle';

const BUTTON = 'inline-flex items-center rounded-[var(--radius-sm)] bg-[var(--color-accent)] px-4 py-2 text-sm font-medium text-[var(--color-accent-fg)] transition-colors hover:bg-[var(--color-accent-hover)]';
const LINK = 'underline underline-offset-2';

/** The auction in which the lot is or was sold, not one that ended without a sale. */
const auctionOf = (lot: LotForSale) => (lot.auction && (lot.waiting_bid || (lot.status === 'sold' ? ['sold'] : ['pending', 'open', 'sold']).includes(lot.auction.item_status)) ? lot.auction : null);

const PROGRESS = {
    unpaid: 'The buyer has not paid yet.', paid: 'The buyer has paid.', shipped: 'The work is on its way to the buyer.', delivered: 'The buyer has the work.',
    disputed: 'There is a problem with the payment.',
} as const;
const sold = ({ sale, currency }: LotForSale) => `Sold${sale?.price_cents ? ` for ${price(sale.price_cents, currency)}` : ''}.${sale?.progress ? ` ${PROGRESS[sale.progress]}` : ''}`;

/** What happens next with the lot, in a sentence for the seller. */
function news(lot: LotForSale): string {
    if (lot.waiting_bid) {
        const { amount_cents, counter_offer_cents } = lot.waiting_bid;
        const bid = `The highest bid was ${price(amount_cents, lot.currency)}, below your reserve price.`;
        return counter_offer_cents ? `${bid} The bidder was asked for ${price(counter_offer_cents, lot.currency)}.` : `${bid} You decide whether to sell.`;
    }
    switch (lot.status) {
        case 'draft': return 'Only you can see this. Submit it when it is ready.';
        case 'submitted': case 'verification': return 'We are checking it.';
        case 'approved': return 'We have accepted it. Next it goes into the catalogue.';
        case 'sold': return lot.refunded ? 'The payment was given back to the buyer.' : sold(lot);
        case 'unsold': return 'It was not sold.';
        case 'archived': return 'This sale has ended.';
    }
    if (lot.auction?.item_status === 'open') return `The bidding ends on ${time(lot.auction.ends_at)}.`;
    if (lot.auction?.item_status === 'pending') return `The bidding starts on ${time(lot.auction.starts_at)}.`;
    const before = lot.auction && ['passed', 'reserve_not_met'].includes(lot.auction.item_status) ? `It was not sold in the auction “${lot.auction.title}”. ` : '';
    if (lot.sale_mode === 'auction') return before ? `${before}It can join another one.` : 'It is waiting for an auction.';
    return before + (lot.status === 'active' ? 'Buyers can make an offer now.' : 'It is in the catalogue. Buyers can make an offer as soon as we put it on sale.');
}

const prices = (lot: LotForSale) => ([['Starting bid', lot.starting_bid_cents], ['Reserve price', lot.reserve_price_cents], ['Fixed price', lot.buy_now_price_cents]] as const)
    .flatMap(([name, cents]) => (cents ? [`${name} ${price(cents, lot.currency)}`] : [])).join(', ');

function Steps({ lot }: { lot: LotForSale }) {
    const title = lot.artwork.title;
    const [changing, setChanging] = useState(false);
    if (lot.status === 'draft' && changing) return <SaleForm artworkId={lot.artwork.id} lot={lot} onDone={() => setChanging(false)} onCancel={() => setChanging(false)} />;
    if (lot.waiting_bid) {
        const { reserve_id, amount_cents, counter_offer_cents } = lot.waiting_bid;
        return (
            <>
                {!counter_offer_cents && <Action reads="my-lots" label="Sell at this price" about={title} question={`Sell for ${price(amount_cents, lot.currency)}? This cannot be undone.`} run={() => api.post(`/reserves/${reserve_id}/waive`)} />}
                <Action reads="my-lots" label="Decline the bid" about={title} question="You keep the work, and the bidder gets the reserved money back. This cannot be undone." run={() => api.post(`/reserves/${reserve_id}/decline`)} />
            </>
        );
    }
    if (lot.can_sell_again) return <Link to={`/dashboard/artworks/${lot.artwork.slug}/sell`} className={LINK}>Sell it again</Link>;
    if (['sold', 'unsold', 'archived'].includes(lot.status) || ['pending', 'open'].includes(lot.auction?.item_status ?? '')) return null;
    return (
        <>
            {lot.status === 'draft' && (
                <>
                    <Action reads="my-lots" label="Submit" about={title} question="We check the work and its prices. After this you cannot change them any more." run={() => api.post(`/art-lots/${lot.id}/transitions/submit`)} />
                    <Button size="sm" variant="ghost" aria-label={`Change: ${title}`} onClick={() => setChanging(true)}>Change</Button>
                </>
            )}
            <Action reads="my-lots" label="Take back" about={title} run={() => api.post(`/art-lots/${lot.id}/transitions/withdraw`)}
                question={`This ends the sale${lot.open_offers > 0 ? ' and refuses the offers that wait' : ''}. You can then sell the work again, also at another price.`} />
        </>
    );
}

/** Everything that a seller has put up for sale, and what they can do next. */
export default function SalesPage() {
    useDocTitle('My sales');
    const { user, loading } = useAuth();
    const [page, setPage] = useState(1);
    const { data, isLoading, isError, error } = useQuery({
        queryKey: ['my-lots', page], enabled: !!user, placeholderData: keepPreviousData, ...LIVE,
        queryFn: async () => (await api.get<PaginatedResponse<LotForSale>>('/my/lots', { params: { page } })).data,
    });
    if (loading) return null;
    if (!user) return (
        <div className="py-16 text-center">
            <p className="mb-4 text-[var(--color-text-muted)]">Sign in to see what you sell.</p>
            <Link to="/login" className={BUTTON}>Sign in</Link>
        </div>
    );
    return (
        <div className="max-w-3xl">
            <div className="mb-6 flex flex-wrap items-baseline justify-between gap-3">
                <h1 className="text-3xl font-semibold">My sales</h1>
                <Link to="/dashboard/income" className={`text-sm ${LINK}`}>My income</Link>
            </div>
            {isLoading && <div className="flex justify-center py-16"><Spinner size="lg" /></div>}
            {isError && <p role="alert" className="mb-4 text-sm text-red-600">{errorMessage(error, 'Your sales could not be loaded. Please try again.')}</p>}
            {data?.meta.total === 0 && <EmptyState title="Nothing for sale yet" description="Choose one of your artworks and press Sell." action={<Link to="/dashboard" className={BUTTON}>My artworks</Link>} />}
            <ul className="space-y-4">
                {data?.data.map((lot) => {
                    const picture = imageUrl(lot.artwork.image_derivatives?.thumb);
                    return (
                        <li key={lot.id} className="flex gap-4 rounded-[var(--radius-lg)] border border-[var(--color-border)] px-5 py-4">
                            {picture && <img src={picture} alt="" className="h-20 w-20 shrink-0 rounded-[var(--radius-sm)] object-cover" />}
                            <div className="min-w-0 flex-1 text-sm">
                                <div className="flex items-start justify-between gap-3">
                                    <Link to={`/artworks/${lot.artwork.slug}`} className="block truncate text-base font-medium hover:underline">{lot.artwork.title}</Link>
                                    <Status value={lot.status} />
                                </div>
                                {prices(lot) && <p className="text-[var(--color-text-muted)]">{prices(lot)}</p>}
                                {auctionOf(lot) && <p className="text-[var(--color-text-muted)]">Auction: {auctionOf(lot)!.title}</p>}
                                <p className="mt-1">{news(lot)}</p>
                                {lot.open_offers > 0 && <p className="mt-1"><Link to="/gallery/offers" className={LINK}>{lot.open_offers === 1 ? 'One offer waits' : `${lot.open_offers} offers wait`} for your answer</Link></p>}
                                <div className="mt-3 flex flex-wrap items-start gap-2"><Steps lot={lot} /></div>
                                {lot.status === 'sold' && <ReportProblem as="seller" title={lot.artwork.title} about={{ art_lot_id: lot.id }} />}
                            </div>
                        </li>
                    );
                })}
            </ul>
            {data && <Pages page={page} last={data.meta.last_page} onChange={setPage} />}
        </div>
    );
}
