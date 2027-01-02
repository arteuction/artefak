import { useState, type FormEvent } from 'react';
import { useParams, Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api, imageUrl, type Artwork } from '@/lib/api';
import { errorMessage, isMissing } from '@/lib/errors';
import { useAuth } from '@/context/AuthContext';
import Action from '@/components/admin/Action';
import { LIVE } from '@/components/admin/live';
import { Button, Input, Spinner, Badge } from '@/components/ui';
import ArtworkImageUpload from '@/components/ArtworkImageUpload';
import { useDocTitle } from '@/lib/useDocTitle';

const SELECT_CLASS =
    'w-full rounded-[var(--radius-sm)] border border-[var(--color-border)] px-3 py-2 text-sm bg-[var(--color-bg)] text-[var(--color-text)] focus:outline-none focus:ring-2 focus:ring-[var(--color-accent)]';

const TEXTAREA_CLASS =
    'w-full rounded-[var(--radius-sm)] border border-[var(--color-border)] px-3 py-2 text-sm bg-[var(--color-bg)] text-[var(--color-text)] focus:outline-none focus:ring-2 focus:ring-[var(--color-accent)]';

const STATUS_VARIANT: Record<string, 'default' | 'live' | 'sold' | 'draft' | 'auction'> = {
    draft:      'draft',
    listed:     'default',
    in_auction: 'auction',
    sold:       'sold',
    archived:   'draft',
};

const STATUS_LABEL: Record<string, string> = {
    draft:      'Draft',
    listed:     'Listed',
    in_auction: 'In Auction',
    sold:       'Sold',
    archived:   'Archived',
};

type EditPayload = Pick<Artwork, 'title' | 'medium' | 'dimensions' | 'year_created' | 'description' | 'is_original' | 'edition_number' | 'edition_total'>;

