import { useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { LIVE } from '@/components/admin/live';
import Pages from '@/components/Pages';
import { Badge, Button, EmptyState, Spinner } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { api, imageUrl, type PaginatedResponse, type WatchedThing } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { useDocTitle } from '@/lib/useDocTitle';

const LINK = 'underline underline-offset-2';

function Row({ thing: { id, subject } }: { thing: WatchedThing }) {
    const queryClient = useQueryClient();
    const remove = useMutation({
        networkMode: 'always',
        mutationFn: () => api.delete(`/watchlist/${id}`),
        onSettled: () => queryClient.invalidateQueries({ queryKey: ['watchlist'] }),
    });
    // A lot has its work inside, a work is the thing itself.
    const work = subject?.artwork ?? subject;
    const picture = imageUrl(work?.image_derivatives?.thumb);
    return (
        <li className="flex items-center gap-4 rounded-[var(--radius-lg)] border border-[var(--color-border)] px-5 py-4 text-sm">
            {picture && <img src={picture} alt="" className="h-16 w-16 shrink-0 rounded-[var(--radius-sm)] object-cover" />}
            <div className="min-w-0 flex-1">
                {work ? <Link to={`/artworks/${work.slug}`} className="block truncate text-base font-medium hover:underline">{work.title}</Link> : <p className="text-[var(--color-text-muted)]">This is no longer available.</p>}
                {subject?.auction && <p className="text-xs text-[var(--color-text-muted)]">In the auction <Link to={`/auctions/${subject.auction.id}`} className={LINK}>{subject.auction.title}</Link></p>}
                {remove.isError && <p role="alert" className="mt-1 text-xs text-red-600">{errorMessage(remove.error, 'No answer from the server. Please try again.')}</p>}
            </div>
            {subject?.status === 'sold' && <Badge variant="sold">Sold</Badge>}
            <Button size="sm" variant="secondary" aria-label={`Remove: ${work?.title ?? 'no longer available'}`} loading={remove.isPending} onClick={() => remove.mutate()}>Remove</Button>
        </li>
    );
}

/** The works that the user keeps. */
export default function WatchlistPage() {
    useDocTitle('Works that you keep');
    const { user, loading } = useAuth();
    const [page, setPage] = useState(1);
    const { data, isLoading, isError, error } = useQuery({
        queryKey: ['watchlist', 'page', page], enabled: !!user, placeholderData: keepPreviousData, staleTime: 0, ...LIVE,
        queryFn: async () => (await api.get<PaginatedResponse<WatchedThing>>('/watchlist', { params: { page } })).data,
    });
    if (loading) return null;
    if (!user) return <p className="py-16 text-center text-[var(--color-text-muted)]"><Link to="/login" className={LINK}>Sign in</Link> to see the works that you keep.</p>;
    return (
        <div className="max-w-3xl">
            <h1 className="mb-6 text-3xl font-semibold">Works that you keep</h1>
            {isLoading && <div className="flex justify-center py-16"><Spinner size="lg" /></div>}
            {isError && <p role="alert" className="mb-4 text-sm text-red-600">{errorMessage(error, 'Your list could not be loaded. Please try again.')}</p>}
            {data?.meta.total === 0 && <EmptyState title="Nothing here yet" description="Use the button Keep on the page of a work." action={<Link to="/artworks" className={LINK}>See the artworks</Link>} />}
            <ul className="space-y-4">{data?.data.map((thing) => <Row key={thing.id} thing={thing} />)}</ul>
            {data && <Pages page={page} last={data.meta.last_page} onChange={setPage} />}
        </div>
    );
}
