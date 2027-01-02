import type { ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { LIVE } from '@/components/admin/live';
import { Spinner } from '@/components/ui';
import WebLink from '@/components/WebLink';
import { api } from '@/lib/api';
import { errorMessage, isMissing } from '@/lib/errors';
import { price, words } from '@/lib/format';
import { useDocTitle } from '@/lib/useDocTitle';
import Exhibitions, { type Exhibition } from './Exhibitions';

type GalleryProfile = {
    gallery: {
        id: number; name: string; slug: string; type: string; website: string | null; contact_email: string | null;
        venue: { id: number; name: string; slug: string; address: string | null } | null;
    };
    active_lots: { id: number; buy_now_price_cents: number | null; currency: string; artwork: { id: number; title: string; slug: string } }[];
    exhibitions: Exhibition[];
    staff: { id: number; role: string; user: { id: number; name: string } }[];
};

const LINK = 'underline underline-offset-2';

function Part({ title, children }: { title: string; children: ReactNode }) {
    return <section aria-label={title} className="mt-8"><h2 className="mb-3 text-lg font-medium">{title}</h2>{children}</section>;
}

/** An end without a time is midnight, and that whole day still counts. */
const notOver = ({ ends_at }: Exhibition) => new Date(ends_at).getTime() >= new Date().setUTCHours(0, 0, 0, 0);

export default function GalleryPage() {
    const { slug } = useParams<{ slug: string }>();
    const { data, isLoading, error } = useQuery({
        queryKey: ['gallery', slug], enabled: !!slug, ...LIVE,
        queryFn: async () => (await api.get<GalleryProfile>(`/galleries/${slug}/profile`)).data,
    });
    useDocTitle(data?.gallery.name ?? 'Gallery', data && { path: `/galleries/${data.gallery.slug}` });

    if (isLoading) return <div className="flex justify-center py-24"><Spinner size="lg" /></div>;
    if (!data) return (
        <div className="text-sm">
            {isMissing(error)
                ? <p className="mb-4">Gallery not found.</p>
                : <p role="alert" className="mb-4 text-red-600">{errorMessage(error, 'This gallery could not be loaded. Please try again.')}</p>}
            <Link to="/galleries" className={LINK}>All galleries</Link>
        </div>
    );
    const { gallery, active_lots: lots, staff } = data;
    const exhibitions = data.exhibitions.filter(notOver);
    return (
        <div className="max-w-3xl">
            <nav aria-label="Breadcrumb" className="mb-4 flex items-center gap-1.5 text-sm text-[var(--color-text-faint)]">
                <Link to="/galleries" className="transition-colors hover:text-[var(--color-text)]">Galleries</Link>
                <span>/</span>
                <span className="truncate text-[var(--color-text-muted)]">{gallery.name}</span>
            </nav>
            <h1 className="mb-2 text-3xl font-semibold">{gallery.name}</h1>
            <div className="space-y-1 text-sm text-[var(--color-text-muted)]">
                <p>{words(gallery.type)}</p>
                {gallery.venue && <p><Link to={`/metro/${gallery.venue.slug}`} className={LINK}>{gallery.venue.name}</Link>{gallery.venue.address && `, ${gallery.venue.address}`}</p>}
                {gallery.website && <p><WebLink to={gallery.website} /></p>}
                {gallery.contact_email && <p><a href={`mailto:${gallery.contact_email}`} className={`break-all ${LINK}`}>{gallery.contact_email}</a></p>}
            </div>
            {exhibitions.length > 0 && <Part title="Exhibitions"><Exhibitions list={exhibitions} /></Part>}
            <Part title="Works for sale">
                {lots.length === 0 && <p className="text-sm text-[var(--color-text-muted)]">Nothing for sale now.</p>}
                <ul className="space-y-2">
                    {lots.map((lot) => (
                        <li key={lot.id} className="flex items-baseline justify-between gap-3 rounded-[var(--radius-md)] border border-[var(--color-border)] px-4 py-3 text-sm">
                            <Link to={`/artworks/${lot.artwork.slug}`} className="min-w-0 break-words font-medium hover:underline">{lot.artwork.title}</Link>
                            {lot.buy_now_price_cents !== null && <span className="shrink-0">{price(lot.buy_now_price_cents, lot.currency)}</span>}
                        </li>
                    ))}
                </ul>
            </Part>
            {staff.length > 0 && (
                <Part title="People">
                    <ul className="space-y-1 text-sm">{staff.map((member) => <li key={member.id}>{member.user.name}, {member.role}</li>)}</ul>
                </Part>
            )}
        </div>
    );
}