export default function ArtworkEditPage() {
    useDocTitle('Edit the artwork');
    const { slug } = useParams<{ slug: string }>();
    const queryClient = useQueryClient();
    const [uploadDone, setUploadDone] = useState(false);
    /** Null until the artist changes it. */
    const [isOriginal, setIsOriginal] = useState<boolean | null>(null);
    const { user, loading } = useAuth();

    const { data: artwork, isLoading, error } = useQuery({
        queryKey: ['artwork-edit', slug],
        queryFn: async () => {
            const res = await api.get<Artwork>(`/artworks/${slug}`);
            return res.data;
        },
        enabled: !!slug && !!user,
        ...LIVE,
    });

    const imageChanged = () => {
        void queryClient.invalidateQueries({ queryKey: ['artwork-edit', slug] });
        void queryClient.invalidateQueries({ queryKey: ['my-artworks'] });
    };

    const saveMutation = useMutation({
        networkMode: 'always',
        mutationFn: async (data: Partial<EditPayload>) => {
            const res = await api.patch<Artwork>(`/artworks/${slug}`, data);
            return res.data;
        },
        onSuccess: () => {
            void queryClient.invalidateQueries({ queryKey: ['artwork-edit', slug] });
            void queryClient.invalidateQueries({ queryKey: ['my-artworks'] });
        },
    });

    /** A step of the work itself. The button reads this page again. */
    const change = async (step: 'submit' | 'archive' | 'restore', body?: object) => {
        await api.post(`/artworks/${slug}/${step}`, body);
        void queryClient.invalidateQueries({ queryKey: ['my-artworks'] });
    };

    if (loading) return null;
    if (!user) return <p className="py-16 text-center"><Link to="/login" className="underline">Sign in</Link> to edit your work.</p>;

    if (isLoading) {
        return (
            <div className="flex justify-center py-24">
                <Spinner size="lg" />
            </div>
        );
    }

    if (!artwork) {
        return <p role="alert" className="text-red-600">{isMissing(error) ? 'Artwork not found.' : errorMessage(error, 'The artwork could not be loaded. Please try again.')}</p>;
    }
    const isStaff = user.role === 'admin' || user.role === 'operator';
    if (artwork.artist.id !== user.id && !isStaff) {
        return <p>Only the artist can edit this work. <Link to={`/artworks/${artwork.slug}`} className="underline">See the work</Link></p>;
    }

    const hidden = artwork.status === 'draft' || artwork.status === 'archived';
    const image = imageUrl(artwork.image_derivatives?.thumb);
    const original = isOriginal ?? artwork.is_original;

    const handleSave = (e: FormEvent<HTMLFormElement>) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        saveMutation.mutate({
            title:          String(fd.get('title') ?? ''),
            medium:         String(fd.get('medium') ?? ''),
            dimensions:     String(fd.get('dimensions') ?? ''),
            year_created:   fd.get('year_created') ? parseInt(String(fd.get('year_created'))) : null,
            description:    String(fd.get('description') ?? ''),
            is_original:    original,
            edition_number: !original && fd.get('edition_number') ? parseInt(String(fd.get('edition_number'))) : null,
            edition_total:  !original && fd.get('edition_total') ? parseInt(String(fd.get('edition_total'))) : null,
        });
    };

    return (
        <div className="max-w-2xl">
            <nav className="text-sm text-[var(--color-text-faint)] mb-6 flex items-center gap-1.5">
                <Link to="/dashboard" className="hover:text-[var(--color-text)] transition-colors">
                    Dashboard
                </Link>
                <span>/</span>
                <span className="text-[var(--color-text-muted)] truncate">{artwork.title}</span>
            </nav>

            <div className="flex items-start justify-between mb-6 gap-4">
                <h1 className="text-3xl font-semibold">{artwork.title}</h1>
                <Badge variant={STATUS_VARIANT[artwork.status] ?? 'default'}>
                    {STATUS_LABEL[artwork.status] ?? artwork.status}
                </Badge>
            </div>

            {artwork.status === 'archived' && <p className="mb-6 text-sm">This work is not on the website. Visitors do not see it.</p>}

            <section className="mb-8">
                <h2 className="text-base font-medium mb-3">Artwork image</h2>
                {image && <img src={image} alt={artwork.title} className="mb-3 h-40 w-40 rounded-[var(--radius-sm)] object-cover" />}
                {uploadDone ? (
                    <div className="rounded-[var(--radius-lg)] border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
                        Image uploaded successfully.
                    </div>
                ) : (
                    <ArtworkImageUpload
                        artworkId={artwork.id}
                        onComplete={() => {
                            setUploadDone(true);
                            imageChanged();
                        }}
                        onLateChange={imageChanged}
                    />
                )}
            </section>

            {/* Edit form */}
            <form onSubmit={handleSave} className="space-y-5">
                <Input
                    label="Title"
                    name="title"
                    type="text"
                    required
                    defaultValue={artwork.title}
                />

                <div className="grid grid-cols-2 gap-4">
                    <div>
                        <label className="block text-sm font-medium text-[var(--color-text)] mb-1">Medium</label>
                        <select name="medium" defaultValue={artwork.medium ?? ''} className={SELECT_CLASS}>
                            <option value="">Select…</option>
                            <option value="painting">Painting</option>
                            <option value="sculpture">Sculpture</option>
                            <option value="photography">Photography</option>
                            <option value="digital">Digital</option>
                            <option value="nft">NFT</option>
                            <option value="mixed">Mixed</option>
                            <option value="other">Other</option>
                        </select>
                    </div>
                    <Input
                        label="Year"
                        name="year_created"
                        type="number"
                        min={1901}
                        max={2100}
                        defaultValue={artwork.year_created ?? ''}
                    />
                </div>

                <Input
                    label="Dimensions"
                    name="dimensions"
                    type="text"
                    placeholder="e.g. 80 × 60 cm"
                    defaultValue={artwork.dimensions ?? ''}
                />

                <div>
                    <label className="block text-sm font-medium text-[var(--color-text)] mb-1">Description</label>
                    <textarea
                        name="description"
                        rows={4}
                        defaultValue={artwork.description ?? ''}
                        className={TEXTAREA_CLASS}
                    />
                </div>

                <label className="flex items-center gap-3 cursor-pointer">
                    <input
                        type="checkbox"
                        name="is_original"
                        checked={original}
                        onChange={(e) => setIsOriginal(e.target.checked)}
                        className="h-4 w-4 rounded border-[var(--color-border)] accent-[var(--color-accent)]"
                    />
                    <span className="text-sm text-[var(--color-text)]">Original work (not an edition)</span>
                </label>

                {!original && (
                    <div className="grid grid-cols-2 gap-4">
                        <Input
                            label="Edition number"
                            name="edition_number"
                            type="number"
                            min={1}
                            defaultValue={artwork.edition_number ?? ''}
                        />
                        <Input
                            label="Total in edition"
                            name="edition_total"
                            type="number"
                            min={1}
                            defaultValue={artwork.edition_total ?? ''}
                        />
                    </div>
                )}

                {saveMutation.isError && (
                    <p role="alert" className="text-sm text-red-600">
                        {errorMessage(saveMutation.error, 'Failed to save. Please try again.')}
                    </p>
                )}
                {saveMutation.isSuccess && (
                    <p className="text-sm text-green-700">Saved.</p>
                )}

                <div className="flex gap-3 flex-wrap">
                    <Button type="submit" variant="secondary" loading={saveMutation.isPending}>
                        Save changes
                    </Button>

                </div>
            </form>

            {/* An Action has a form of its own, so it stands outside the one above. */}
            <div className="mt-8 flex flex-wrap items-start gap-3 border-t border-[var(--color-border)] pt-6">
                {artwork.status === 'draft' && (
                    <Action reads="artwork-edit" label="Publish" about={artwork.title} run={() => change('submit')}
                        question={`${artwork.image_derivatives ? '' : 'The work has no picture yet. It is better to add one first. '}Everybody sees the work at once. Save your changes before you publish it.`} />
                )}
                {artwork.status === 'listed' && (
                    <Action reads="artwork-edit" label="Take off the website" about={artwork.title} run={(reason) => change('archive', reason ? { reason } : undefined)} note={isStaff ? 'The reason' : undefined}
                        question="Visitors do not see the work any more. You keep it here, and can put it back later." />
                )}
                {artwork.status === 'archived' && (
                    <Action reads="artwork-edit" label="Put back as a draft" about={artwork.title} run={() => change('restore')}
                        question="You can then change the work and publish it again. Until then visitors do not see it." />
                )}
                {!hidden && <Link to={`/artworks/${artwork.slug}`} className="text-sm underline hover:no-underline">View public page →</Link>}
            </div>
        </div>
    );
}
