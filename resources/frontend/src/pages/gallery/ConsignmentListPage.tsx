import { useState } from 'react';
import { Link } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import Action from '@/components/admin/Action';
import { LIVE } from '@/components/admin/live';
import Pages from '@/components/Pages';
import SaleForm from '@/components/SaleForm';
import { Badge, Button, EmptyState, Spinner } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { api, type GalleryConsignment, type PaginatedResponse } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { day } from '@/lib/format';
import { useDocTitle } from '@/lib/useDocTitle';

const LINK = 'underline underline-offset-2';
const STATUS = {
    draft: ['auction', 'Pending review'], active: ['default', 'Active'], completed: ['sold', 'Completed'], expired: ['draft', 'Expired'], terminated: ['draft', 'Ended'],
} as const;
const titleOf = (c: GalleryConsignment) => c.artwork?.title ?? `Artwork #${c.artwork_id}`;

function period({ starts_at, ends_at }: GalleryConsignment): string | null {
    if (starts_at && ends_at) return `${day(starts_at)} to ${day(ends_at)}`;
    return starts_at ? `From ${day(starts_at)}` : ends_at ? `Until ${day(ends_at)}` : null;
}

/** Where it stands, in a sentence. */
function news(c: GalleryConsignment): string | null {
    if (c.status === 'draft') return c.gallery ? (c.can_review ? 'It waits for your answer.' : 'It waits for the answer of the gallery.') : 'It has not started yet.';
    if (c.status !== 'active') return null;
    if (c.lot_status === 'draft') return 'The sale is a draft. The seller submits it under My sales.';
    if (['submitted', 'verification', 'approved'].includes(c.lot_status ?? '')) return 'The sale is being checked.';
    if (c.lot_status === 'sold') return 'It was sold.';
    if (c.lot_status) return 'It is for sale.';
    if (c.ends_at && new Date(c.ends_at) <= new Date()) return 'The agreed time is over.';
    return c.starts_at && new Date(c.starts_at) > new Date() ? 'It can be sold when the agreed time begins.' : 'It is not for sale now.';
}

function Steps({ c }: { c: GalleryConsignment }) {
    const [selling, setSelling] = useState(false);
    const about = titleOf(c);
    const post = (step: string, body?: object) => api.post(`/consignments/${c.id}/${step}`, body);
    if (selling && c.can_sell) return (
        <div className="w-full">
            <p className="mb-4">{c.can_review ? 'The work goes on sale as soon as you press the button.' : 'This makes a draft under My sales. Nobody else sees it before you submit it there.'}</p>
            <SaleForm artworkId={c.artwork_id} consignment={c.id} button={c.can_review ? 'Put up for sale' : 'Save'} onDone={() => setSelling(false)} onCancel={() => setSelling(false)} />
        </div>
    );
    return (
        <>
            {c.status === 'draft' && c.can_review && (
                <>
                    <Action reads="gallery-consignments" label="Approve" about={about} question="The consignment starts, and the work can be put up for sale." run={() => post('approve')} />
                    <Action reads="gallery-consignments" label="Ask for changes" about={about} question="The owner gets your text by e-mail." note="What should be different?" run={(reason) => post('request-changes', { reason })} />
                </>
            )}
            {c.can_start && !c.can_review && <Action reads="gallery-consignments" label="Start" about={about} question="The consignment starts, and the work can be put up for sale." run={() => post('activate')} />}
            {c.can_sell && <Button size="sm" variant="secondary" aria-label={`Put up for sale: ${about}`} onClick={() => setSelling(true)}>Put up for sale</Button>}
            {c.can_end && <Action reads="gallery-consignments" label="End" about={about} question={`The consignment ends${c.lot_status === 'draft' ? ', and the draft of the sale too' : ''}. This cannot be undone, but the work can be offered again.`} run={() => post('terminate')} />}
        </>
    );
}

/** Works that an artist gives to a gallery: for the artist, for the people of the gallery and for our staff. */
export default function ConsignmentListPage() {
    useDocTitle('Consignments');
    const { user, loading } = useAuth();
    const [page, setPage] = useState(1);
    const { data, isLoading, isError, error } = useQuery({
        queryKey: ['gallery-consignments', page], enabled: !!user, placeholderData: keepPreviousData, ...LIVE,
        queryFn: async () => (await api.get<PaginatedResponse<GalleryConsignment>>('/consignments', { params: { page } })).data,
    });
    if (loading) return null;
    if (!user) return (
        <div className="py-16 text-center">
            <p className="mb-4 text-[var(--color-text-muted)]">Sign in to view consignments.</p>
            <Link to="/login" className="inline-flex items-center rounded-[var(--radius-sm)] bg-[var(--color-accent)] px-4 py-2 text-sm font-medium text-[var(--color-accent-fg)] transition-colors hover:bg-[var(--color-accent-hover)]">Sign in</Link>
        </div>
    );
    const isStaff = user.role === 'admin' || user.role === 'operator';
    return (
        <div className="max-w-3xl">
            <h1 className="mb-6 text-3xl font-semibold">Consignments</h1>
            {isLoading && <div className="flex justify-center py-16"><Spinner size="lg" /></div>}
            {isError && <p role="alert" className="mb-4 text-sm text-red-600">{errorMessage(error, 'The consignments could not be loaded. Please try again.')}</p>}
            {data?.meta.total === 0 && (
                <EmptyState title="No consignments" description="Here are the works that you give to a gallery, and those that artists give to the gallery where you work."
                    action={user.role === 'artist' ? <Link to="/dashboard" className={LINK}>My works</Link> : undefined} />
            )}
            <ul className="space-y-4">
                {data?.data.map((c) => {
                    const [variant, label] = STATUS[c.status];
                    const hidden = !c.artwork || (!c.own && !isStaff && ['draft', 'archived'].includes(c.artwork.status)); // its page is only for the artist
                    return (
                        <li key={c.id} className="rounded-[var(--radius-lg)] border border-[var(--color-border)] px-5 py-4 text-sm">
                            <div className="flex items-start justify-between gap-3">
                                {hidden ? <p className="truncate text-base font-medium">{titleOf(c)}</p>
                                    : <Link to={`/artworks/${c.artwork!.slug}`} className="block truncate text-base font-medium hover:underline">{c.artwork!.title}</Link>}
                                <Badge variant={variant} className="whitespace-nowrap">{label}</Badge>
                            </div>
                            <p className="text-[var(--color-text-muted)]">{[!c.own && c.owner && `Owner: ${c.owner.name}`, c.gallery ? `Gallery: ${c.gallery.name}` : 'Without a gallery', c.artwork?.medium].filter(Boolean).join(' · ')}</p>
                            <p className="text-[var(--color-text-muted)]">{[`Commission: ${c.commission_bps / 100}%`, period(c)].filter(Boolean).join(' · ')}</p>
                            {c.notes && <p className="mt-1 whitespace-pre-line break-words">{c.notes}</p>}
                            {news(c) && <p className="mt-1">{news(c)} {c.own && c.lot_status && <Link to="/dashboard/sales" className={LINK}>My sales</Link>}</p>}
                            <div className="mt-3 flex flex-wrap items-start gap-2"><Steps c={c} /></div>
                        </li>
                    );
                })}
            </ul>
            {data && <Pages page={page} last={data.meta.last_page} onChange={setPage} />}
        </div>
    );
}
