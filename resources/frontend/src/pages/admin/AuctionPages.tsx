import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Action from '@/components/admin/Action';
import { LIVE } from '@/components/admin/live';
import Status from '@/components/admin/Status';
import { Button, Spinner } from '@/components/ui';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { price, time } from '@/lib/format';
import { toCents } from '@/lib/money';
import { useDocTitle } from '@/lib/useDocTitle';

type Artwork = { id: number; title: string; slug: string; artist: { id: number; name: string } | null };
type Rules = { id: number; name: string; reserve_enabled: boolean; default_bid_increment_cents: number };
type Item = {
    id: number; lot_number: number; status: string; bid_increment_cents: number | null; bids: number; highest_bid_cents: number | null; artwork: Artwork;
    lot: { id: number; status: string; starting_bid_cents: number | null; reserve_price_cents: number | null };
};
type Auction = {
    id: number; title: string; description: string | null; status: string; currency: string; starts_at: string; ends_at: string;
    ruleset_id: number | null; ruleset: Rules | null; items: Item[];
};
type Available = {
    id: number; status: string; starting_bid_cents: number | null; reserve_price_cents: number | null; artwork: Artwork;
    undecided: { auction: { id: number; title: string }; highest_bid_cents: number } | null;
};

const FIELD = 'w-full rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 text-sm';
const LABEL = 'mb-1 block text-sm font-medium';
const LINK = 'underline underline-offset-2';
const HINT = 'mt-1 text-xs text-[var(--color-text-muted)]';

/** The value of a field for date and time, in the time zone of this computer. */
const localTime = (iso: string) => {
    const date = new Date(iso);
    return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};

/** Creates an auction, or changes one that has not started. */
function AuctionForm({ auction, onSaved }: { auction?: Auction; onSaved: (id: number) => void }) {
    const queryClient = useQueryClient();
    const rules = useQuery({ queryKey: ['admin', 'rulesets'], queryFn: async () => (await api.get<{ data: Rules[] }>('/admin/rulesets')).data.data, ...LIVE });
    const [error, setError] = useState<string | null>(null);
    const [before] = useState(auction); // what the fields were filled with, also when the auction is read again
    const save = useMutation({
        networkMode: 'always',
        mutationFn: async (body: object) => (await (auction ? api.patch<{ data: { id: number } }>(`/admin/auctions/${auction.id}`, body) : api.post<{ data: { id: number } }>('/admin/auctions', body))).data.data,
        onSuccess: async ({ id }) => { await queryClient.invalidateQueries({ queryKey: ['admin'] }); onSaved(id); },
    });
    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const value = (name: string) => String(form.get(name) ?? '').trim();
        const [start, end] = [new Date(value('starts_at')), new Date(value('ends_at'))];
        if (isNaN(start.getTime()) || isNaN(end.getTime())) { setError('Please look at the dates again.'); return; }
        if (end <= start) { setError('The end must be after the start.'); return; }
        setError(null);
        const all = {
            title: value('title'), description: value('description') || null, starts_at: start.toISOString(), ends_at: end.toISOString(),
            ruleset_id: value('ruleset_id') ? Number(value('ruleset_id')) : null,
        };
        if (!before) { save.mutate(all); return; }
        // Only what this person has changed. The rest may be newer than this form.
        const same = {
            title: all.title === before.title, description: all.description === before.description, ruleset_id: all.ruleset_id === before.ruleset_id,
            starts_at: value('starts_at') === localTime(before.starts_at), ends_at: value('ends_at') === localTime(before.ends_at),
        };
        save.mutate(Object.fromEntries(Object.entries(all).filter(([field]) => !same[field as keyof typeof same])));
    };
    // The list may be older than the choice that a colleague has made for this auction.
    const choices = [...(rules.data ?? []), ...(before?.ruleset && !rules.data?.some(({ id }) => id === before.ruleset_id) ? [before.ruleset] : [])];
    if (rules.isLoading) return <Spinner />;
    return (
        <form onSubmit={submit} className="max-w-xl space-y-4">
            <div>
                <label htmlFor="title" className={LABEL}>Title</label>
                <input id="title" name="title" required maxLength={255} defaultValue={auction?.title} className={FIELD} />
            </div>
            <div>
                <label htmlFor="description" className={LABEL}>Description</label>
                <textarea id="description" name="description" rows={4} maxLength={5000} defaultValue={auction?.description ?? ''} className={FIELD} />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
                <div>
                    <label htmlFor="starts_at" className={LABEL}>Start</label>
                    <input id="starts_at" name="starts_at" type="datetime-local" required max="2037-12-31T23:59" defaultValue={auction && localTime(auction.starts_at)} className={FIELD} aria-describedby="times" />
                </div>
                <div>
                    <label htmlFor="ends_at" className={LABEL}>End</label>
                    <input id="ends_at" name="ends_at" type="datetime-local" required max="2037-12-31T23:59" defaultValue={auction && localTime(auction.ends_at)} className={FIELD} aria-describedby="times" />
                </div>
            </div>
            <p id="times" className={HINT}>In the time zone of this computer. The bidding ends by itself, but you start it with a button.</p>
            <div>
                <label htmlFor="ruleset_id" className={LABEL}>Rules</label>
                <select id="ruleset_id" name="ruleset_id" defaultValue={auction?.ruleset_id ?? ''} className={FIELD}>
                    <option value="">None: reserve prices do not count</option>
                    {choices.map((row) => <option key={row.id} value={row.id}>{row.name}{!row.reserve_enabled && ' (reserve prices do not count)'}</option>)}
                </select>
                {rules.isError && <p role="alert" className="mt-1 text-xs text-red-600">The rules could not be loaded.</p>}
            </div>
            {(error || save.isError) && <p role="alert" className="text-sm text-red-600">{error ?? errorMessage(save.error, 'No answer from the server. Please look at the list before you repeat it.')}</p>}
            <Button type="submit" loading={save.isPending} disabled={rules.isError}>{auction ? 'Save' : 'Create'}</Button>
        </form>
    );
}

