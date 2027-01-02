import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { LIVE } from '@/components/admin/live';
import { Spinner } from '@/components/ui';
import { api } from '@/lib/api';
import { errorMessage, isMissing } from '@/lib/errors';
import { useDocTitle } from '@/lib/useDocTitle';
import { routeFacts, type CityRoute } from './city-routes';

type RouteWithStops = CityRoute & {
    description: string | null;
    stops: { sort_order: number; notes: string | null; venue: { id: number; name: string; slug: string; type: string; locality: string } }[];
};

/** A walk through the city, from one venue to the next. */
export default function RoutePage() {
    const { id } = useParams<{ id: string }>();
    const { data: route, isLoading, error } = useQuery({
        queryKey: ['city-route', id], enabled: !!id, ...LIVE,
        queryFn: async () => (await api.get<{ route: RouteWithStops }>(`/artmetro/routes/${id}`)).data.route,
    });
    useDocTitle(route?.title ?? 'City route', route && { path: `/metro/routes/${route.id}`, description: route.description });

    if (isLoading) return <div className="flex justify-center py-24"><Spinner size="lg" /></div>;
    if (!route) return (
        <div className="text-sm">
            {/^\d+$/.test(id ?? '') && !isMissing(error)
                ? <p role="alert" className="mb-4 text-red-600">{errorMessage(error, 'This route could not be loaded. Please try again.')}</p>
                : <p className="mb-4">Route not found.</p>}
            <Link to="/metro" className="underline underline-offset-2">All routes and venues</Link>
        </div>
    );
    return (
        <div className="max-w-3xl">
            <nav aria-label="Breadcrumb" className="mb-4 flex items-center gap-1.5 text-sm text-[var(--color-text-faint)]">
                <Link to="/metro" className="transition-colors hover:text-[var(--color-text)]">ArtMetro</Link>
                <span>/</span>
                <span className="truncate text-[var(--color-text-muted)]">{route.title}</span>
            </nav>
            <h1 className="mb-1 text-3xl font-semibold">{route.title}</h1>
            <p className="mb-4 text-sm text-[var(--color-text-muted)]">{routeFacts(route)}</p>
            {route.description && <p className="mb-6 whitespace-pre-line text-sm leading-relaxed text-[var(--color-text-muted)]">{route.description}</p>}
            <h2 className="mb-3 text-lg font-medium">Stops</h2>
            {route.stops.length === 0 && <p className="text-sm text-[var(--color-text-muted)]">This route has no stops yet.</p>}
            <ol className="space-y-3">
                {route.stops.map(({ venue, notes }, index) => (
                    <li key={venue.id} className="flex gap-4 rounded-[var(--radius-md)] border border-[var(--color-border)] px-4 py-3 text-sm">
                        <span aria-hidden="true" className="font-medium text-[var(--color-text-muted)]">{index + 1}</span>
                        <div className="min-w-0">
                            <Link to={`/metro/${venue.slug}`} className="font-medium hover:underline">{venue.name}</Link>
                            <p className="text-xs text-[var(--color-text-muted)]">{venue.locality}</p>
                            {notes && <p className="mt-1 whitespace-pre-line break-words">{notes}</p>}
                        </div>
                    </li>
                ))}
            </ol>
        </div>
    );
}
