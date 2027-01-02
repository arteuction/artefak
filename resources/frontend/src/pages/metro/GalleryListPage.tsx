import { useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { LIVE } from '@/components/admin/live';
import Pages from '@/components/Pages';
import { EmptyState, Spinner } from '@/components/ui';
import { api, type PaginatedResponse } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { words } from '@/lib/format';
import { useDocTitle } from '@/lib/useDocTitle';

type Gallery = { id: number; name: string; slug: string; type: string };

export default function GalleryListPage() {
    useDocTitle('Galleries');
    const [page, setPage] = useState(1);
    const { data, isLoading, isError, error } = useQuery({
        queryKey: ['galleries', page], placeholderData: keepPreviousData, ...LIVE,
        queryFn: async () => (await api.get<PaginatedResponse<Gallery>>('/galleries', { params: { page } })).data,
    });
    return (
        <div className="max-w-3xl">
            <h1 className="mb-6 text-3xl font-semibold">Galleries</h1>
            {isLoading && <div className="flex justify-center py-16"><Spinner size="lg" /></div>}
            {isError && <p role="alert" className="mb-4 text-sm text-red-600">{errorMessage(error, 'The galleries could not be loaded. Please try again.')}</p>}
            {data?.meta.total === 0 && <EmptyState title="No galleries yet" description="Galleries that sell with us will appear here." />}
            <ul className="space-y-3">
                {data?.data.map((gallery) => (
                    <li key={gallery.id} className="flex items-baseline justify-between gap-3 rounded-[var(--radius-lg)] border border-[var(--color-border)] px-5 py-4">
                        <Link to={`/galleries/${gallery.slug}`} className="min-w-0 break-words font-medium hover:underline">{gallery.name}</Link>
                        <span className="shrink-0 text-sm text-[var(--color-text-muted)]">{words(gallery.type)}</span>
                    </li>
                ))}
            </ul>
            {data && <Pages page={page} last={data.meta.last_page} onChange={setPage} />}
        </div>
    );
}