export function NewAuctionPage() {
    useDocTitle('New auction');
    const navigate = useNavigate();
    return (
        <div>
            <Link to="/admin/auctions" className="text-sm text-[var(--color-text-muted)]">← Auctions</Link>
            <h1 className="mb-6 mt-2 text-3xl font-semibold">New auction</h1>
            <AuctionForm onSaved={(id) => navigate(`/admin/auctions/${id}`, { replace: true })} />
        </div>
    );
}

function AddLot({ auction }: { auction: Auction }) {
    const [q, setQ] = useState('');
    const [step, setStep] = useState('');
    const { data, isError, error } = useQuery({
        queryKey: ['admin', 'available-lots', auction.id, q],
        queryFn: async () => (await api.get<{ data: Available[]; meta: { total: number } }>(`/admin/auctions/${auction.id}/available-lots`, { params: q ? { q } : {} })).data,
        placeholderData: keepPreviousData, ...LIVE,
    });
    const cents = step.trim() === '' ? null : toCents(step);
    const wrongStep = step.trim() !== '' && (cents === null || cents < 100);
    return (
        <section aria-labelledby="add-lot" className="mt-10">
            <h2 id="add-lot" className="mb-1 text-lg font-semibold">Add a lot</h2>
            <p className="mb-3 text-sm text-[var(--color-text-muted)]">Lots for an auction in {auction.currency} that are ready for sale and in no other auction.</p>
            <div className="mb-4 flex flex-wrap items-end gap-3">
                <form role="search" className="flex items-end gap-2" onSubmit={(event) => { event.preventDefault(); setQ(String(new FormData(event.currentTarget).get('q') ?? '').trim()); }}>
                    <label className="text-xs text-[var(--color-text-muted)]"><span className="mb-1 block">Title or artist</span><input type="search" name="q" className={FIELD} /></label>
                    <Button size="sm" variant="secondary" type="submit">Find</Button>
                </form>
                <label className="text-xs text-[var(--color-text-muted)]">
                    <span className="mb-1 block">Smallest step between bids, for the next lot ({auction.currency})</span>
                    <input inputMode="decimal" value={step} onChange={(event) => setStep(event.target.value)} placeholder="From the rules" aria-invalid={wrongStep} className={FIELD} />
                </label>
            </div>
            {wrongStep && <p role="alert" className="mb-3 text-sm text-red-600">The step must be an amount of at least 1.00.</p>}
            {isError && <p role="alert" className="text-sm text-red-600">{errorMessage(error, 'The lots could not be loaded. Please try again.')}</p>}
            {!data && !isError && <Spinner />}
            {data && (
                <ul className="divide-y divide-[var(--color-border)] rounded-[var(--radius-lg)] border border-[var(--color-border)]">
                    {data.data.map((lot) => (
                        <li key={lot.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-sm">
                            <div>
                                <p className="font-medium">{lot.artwork.title}</p>
                                <p className="text-[var(--color-text-muted)]">{lot.artwork.artist?.name}</p>
                                <p className="text-xs text-[var(--color-text-muted)]"><Prices lot={lot} currency={auction.currency} /></p>
                            </div>
                            <Action label="Add" about={lot.artwork.title} disabled={wrongStep}
                                question={lot.undecided ? `The seller has not decided about the bid of ${price(lot.undecided.highest_bid_cents, auction.currency)} in "${lot.undecided.auction.title}". Adding the lot here declines that bid.` : undefined}
                                run={async () => {
                                    await api.post(`/admin/auctions/${auction.id}/items`, { art_lot_id: lot.id, ...(cents !== null && { bid_increment_cents: cents }), ...(lot.undecided && { decline_bid: true }) });
                                    setStep(''); // it was meant for this lot
                                }} />
                        </li>
                    ))}
                    {data.data.length === 0 && <li className="px-4 py-6 text-center text-sm text-[var(--color-text-muted)]">{q ? 'No such lot.' : 'No lot is free at the moment.'}</li>}
                </ul>
            )}
            {data && data.meta.total > data.data.length && <p className={HINT}>Only the newest {data.data.length} of {data.meta.total} are shown. Search for the others.</p>}
        </section>
    );
}

function Prices({ lot, currency }: { lot: { starting_bid_cents: number | null; reserve_price_cents: number | null }; currency: string }) {
    return <>First bid from {lot.starting_bid_cents ? price(lot.starting_bid_cents, currency) : price(1, currency)}{lot.reserve_price_cents ? `, reserve ${price(lot.reserve_price_cents, currency)}` : ', no reserve'}</>;
}

const many = (count: number, one: string, more: string) => `${count} ${count === 1 ? one : more}`;

/** The server decides as it closes. This is what it would decide now. */
function whatClosingDoes(auction: Auction): string {
    const open = auction.items.filter((item) => item.status === 'open');
    if (open.length === 0) return 'Every lot is closed already. The auction moves to the closed ones.';
    const none = open.filter((item) => item.highest_bid_cents === null).length;
    const low = open.filter((item) => item.highest_bid_cents !== null && auction.ruleset?.reserve_enabled && (item.lot.reserve_price_cents ?? 0) > item.highest_bid_cents).length;
    const won = open.length - none - low;
    return [
        `${many(open.length, 'lot is', 'lots are')} still open${new Date(auction.ends_at) > new Date() ? `, and the end was announced for ${time(auction.ends_at)}` : ''}.`,
        won > 0 && `${many(won, 'lot goes', 'lots go')} to the highest bidder now.`,
        low > 0 && `${many(low, 'lot has', 'lots have')} a bid below the reserve price: the seller decides.`,
        none > 0 && `${many(none, 'lot has', 'lots have')} no bid and will not be sold.`,
        'This cannot be taken back.',
    ].filter(Boolean).join(' ');
}

/** The next step of an auction, and what it means. */
function Steps({ auction }: { auction: Auction }) {
    const step = (name: string, body?: object) => () => api.post(`/admin/auctions/${auction.id}/${name}`, body);
    if (auction.status === 'draft') return auction.items.length === 0
        ? <p className="text-sm text-[var(--color-text-muted)]">Add at least one lot. Then you can publish the auction.</p>
        : <Action label="Publish" about={auction.title} question={`Everybody will see it as announced for ${time(auction.starts_at)}. Nobody can bid yet.`} run={step('publish')} />;
    if (auction.status === 'published') return (
        <div className="flex flex-wrap items-start gap-2">
            <Action label="Start the bidding" about={auction.title} run={step('open')}
                question={`${new Date(auction.starts_at) > new Date() ? `It was announced for ${time(auction.starts_at)}, which is still to come. ` : ''}Bidders reserve real money from now on. The bidding ends on ${time(auction.ends_at)}, and the lots cannot change any more.`} />
            <Action label="Take back" about={auction.title} question="Visitors will no longer see it. You can publish it again." run={() => api.patch(`/admin/auctions/${auction.id}`, { status: 'draft' })} />
        </div>
    );
    if (auction.status === 'live') return (
        <Action label="Close the auction" about={auction.title} run={step('close')}
            question={whatClosingDoes(auction)} />
    );
    return null;
}

export function AuctionPage() {
    const { id } = useParams<{ id: string }>();
    const [editing, setEditing] = useState(false);
    const { data: auction, isError, error } = useQuery({
        queryKey: ['admin', 'auction', id],
        queryFn: async () => (await api.get<{ data: Auction }>(`/admin/auctions/${id}`)).data.data,
        ...LIVE, refetchInterval: 60_000,
    });
    useDocTitle(auction?.title ?? 'Auction');
    if (!auction) return isError ? <p role="alert" className="text-sm text-red-600">{errorMessage(error, 'The auction could not be loaded. Please try again.')}</p> : <Spinner />;
    const waiting = auction.status === 'draft' || auction.status === 'published';
    const ignored = auction.items.filter((item) => item.lot.reserve_price_cents && !auction.ruleset?.reserve_enabled);
    return (
        <div>
            <Link to="/admin/auctions" className="text-sm text-[var(--color-text-muted)]">← Auctions</Link>
            <div className="mb-2 mt-2 flex flex-wrap items-center gap-3"><h1 className="text-3xl font-semibold">{auction.title}</h1><Status value={auction.status} /></div>
            <p className="mb-6 text-sm text-[var(--color-text-muted)]">
                {time(auction.starts_at)} to {time(auction.ends_at)}. Rules: {auction.ruleset?.name ?? 'none'}.
                {auction.status !== 'draft' && <> <Link to={`/auctions/${auction.id}/live`} className={LINK}>As visitors see it</Link></>}
            </p>
            {ignored.length > 0 && waiting && (
                <p role="alert" className="mb-6 max-w-2xl rounded-[var(--radius-sm)] bg-amber-50 px-4 py-3 text-sm text-amber-800">
                    {ignored.length === 1 ? `Lot ${ignored[0].lot_number} has a reserve price` : `Lots ${ignored.map((item) => item.lot_number).join(', ')} have reserve prices`}, but the rules of this auction ignore them. Choose rules under which reserve prices count, or remove {ignored.length === 1 ? 'the lot' : 'the lots'}. Until then the auction cannot be {auction.status === 'draft' ? 'published' : 'started'}.
                </p>
            )}
            {isError && <p role="alert" className="mb-4 text-sm text-red-600">The auction could not be read again, so this may be out of date.</p>}
            <Steps auction={auction} />

            {waiting && (
                <section aria-label="Details" className="mt-8">
                    {editing
                        ? <><AuctionForm auction={auction} onSaved={() => setEditing(false)} /><Button size="sm" variant="ghost" className="mt-2" onClick={() => setEditing(false)}>Cancel</Button></>
                        : <Button size="sm" variant="secondary" onClick={() => setEditing(true)}>Change title, times or rules</Button>}
                </section>
            )}

            <section aria-labelledby="lots" className="mt-10">
                <h2 id="lots" className="mb-3 text-lg font-semibold">Lots</h2>
                {auction.items.length === 0 && <p className="text-sm text-[var(--color-text-muted)]">None yet.</p>}
                {auction.items.length > 0 && (
                    <ol className="divide-y divide-[var(--color-border)] rounded-[var(--radius-lg)] border border-[var(--color-border)]">
                        {auction.items.map((item) => (
                            <li key={item.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-sm">
                                <div>
                                    <p className="font-medium">{item.lot_number}. <Link to={`/artworks/${item.artwork.slug}`} className={LINK}>{item.artwork.title}</Link></p>
                                    <p className="text-[var(--color-text-muted)]">{item.artwork.artist?.name}</p>
                                    <p className="text-xs text-[var(--color-text-muted)]">
                                        <Prices lot={item.lot} currency={auction.currency} />
                                        {item.bid_increment_cents !== null && `, step ${price(item.bid_increment_cents, auction.currency)}`}
                                    </p>
                                    {item.highest_bid_cents !== null && <p>{price(item.highest_bid_cents, auction.currency)} ({item.bids} {item.bids === 1 ? 'bid' : 'bids'})</p>}
                                </div>
                                <div className="flex items-start gap-2">
                                    <Status value={item.status} />
                                    {waiting && item.status === 'pending' && <Action label="Remove" about={item.artwork.title} run={() => api.delete(`/admin/auctions/${auction.id}/items/${item.id}`)} />}
                                </div>
                            </li>
                        ))}
                    </ol>
                )}
            </section>
            {waiting && <AddLot auction={auction} />}
        </div>
    );
}
