import { useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { LIVE } from '@/components/admin/live';
import Pages from '@/components/Pages';
import { EmptyState, Spinner } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { api, type PaginatedResponse } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { day, price } from '@/lib/format';
import { useDocTitle } from '@/lib/useDocTitle';

type Share = {
    id: number;
    amount_cents: number;
    /** The part of the share that went back to the buyer. */
    refunded_cents: number;
    currency: string;
    status: 'pending' | 'processing' | 'transferred' | 'reversal_pending' | 'reversed' | 'canceled';
    stripe_transfer_id: string | null;
    subject: { type: 'artwork' | 'book'; title: string; slug: string } | null;
    settlement: { gross_cents: number; created_at: string | null };
};
type Sum = { currency: string; settlement_count: number; allocated_cents: number; pending_cents: number; transferred_cents: number; reversed_cents: number };
type Income = PaginatedResponse<Share> & { summary: Sum[] };

/** Where the share is. A refund can stop a transfer before it was sent, so then the rest still waits. */
function state({ status, amount_cents, refunded_cents, stripe_transfer_id }: Share): string {
    if (refunded_cents >= amount_cents && refunded_cents > 0) return 'The payment was given back to the buyer.';
    if (status === 'canceled') return 'It is not paid out any more.';
    return status === 'transferred' || status === 'reversed' || (status === 'reversal_pending' && stripe_transfer_id) ? 'Paid out.' : 'Not paid out yet.';
}

/** What somebody earned with works and books. */
export default function IncomePage() {
    useDocTitle('My income');
    const { user, loading } = useAuth();
    const [page, setPage] = useState(1);
    const { data, isLoading, isError, error } = useQuery({
        queryKey: ['my-income', page], enabled: !!user, placeholderData: keepPreviousData, ...LIVE,
        queryFn: async () => (await api.get<Income>('/payouts/artist', { params: { page } })).data,
    });
    if (loading) return null;
    if (!user) return <p className="py-16 text-center"><Link to="/login" className="underline">Sign in</Link> to see your income.</p>;
    return (
        <div className="max-w-3xl">
            <h1 className="mb-2 text-3xl font-semibold">My income</h1>
            <p className="mb-6 text-sm text-[var(--color-text-muted)]">Your share of each sale is recorded here. The line says when it has been paid out.</p>
            {isLoading && <div className="flex justify-center py-16"><Spinner size="lg" /></div>}
            {isError && <p role="alert" className="mb-4 text-sm text-red-600">{errorMessage(error, 'Your income could not be loaded. Please try again.')}</p>}
            {data?.meta.total === 0 && <EmptyState title="No income yet" description="Your share appears here when a buyer has paid for a work or a book of yours." />}
            {data?.summary.map((sum) => (
                <section key={sum.currency} aria-label={`All sales in ${sum.currency}`} className="mb-6 rounded-[var(--radius-lg)] border border-[var(--color-border)] px-5 py-4">
                    <h2 className="mb-2 font-medium">{sum.settlement_count === 1 ? 'One sale' : `${sum.settlement_count} sales`} in {sum.currency}</h2>
                    <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
                        {([['Your share', sum.allocated_cents], ['Not paid out yet', sum.pending_cents], ['Paid out', sum.transferred_cents], ['Given back', sum.reversed_cents]] as const).map(([name, cents]) => (
                            <div key={name}><dt className="text-[var(--color-text-muted)]">{name}</dt><dd className="font-medium">{price(cents, sum.currency)}</dd></div>
                        ))}
                    </dl>
                </section>
            ))}
            <ul className="space-y-3">
                {data?.data.map((share) => {
                    const { subject, settlement, currency } = share;
                    return (
                        <li key={share.id} className="rounded-[var(--radius-lg)] border border-[var(--color-border)] px-5 py-4 text-sm">
                            <div className="flex items-start justify-between gap-3">
                                {subject ? <Link to={`/${subject.type === 'book' ? 'library' : 'artworks'}/${subject.slug}`} className="min-w-0 break-words text-base font-medium hover:underline">{subject.title}</Link> : <p className="text-base font-medium">A sale</p>}
                                {settlement.created_at && <span className="shrink-0 text-[var(--color-text-muted)]">{day(settlement.created_at)}</span>}
                            </div>
                            <p className="text-[var(--color-text-muted)]">Sold for {price(settlement.gross_cents, currency)}. Your share: {price(share.amount_cents, currency)}.</p>
                            {share.refunded_cents > 0 && share.refunded_cents < share.amount_cents && <p className="text-[var(--color-text-muted)]">{price(share.refunded_cents, currency)} of your share went back to the buyer.</p>}
                            <p className="mt-1">{state(share)}</p>
                        </li>
                    );
                })}
            </ul>
            {data && <Pages page={page} last={data.meta.last_page} onChange={setPage} />}
        </div>
    );
}
