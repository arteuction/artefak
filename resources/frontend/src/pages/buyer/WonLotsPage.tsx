import { useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import CardForm from '@/components/CardForm';
import { Badge, Button, EmptyState, Input, Spinner } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { api, imageUrl } from '@/lib/api';
import type { PaginatedResponse, WonLot } from '@/lib/api';
import { CardProblem, payWithCard, type CardFormHandle } from '@/lib/card-payment';
import { COUNTRIES, countryName } from '@/lib/countries';
import { errorMessage } from '@/lib/errors';
import { useDocTitle } from '@/lib/useDocTitle';

const LINK = 'inline-flex items-center rounded-[var(--radius-sm)] bg-[var(--color-accent)] text-[var(--color-accent-fg)] px-4 py-2 text-sm font-medium hover:bg-[var(--color-accent-hover)] transition-colors';

const LABEL: Record<WonLot['fulfillment_status'], string> = {
    none: 'Won', awaiting_payment: 'Payment open', paid: 'Paid', preparing: 'Preparing', shipped: 'On its way',
    delivered: 'Delivered', payment_failed: 'Payment failed', returned: 'Returned',
};

const price = (cents: number, currency: string) => new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(cents / 100);
const day = (date: string) => new Date(date).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
/** The bank has given the reserved money back, so the winner must reserve it again. */
const mustRenew = (lot: WonLot) => !lot.refunded && lot.fulfillment_status === 'awaiting_payment' && lot.payment_status === 'authorization_expired';

function AddressForm({ lot, onDone }: { lot: WonLot; onDone: () => void }) {
    const old = lot.delivery;
    const save = useMutation({
        mutationFn: (address: object) => api.post(`/auction-items/${lot.id}/shipping-address`, address),
        onSuccess: onDone,
    });
    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (!save.isPending) save.mutate(Object.fromEntries(new FormData(event.currentTarget)));
    };
    const field = (name: string) => ({ name, id: `${name}-${lot.id}` });

    return (
        <form onSubmit={submit} className="mt-3 grid gap-3 sm:grid-cols-2" aria-label={`Delivery address for ${lot.artwork.title}`}>
            <div className="sm:col-span-2"><Input {...field('name')} label="Name" required maxLength={200} autoComplete="name" defaultValue={old?.shipping_name} /></div>
            <div className="sm:col-span-2"><Input {...field('line1')} label="Street and number" required maxLength={255} autoComplete="address-line1" defaultValue={old?.shipping_line1} /></div>
            <div className="sm:col-span-2"><Input {...field('line2')} label="Apartment, floor (optional)" maxLength={255} autoComplete="address-line2" defaultValue={old?.shipping_line2 ?? ''} /></div>
            <Input {...field('postal_code')} label="Postal code" required maxLength={20} autoComplete="postal-code" defaultValue={old?.shipping_postal_code} />
            <Input {...field('city')} label="City" required maxLength={100} autoComplete="address-level2" defaultValue={old?.shipping_city} />
            <div className="sm:col-span-2">
                <label htmlFor={`country-${lot.id}`} className="mb-1 block text-sm font-medium">Country<span className="ml-1 text-red-500">*</span></label>
                <select {...field('country')} required autoComplete="country" defaultValue={old?.shipping_country ?? ''}
                    className="w-full rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 text-sm">
                    <option value="" disabled>Choose a country</option>
                    {COUNTRIES.map(({ code, name }) => <option key={code} value={code}>{name}</option>)}
                </select>
            </div>
            <div className="sm:col-span-2">
                <Button type="submit" size="sm" loading={save.isPending}>Save address</Button>
                {save.isError && <p role="alert" className="mt-1 text-xs text-red-600">{errorMessage(save.error, 'The address was not saved. Please try again.')}</p>}
            </div>
        </form>
    );
}

function Delivery({ lot, onDone }: { lot: WonLot; onDone: () => void }) {
    const [editing, setEditing] = useState(false);
    const address = lot.delivery;
    if (!address || editing) return <AddressForm lot={lot} onDone={() => { setEditing(false); onDone(); }} />;
    return (
        <div className="mt-3 text-sm">
            <address className="not-italic text-[var(--color-text-muted)]">
                {[address.shipping_name, address.shipping_line1, address.shipping_line2, `${address.shipping_postal_code} ${address.shipping_city}`, countryName(address.shipping_country)]
                    .filter(Boolean).map((line, i) => <span key={i} className="block">{line}</span>)}
            </address>
            {!address.shipped_at && <button type="button" className="mt-1 text-xs underline" onClick={() => setEditing(true)}>Change the address</button>}
        </div>
    );
}

