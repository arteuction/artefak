import { useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import type { PaginatedResponse, Venue } from '@/lib/api';
import { Badge, EmptyState, Spinner } from '@/components/ui';
import { LIVE } from '@/components/admin/live';
import Pages from '@/components/Pages';
import { errorMessage } from '@/lib/errors';
import { useDocTitle } from '@/lib/useDocTitle';
import { routeFacts, type CityRoute } from './city-routes';

/** Walks from one venue to the next. Nothing is shown while there are none. */
function CityRoutes() {
    const { data, isError, error } = useQuery({
        queryKey: ['city-routes'], ...LIVE,
        queryFn: async () => (await api.get<{ routes: (CityRoute & { stops_count: number })[] }>('/artmetro/routes')).data.routes,
    });
    if (!isError && !data?.length) return null;
    return (
        <section aria-label="City routes" className="mb-8">
            <h2 className="mb-3 text-lg font-medium">City routes</h2>
            {isError && <p role="alert" className="text-sm text-red-600">{errorMessage(error, 'The routes could not be loaded. Please try again.')}</p>}
            <ul className="space-y-2 text-sm">
                {data?.map((route) => (
                    <li key={route.id}>
                        <Link to={`/metro/routes/${route.id}`} className="font-medium hover:underline">{route.title}</Link>
                        <p className="text-[var(--color-text-muted)]">{routeFacts(route)}, {route.stops_count === 1 ? 'one stop' : `${route.stops_count} stops`}</p>
                    </li>
                ))}
            </ul>
        </section>
    );
}

export default function VenueListPage() {
    useDocTitle('ArtMetro');
    const [page, setPage] = useState(1);
    const { data, isLoading, isError, error } = useQuery({
        queryKey: ['venues', page], placeholderData: keepPreviousData, ...LIVE,
        queryFn: async () => {
            const res = await api.get<PaginatedResponse<Venue>>('/venues', { params: { page } });
            return res.data;
        },
    });

    return (
        <div>
            <div className="mb-6">
                <h1 className="text-3xl font-semibold">ArtMetro</h1>
                <p className="text-[var(--color-text-muted)] mt-1 text-sm">
                    Find art displayed at venues across the city. See also the <Link to="/galleries" className="underline underline-offset-2">galleries</Link>.
                </p>
            </div>

            <CityRoutes />

            <h2 className="mb-3 text-lg font-medium">Venues</h2>

            {isLoading && (
                <div className="flex justify-center py-16">
                    <Spinner size="lg" />
                </div>
            )}

            {isError && <p role="alert" className="text-sm text-red-600">{errorMessage(error, 'The venues could not be loaded. Please try again.')}</p>}

            {data && data.data.length === 0 && (
                <EmptyState
                    title="No venues yet"
                    description="Partner venues with displayed artworks will appear here."
                />
            )}

            {data && data.data.length > 0 && (
                <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                    {data.data.map((venue) => (
                        <Link
                            key={venue.id}
                            to={`/metro/${venue.slug}`}
                            className="group rounded-[var(--radius-lg)] border border-[var(--color-border)] p-5 hover:border-[var(--color-border-strong)] transition-colors bg-[var(--color-bg)]"
                        >
                            <div className="flex items-start justify-between gap-2 mb-2">
                                <h3 className="font-medium group-hover:underline leading-tight">{venue.name}</h3>
                                <Badge variant={venue.status === 'active' ? 'default' : 'draft'}>
                                    {venue.status === 'active' ? 'Open' : 'Closed'}
                                </Badge>
                            </div>
                            {venue.city && (
                                <p className="text-sm text-[var(--color-text-muted)]">{venue.city}</p>
                            )}
                            {venue.address && (
                                <p className="text-xs text-[var(--color-text-faint)] mt-0.5 truncate">{venue.address}</p>
                            )}
                            {venue.description && (
                                <p className="text-xs text-[var(--color-text-faint)] mt-2 line-clamp-2">
                                    {venue.description}
                                </p>
                            )}
                        </Link>
                    ))}
                </div>
            )}

            {data && <Pages page={page} last={data.meta.last_page} onChange={setPage} />}
        </div>
    );
}
