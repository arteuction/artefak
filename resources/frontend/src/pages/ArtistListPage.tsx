import { useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { LIVE } from '@/components/admin/live';
import Pages from '@/components/Pages';
import { EmptyState, Spinner } from '@/components/ui';
import { api, type ArtistProfile, type PaginatedResponse } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { useDocTitle } from '@/lib/useDocTitle';

export default function ArtistListPage() {
    useDocTitle('Artists');
    const [page, setPage] = useState(1);
    const { data, isLoading, isError, error } = useQuery({
        queryKey: ['artists', page], placeholderData: keepPreviousData, ...LIVE,
        queryFn: async () => (await api.get<PaginatedResponse<ArtistProfile>>('/artists', { params: { page } })).data,
    });
    return (
        <div className="max-w-3xl">
            <h1 className="mb-6 text-3xl font-semibold">Artists</h1>
            {isLoading && <div className="flex justify-center py-16"><Spinner size="lg" /></div>}
            {isError && <p role="alert" className="mb-4 text-sm text-red-600">{errorMessage(error, 'The artists could not be loaded. Please try again.')}</p>}
            {data?.meta.total === 0 && <EmptyState title="No artists yet" description="Artists appear here after we have checked their profile." />}
            <ul className="space-y-3">
                {data?.data.map((artist) => (
                    <li key={artist.id} className="rounded-[var(--radius-lg)] border border-[var(--color-border)] px-5 py-4">
                        <Link to={`/artists/${artist.slug}`} className="break-words font-medium hover:underline">{artist.display_name}</Link>
                        {artist.bio && <p className="mt-1 line-clamp-2 break-words text-sm text-[var(--color-text-muted)]">{artist.bio}</p>}
                    </li>
                ))}
            </ul>
            {data && <Pages page={page} last={data.meta.last_page} onChange={setPage} />}
        </div>
    );
}
