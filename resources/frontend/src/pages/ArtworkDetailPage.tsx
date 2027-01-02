import { useState, useMemo } from 'react';
import { useNavigate, useParams, Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { toCents } from '@/lib/money';
import { LIVE } from '@/components/admin/live';
import { api, imageUrl } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { price, time } from '@/lib/format';
import { useAuth } from '@/context/AuthContext';
import type { Artwork, LotOfArtwork, PaginatedResponse, SellNowOffer, WatchedThing } from '@/lib/api';
import { Badge, Button, Input, Spinner } from '@/components/ui';
import { useJsonLd } from '@/lib/useJsonLd';
import { useDocTitle } from '@/lib/useDocTitle';

/** Of a work that is neither for sale nor in an auction. */
const STATUS = { sold: ['sold', 'Sold'], draft: ['draft', 'Draft'], archived: ['draft', 'Archived'] } as const;

const ENDED: SellNowOffer['status'][] = ['rejected', 'expired', 'closed'];

/** The auction of a lot, while it still can be sold there. */
const auctionOf = (lot: LotOfArtwork) => (lot.auction && ['pending', 'open'].includes(lot.auction.item_status) ? lot.auction : null);
/** The fixed price, unless its time is over. */
const fixedPrice = (lot: LotOfArtwork) => (lot.buy_now_price_cents !== null && (!lot.buy_now_expires_at || new Date(lot.buy_now_expires_at) >= new Date()) ? lot.buy_now_price_cents : null);

/** Buys at the fixed price, after a question. */
function BuyNow({ lot, cents, title }: { lot: LotOfArtwork; cents: number; title: string }) {
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const [asking, setAsking] = useState<boolean | null>(null); // false after Cancel: then the button gets the focus back
    const amount = price(cents, lot.currency);
    const buy = useMutation({
        networkMode: 'always',
        mutationFn: () => api.post(`/art-lots/${lot.id}/purchase-now`),
        onSuccess: () => {
            for (const key of ['artwork', 'artwork-lots', 'my-offers']) void queryClient.invalidateQueries({ queryKey: [key] });
            navigate('/offers');
        },
    });
    if (!asking) return <Button size="lg" autoFocus={asking === false} aria-label={`Buy for ${amount}: ${title}`} onClick={() => setAsking(true)}>Buy for {amount}</Button>;
    return (
        <div role="group" aria-label={`Buy ${title}`} className="w-full space-y-3 rounded-[var(--radius-md)] border border-[var(--color-border)] p-4 text-sm">
            <p>Do you want to buy this work for {amount}? The work is then reserved for you, and you pay on the next page.</p>
            {buy.isError && <p role="alert" className="text-red-600">{errorMessage(buy.error, 'No answer from the server. Look at “My offers” before you try again.')}</p>}
            <div className="flex gap-3">
                <Button autoFocus loading={buy.isPending} onClick={() => buy.mutate()}>Yes, buy it</Button>
                <Button variant="ghost" disabled={buy.isPending} onClick={() => { buy.reset(); setAsking(false); }}>Cancel</Button>
            </div>
        </div>
    );
}

/** Puts the work on the list of works that the user keeps, and takes it off. */
function Keep({ artwork }: { artwork: Artwork }) {
    const queryClient = useQueryClient();
    const { data: kept } = useQuery({
        queryKey: ['watchlist', 'artwork', artwork.id], ...LIVE,
        queryFn: async () => (await api.get<PaginatedResponse<WatchedThing>>('/watchlist', { params: { subject_type: 'artwork', subject_id: artwork.id } })).data.data.length > 0,
    });
    const change = useMutation({
        networkMode: 'always',
        mutationFn: () => (kept ? api.delete(`/watchlist/artwork/${artwork.id}`) : api.post('/watchlist', { subject_type: 'artwork', subject_id: artwork.id })),
        onSettled: () => queryClient.invalidateQueries({ queryKey: ['watchlist'] }),
    });
    if (kept === undefined) return null;
    return (
        <div className="mt-6">
            <Button size="sm" variant="secondary" aria-label={`${kept ? 'Kept' : 'Keep'}: ${artwork.title}`} loading={change.isPending} onClick={() => change.mutate()}>{kept ? 'Kept' : 'Keep'}</Button>
            {kept && <Link to="/watchlist" className="ml-3 text-xs underline underline-offset-2">See the works that you keep</Link>}
            {change.isError && <p role="alert" className="mt-1 text-xs text-red-600">{errorMessage(change.error, 'No answer from the server. Please try again.')}</p>}
        </div>
    );
}

export default function ArtworkDetailPage() {
    const { slug } = useParams<{ slug: string }>();
    const { user } = useAuth();
    const [showOfferModal, setShowOfferModal] = useState(false);
    const [offerPrice, setOfferPrice] = useState('');
    const [offerNote, setOfferNote] = useState('');

    const { data: artwork, isLoading, isError } = useQuery({
        queryKey: ['artwork', slug],
        queryFn: async () => {
            const res = await api.get<Artwork>(`/artworks/${slug}`);
            return res.data;
        },
        enabled: !!slug,
    });

    const onMarket = artwork?.status === 'listed' || artwork?.status === 'in_auction';
    const { data: lots, isError: lotsFailed } = useQuery({
        queryKey: ['artwork-lots', slug],
        queryFn: async () => {
            const res = await api.get<{ data: LotOfArtwork[] }>(`/artworks/${slug}/lots`);
            return res.data.data;
        },
        enabled: !!slug && onMarket,
    });

    const openLots = lots?.filter((lot) => lot.status === 'active') ?? [];
    const activeLot = openLots.find((lot) => !lot.own);
    const ownLot = openLots.some((lot) => lot.own) || !!lots?.some((lot) => lot.own && auctionOf(lot));
    const auction = lots?.map(auctionOf).find((found) => found !== null);
    const buyPrice = activeLot ? fixedPrice(activeLot) : null;

    const queryClient = useQueryClient();

    const { data: existingOffers } = useQuery({
        queryKey: ['lot-offers', activeLot?.id],
        queryFn: async () => {
            const res = await api.get<{ data: (SellNowOffer & { buyer_id: number })[] }>(
                `/art-lots/${activeLot!.id}/sell-now-offers`,
            );
            return res.data.data;
        },
        enabled: !!activeLot && !!user,
    });

    // The staff also get the offers of other people.
    const activeOffer = existingOffers?.find((o) => o.buyer_id === user?.id && !ENDED.includes(o.status));

    const offerMutation = useMutation({
        mutationFn: async () => {
            const res = await api.post(`/art-lots/${activeLot!.id}/sell-now-offers`, {
                offered_price_cents: toCents(offerPrice),
                notes: offerNote || undefined,
            });
            return res.data;
        },
        onSuccess: () => {
            setShowOfferModal(false);
            setOfferPrice('');
            setOfferNote('');
            void queryClient.invalidateQueries({ queryKey: ['artwork-lots', slug] });
            void queryClient.invalidateQueries({ queryKey: ['lot-offers', activeLot?.id] });
            void queryClient.invalidateQueries({ queryKey: ['my-offers'] });
        },
    });

    const jsonLd = useMemo(() => {
        if (!artwork) return null;
        return {
            '@context': 'https://schema.org',
            '@type': 'VisualArtwork',
            name: artwork.title,
            creator: { '@type': 'Person', name: artwork.artist.name },
            ...(artwork.medium ? { artMedium: artwork.medium } : {}),
            ...(artwork.year_created ? { dateCreated: String(artwork.year_created) } : {}),
            ...(artwork.description ? { description: artwork.description } : {}),
        };
    }, [artwork]);
    useJsonLd(jsonLd);
    useDocTitle(artwork?.title ?? null, artwork && { path: `/artworks/${artwork.slug}`, description: artwork.description });

    if (isLoading) {
        return (
            <div className="flex justify-center py-24">
                <Spinner size="lg" />
            </div>
        );
    }

    if (isError || !artwork) {
        return <p className="text-red-600">Artwork not found.</p>;
    }

    const [badge, status] = !onMarket ? STATUS[artwork.status as keyof typeof STATUS] ?? ['default', artwork.status]
        : !lots ? [] : auction ? ['auction', 'In Auction'] as const : openLots.length > 0 ? ['default', 'For Sale'] as const : ['draft', 'Not for sale'] as const;

    const image = imageUrl(artwork.image_derivatives?.large ?? artwork.image_derivatives?.medium);

    const metaRows = [
        artwork.medium && { label: 'Medium', value: artwork.medium },
        artwork.dimensions && { label: 'Dimensions', value: artwork.dimensions },
        artwork.year_created && { label: 'Year', value: String(artwork.year_created) },
        {
            label: 'Edition',
            value: artwork.is_original
                ? 'Original'
                : artwork.edition_number != null
                ? `${artwork.edition_number} / ${artwork.edition_total}`
                : null,
        },
    ].filter((r): r is { label: string; value: string } => !!r && r.value != null);

    return (
        <div className="max-w-4xl">
            <nav className="text-sm text-[var(--color-text-faint)] mb-6 flex items-center gap-1.5">
                <Link to="/artworks" className="hover:text-[var(--color-text)] transition-colors">
                    Artworks
                </Link>
                <span>/</span>
                <span className="text-[var(--color-text-muted)] truncate">{artwork.title}</span>
            </nav>

            <div className="grid md:grid-cols-2 gap-10">
                {/* Image panel */}
                <div className="aspect-artwork bg-[var(--color-bg-subtle)] rounded-[var(--radius-lg)] flex items-center justify-center overflow-hidden">
                    {image ? (
                        <img src={image} alt={artwork.title} className="h-full w-full object-contain" />
                    ) : (
                        <svg className="h-20 w-20 text-[var(--color-border-strong)]" viewBox="0 0 24 24" fill="currentColor">
                            <path d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
                        </svg>
                    )}
                </div>

                {/* Info panel */}
                <div>
                    {artwork.artist.profile_slug ? (
                        <Link
                            to={`/artists/${artwork.artist.profile_slug}`}
                            className="text-sm text-[var(--color-text-muted)] hover:text-[var(--color-text)] transition-colors"
                        >
                            {artwork.artist.name}
                        </Link>
                    ) : (
                        <span className="text-sm text-[var(--color-text-muted)]">{artwork.artist.name}</span>
                    )}
                    <h1 className="text-3xl font-semibold mt-1 mb-3">{artwork.title}</h1>

                    {status && <div className="mb-4"><Badge variant={badge}>{status}</Badge></div>}

                    {metaRows.length > 0 && (
                        <dl className="text-sm space-y-1 mb-5">
                            {metaRows.map(({ label, value }) => (
                                <div key={label} className="flex gap-2">
                                    <dt className="text-[var(--color-text-muted)] w-24 shrink-0">{label}</dt>
                                    <dd className="text-[var(--color-text)]">{value}</dd>
                                </div>
                            ))}
                        </dl>
                    )}

                    {artwork.description && (
                        <p className="text-sm text-[var(--color-text-muted)] leading-relaxed mb-6">
                            {artwork.description}
                        </p>
                    )}

                    {lotsFailed && <p role="alert" className="text-sm text-red-600">We could not find out whether this work is for sale. Please try again.</p>}

                    {auction && (
                        <p className="mb-4 text-sm">
                            This work is in the auction <Link to={`/auctions/${auction.id}`} className="underline underline-offset-2">{auction.title}</Link>.{' '}
                            {auction.status === 'live' ? `The bidding ends on ${time(auction.ends_at)}.` : `The bidding begins on ${time(auction.starts_at)}.`}
                        </p>
                    )}

                    {buyPrice !== null && activeLot && (
                        <p className="mb-4">
                            <span className="text-2xl font-semibold">{price(buyPrice, activeLot.currency)}</span>
                            {activeLot.buy_now_expires_at && <span className="ml-2 text-sm text-[var(--color-text-muted)]">until {time(activeLot.buy_now_expires_at)}</span>}
                        </p>
                    )}

                    {activeLot && user && (
                        <div className="flex flex-wrap items-center gap-3">
                            {buyPrice !== null && <BuyNow key={activeLot.id} lot={activeLot} cents={buyPrice} title={artwork.title} />}
                            {activeOffer ? (
                                <p className="w-full rounded-[var(--radius-md)] border border-[var(--color-border)] px-4 py-3 text-sm text-[var(--color-text-muted)]">
                                    You have an active offer on this artwork.{' '}
                                    <span className="font-medium text-[var(--color-text)] capitalize">{activeOffer.status}</span>{' '}
                                    <Link to="/offers" className="underline underline-offset-2">See your offers</Link>
                                </p>
                            ) : (
                                <Button variant={buyPrice !== null ? 'secondary' : 'primary'} onClick={() => setShowOfferModal(true)} size="lg">
                                    Make an offer
                                </Button>
                            )}
                        </div>
                    )}

                    {activeLot && !user && (
                        <p className="text-sm text-[var(--color-text-muted)]">
                            <Link to="/login" className="underline hover:no-underline">Sign in</Link>{' '}
                            {buyPrice !== null ? 'to buy this work or to make an offer.' : 'to make an offer.'}
                        </p>
                    )}

                    {!activeLot && ownLot && <p className="text-sm text-[var(--color-text-muted)]">You sell this work. <Link to="/dashboard/sales" className="underline hover:no-underline">See your sales</Link></p>}
                    {lots && openLots.length === 0 && !auction && <p className="text-sm text-[var(--color-text-muted)]">This work is not for sale now.</p>}

                    {artwork.status === 'sold' && (
                        <p className="text-sm text-[var(--color-sold-text)]">This artwork has been sold.</p>
                    )}

                    {user && !['draft', 'archived'].includes(artwork.status) && <Keep key={artwork.id} artwork={artwork} />}
                </div>
            </div>

            {/* Offer modal */}
            {showOfferModal && (
                <div
                    className="fixed inset-0 bg-black/60 flex items-center justify-center z-50"
                    onClick={(e) => { if (e.target === e.currentTarget) setShowOfferModal(false); }}
                    role="presentation"
                >
                    <div
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="offer-modal-title"
                        className="bg-[var(--color-bg)] rounded-[var(--radius-lg)] p-8 max-w-sm w-full mx-4 shadow-xl"
                    >
                        <h2 id="offer-modal-title" className="text-xl font-semibold mb-1">Make an offer</h2>
                        <p className="text-sm text-[var(--color-text-muted)] mb-5">
                            {artwork.title}
                        </p>

                        <div className="space-y-4">
                            <Input
                                label="Offer price (EUR)"
                                type="number"
                                min="0"
                                step="0.01"
                                required
                                value={offerPrice}
                                onChange={(e) => setOfferPrice(e.target.value)}
                            />
                            <div>
                                <label className="block text-sm font-medium text-[var(--color-text)] mb-1">
                                    Note <span className="text-[var(--color-text-faint)] font-normal">(optional)</span>
                                </label>
                                <textarea
                                    rows={2}
                                    aria-label="Note for the offer"
                                    value={offerNote}
                                    onChange={(e) => setOfferNote(e.target.value)}
                                    className="w-full rounded-[var(--radius-sm)] border border-[var(--color-border)] px-3 py-2 text-sm bg-[var(--color-bg)] text-[var(--color-text)] focus:outline-none focus:ring-2 focus:ring-[var(--color-accent)]"
                                />
                            </div>

                            {offerMutation.isError && (
                                <p className="text-xs text-red-600">
                                    {errorMessage(offerMutation.error, 'Failed to submit offer. Please try again.')}
                                </p>
                            )}
                            {offerMutation.isSuccess && (
                                <p className="text-xs text-green-700">Offer submitted successfully!</p>
                            )}

                            <div className="flex gap-3">
                                <Button
                                    variant="secondary"
                                    className="flex-1"
                                    onClick={() => setShowOfferModal(false)}
                                >
                                    Cancel
                                </Button>
                                <Button
                                    className="flex-1"
                                    disabled={!offerPrice}
                                    loading={offerMutation.isPending}
                                    onClick={() => offerMutation.mutate()}
                                >
                                    Submit offer
                                </Button>
                            </div>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
