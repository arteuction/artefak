import { useId, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { LIVE } from '@/components/admin/live';
import { Button, Input, Spinner } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { api, type Artwork, type PaginatedResponse } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { toCents } from '@/lib/money';
import { useDocTitle } from '@/lib/useDocTitle';

type Gallery = { id: number; name: string };
const FIELD = 'w-full rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 text-sm';

async function allGalleries(): Promise<Gallery[]> {
    const found: Gallery[] = [];
    for (let page = 1, last = 1; page <= last; page++) {
        const { data } = await api.get<PaginatedResponse<Gallery>>('/galleries', { params: { page, per_page: 100 } });
        found.push(...data.data);
        last = data.meta.last_page;
    }
    return found;
}

/** An artist offers one of their works to a gallery. */
export default function ConsignPage() {
    useDocTitle('Give a work to a gallery');
    const { slug } = useParams<{ slug: string }>();
    const id = useId();
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const { user, loading } = useAuth();
    const [wrong, setWrong] = useState<string | null>(null);
    const work = useQuery({ queryKey: ['artwork-edit', slug], enabled: !!user, ...LIVE, queryFn: async () => (await api.get<Artwork>(`/artworks/${slug}`)).data });
    const galleries = useQuery({ queryKey: ['all-galleries'], enabled: !!user, ...LIVE, queryFn: allGalleries });
    const give = useMutation({
        networkMode: 'always',
        mutationFn: (body: object) => api.post('/consignments', body),
        onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ['gallery-consignments'] }); navigate('/gallery/consignments'); },
    });
    if (loading) return null;
    if (!user) return <p className="py-16 text-center"><Link to="/login" className="underline">Sign in</Link> to give a work to a gallery.</p>;
    if (work.isLoading || galleries.isLoading) return <div className="flex justify-center py-24"><Spinner size="lg" /></div>;
    if (!work.data || !galleries.data) return <p role="alert" className="text-red-600">{errorMessage(work.error ?? galleries.error, 'The page could not be loaded. Please try again.')}</p>;
    const artwork = work.data;

    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const typed = (name: string) => String(form.get(name) ?? '').trim();
        const commission_bps = toCents(typed('commission')); // a hundredth of a percent, as a cent is a hundredth of a euro
        const [from, until] = [typed('from'), typed('until')];
        if (commission_bps === null || commission_bps > 10_000) { setWrong('Commission: please write a number from 0 to 100, such as 15 or 12.5.'); return; }
        if (from && until && until < from) { setWrong('The last day is before the first day.'); return; }
        setWrong(null);
        give.mutate({
            artwork_id: artwork.id, gallery_id: Number(typed('gallery')), commission_bps, notes: typed('notes') || null,
            starts_at: from || null, ends_at: until ? `${until}T23:59:59Z` : null, // the last day counts too
        });
    };
    return (
        <div className="max-w-xl">
            <h1 className="mb-1 text-3xl font-semibold">Give “{artwork.title}” to a gallery</h1>
            <p className="mb-6 text-sm text-[var(--color-text-muted)]">The gallery reads your offer and approves it, or asks for changes. After that the gallery can put the work up for sale.</p>
            {galleries.data.length === 0 ? <p>No gallery works with us at the moment.</p> : (
                <form onSubmit={submit} className="space-y-5">
                    <div>
                        <label htmlFor={`${id}gallery`} className="mb-1 block text-sm font-medium">Gallery</label>
                        <select id={`${id}gallery`} name="gallery" required defaultValue="" className={FIELD}>
                            <option value="" disabled>Choose</option>
                            {galleries.data.map((gallery) => <option key={gallery.id} value={gallery.id}>{gallery.name}</option>)}
                        </select>
                    </div>
                    <Input id={`${id}commission`} label="Commission of the gallery (%)" name="commission" inputMode="decimal" autoComplete="off" required
                        hint="What you have agreed with the gallery. We only write it down: you pay it to the gallery yourself." />
                    <div className="grid grid-cols-2 gap-4">
                        <Input id={`${id}from`} label="First day" name="from" type="date" hint="Empty: when the gallery approves." />
                        <Input id={`${id}until`} label="Last day" name="until" type="date" min={new Date().toISOString().slice(0, 10)} hint="Empty: until you end it." />
                    </div>
                    <div>
                        <label htmlFor={`${id}notes`} className="mb-1 block text-sm font-medium">Notes for the gallery</label>
                        <textarea id={`${id}notes`} name="notes" rows={4} maxLength={2000} className={FIELD} />
                    </div>
                    {(wrong || give.isError) && <p role="alert" className="text-sm text-red-600">{wrong ?? errorMessage(give.error, 'No answer from the server. Please look at your consignments before you repeat it.')}</p>}
                    <div className="flex gap-2">
                        <Button type="submit" loading={give.isPending}>Send to the gallery</Button>
                        <Button type="button" variant="ghost" disabled={give.isPending} onClick={() => navigate('/dashboard')}>Cancel</Button>
                    </div>
                </form>
            )}
        </div>
    );
}