function message(lot: WonLot): string {
    if (lot.refunded) return 'Your payment was refunded.';
    switch (lot.fulfillment_status) {
        case 'awaiting_payment':
            if (mustRenew(lot)) return 'Your bank no longer reserves the amount. Please confirm the payment again.';
            if (lot.payment_status === 'authorized') return 'The amount is reserved on your card. You do not have to do anything now.';
            return 'The payment did not work. Please contact us.';
        case 'payment_failed': return 'The payment did not work. Please contact us.';
        case 'paid': return lot.delivery ? 'We are preparing the shipment to this address.' : 'Thank you for the payment. Where should we send the work?';
        case 'preparing': return 'We are preparing the shipment to this address.';
        case 'shipped': return `Sent with ${lot.delivery?.carrier}. Tracking number: ${lot.delivery?.tracking_number}`;
        case 'delivered': return lot.delivery?.delivered_at ? `Delivered on ${day(lot.delivery.delivered_at)}.` : 'Delivered.';
        case 'returned': return 'This work was returned.';
        default: return '';
    }
}

export default function WonLotsPage() {
    useDocTitle('Won lots');
    const { user, loading } = useAuth();
    const [page, setPage] = useState(1);
    const queryClient = useQueryClient();
    const card = useRef<CardFormHandle>(null);

    const { data, isLoading, isError } = useQuery({
        queryKey: ['won-lots', page],
        queryFn: async () => (await api.get<PaginatedResponse<WonLot>>('/my/won-items', { params: { page } })).data,
        enabled: !!user,
    });
    const refresh = () => void queryClient.invalidateQueries({ queryKey: ['won-lots'] });
    const renew = useMutation({
        mutationFn: (lot: WonLot) => payWithCard(card.current, (payment) => api.post(`/auction-items/${lot.id}/re-authorize`, payment)),
        onSettled: refresh, // also after a failure, because only the answer may have been lost
    });

    if (loading) return null;
    if (!user) {
        return (
            <div className="py-16 text-center">
                <p className="mb-4 text-[var(--color-text-muted)]">Sign in to see the lots you have won.</p>
                <Link to="/login" className={LINK}>Sign in</Link>
            </div>
        );
    }

    const lots = data?.data ?? [];
    return (
        <div className="max-w-3xl">
            <h1 className="mb-6 text-3xl font-semibold">Won lots</h1>
            {isLoading && <div className="flex justify-center py-16"><Spinner size="lg" /></div>}
            {isError && <p role="alert" className="text-sm text-red-600">Your lots could not be loaded. Please try again later.</p>}
            {data && lots.length === 0 && (
                <EmptyState title="No won lots yet" description="Lots that you win in an auction appear here."
                    action={<Link to="/auctions" className={LINK}>See the auctions</Link>} />
            )}

            {lots.some(mustRenew) && (
                <CardForm ref={card} title="Your card">
                    Your bank reserves the amount again. It is taken when the sale is completed.
                </CardForm>
            )}

            <ul className="space-y-4">
                {lots.map((lot) => {
                    const picture = imageUrl(lot.artwork.image_derivatives?.thumb);
                    const mine = renew.variables?.id === lot.id;
                    return (
                        <li key={lot.id} className="flex gap-4 rounded-[var(--radius-lg)] border border-[var(--color-border)] px-5 py-4">
                            {picture && <img src={picture} alt="" className="h-20 w-20 shrink-0 rounded-[var(--radius-sm)] object-cover" />}
                            <div className="min-w-0 flex-1">
                                <div className="flex items-start justify-between gap-3">
                                    <div className="min-w-0">
                                        <Link to={`/artworks/${lot.artwork.slug}`} className="block truncate font-medium hover:underline">{lot.artwork.title}</Link>
                                        <p className="text-xs text-[var(--color-text-muted)]">{lot.auction.title}, lot {lot.lot_number}</p>
                                    </div>
                                    <Badge variant={lot.fulfillment_status === 'delivered' ? 'sold' : 'default'}>{lot.refunded ? 'Refunded' : LABEL[lot.fulfillment_status]}</Badge>
                                </div>
                                {lot.amount_cents !== null && <p className="mt-1 font-semibold">{price(lot.amount_cents, lot.currency)}</p>}
                                <p className="mt-1 text-sm">{message(lot)}</p>

                                {mustRenew(lot) && (
                                    <div className="mt-2">
                                        <Button size="sm" loading={renew.isPending && mine} disabled={renew.isPending} onClick={() => renew.mutate(lot)}>Confirm the payment</Button>
                                        {renew.isError && mine && (
                                            <p role="alert" className="mt-1 text-xs text-red-600">
                                                {renew.error instanceof CardProblem ? renew.error.message : errorMessage(renew.error, 'No answer from the server. Please try again.')}
                                            </p>
                                        )}
                                    </div>
                                )}
                                {!lot.refunded && (lot.fulfillment_status === 'paid' || lot.delivery) && <Delivery lot={lot} onDone={refresh} />}
                            </div>
                        </li>
                    );
                })}
            </ul>

            {data && data.meta.last_page > 1 && (
                <nav aria-label="Pages" className="mt-6 flex items-center gap-3 text-sm">
                    <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
                    <span>{page} of {data.meta.last_page}</span>
                    <Button size="sm" variant="secondary" disabled={page >= data.meta.last_page} onClick={() => setPage(page + 1)}>Next</Button>
                </nav>
            )}
        </div>
    );
}
