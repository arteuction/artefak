import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import Action from '@/components/admin/Action';
import AdminList, { Facts } from '@/components/admin/AdminList';
import Status from '@/components/admin/Status';
import When from '@/components/admin/When';
import { Button } from '@/components/ui';
import { api, type Delivery as Address } from '@/lib/api';
import { countryName } from '@/lib/countries';
import { errorMessage } from '@/lib/errors';
import { price, time } from '@/lib/format';

type Named = { id: number; name: string } | null;
type Person = { id: number; name: string; email: string } | null;
type Sale = {
    id: number; currency: string; price_cents: number | null; updated_at: string | null;
    artwork: { id: number; title: string; slug: string }; seller: Person; gallery: Named; buyer: Person;
    /** Why nothing may be sent any more. */
    stopped?: 'refunded' | 'disputed' | null;
};
type Shipment = Address & { notes: string | null };
type Delivery = Sale & {
    lot_number: number; fulfillment_status: string; payment_deadline: string | null; auction: { id: number; title: string };
    delivery: Shipment | null;
};
type DirectSale = Sale & { delivery: Shipment | null; status: string; notes: string | null; created_at: string | null };

const LINK = 'underline underline-offset-2';
const FIELD = 'w-full rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-bg)] px-2 py-1 text-sm';
const OWNER = 'The buyer becomes the owner of the work. This cannot be undone.';

const work = { head: 'Artwork', cell: ({ artwork }: Sale) => <Link to={`/artworks/${artwork.slug}`} className={LINK}>{artwork.title}</Link> };
const buyer = { head: 'Buyer', cell: (row: Sale) => row.buyer?.name };
const cost = { head: 'Price', cell: (row: Sale) => row.price_cents !== null && price(row.price_cents, row.currency) };
const changed = { head: 'Changed', cell: (row: Sale) => <When at={row.updated_at} /> };
const write = (person: Person) => person && <>{person.name}, <a href={`mailto:${person.email}`} className={LINK}>{person.email}</a></>;
const people = (row: Sale) => ({
    Number: row.id, Stopped: row.stopped && (row.stopped === 'refunded' ? 'The payment was given back. Do not send the work.' : 'The buyer disputes the payment at the bank. Do not send the work.'), Buyer: write(row.buyer), Seller: write(row.seller), Gallery: row.gallery?.name,
});

const shipment = (to: Shipment | null, waits: boolean) => ({
    Address: to ? [to.shipping_name, to.shipping_line1, to.shipping_line2, `${to.shipping_postal_code} ${to.shipping_city}`, countryName(to.shipping_country)].filter(Boolean).join('\n')
        : waits && 'The buyer has not given it yet.',
    'Note of the buyer': to?.notes, Carrier: to?.carrier, 'Tracking number': to?.tracking_number, Shipped: to?.shipped_at && time(to.shipped_at), Delivered: to?.delivered_at && time(to.delivered_at),
});

/** Who carries the work and under which number. */
function Ship({ row, url }: { row: Sale; url: string }) {
    const queryClient = useQueryClient();
    const [open, setOpen] = useState(false);
    const ship = useMutation({
        networkMode: 'always',
        mutationFn: (body: object) => api.post(url, body),
        onSuccess: () => queryClient.invalidateQueries({ queryKey: ['admin'] }),
    });
    const name = `Record the shipment: ${row.artwork.title}`;
    if (!open) return <Button size="sm" variant="secondary" aria-label={name} onClick={() => { ship.reset(); setOpen(true); }}>Record the shipment</Button>;
    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        ship.mutate(Object.fromEntries(['carrier', 'tracking_number'].map((field) => [field, String(form.get(field)).trim()])));
    };
    return (
        <form onSubmit={submit} aria-label={name} className="w-64 space-y-2 rounded-[var(--radius-sm)] border border-[var(--color-border)] p-3">
            <label className="block text-xs font-medium">Carrier<input name="carrier" required maxLength={100} autoFocus className={`mt-1 ${FIELD}`} /></label>
            <label className="block text-xs font-medium">Tracking number<input name="tracking_number" required maxLength={200} className={`mt-1 ${FIELD}`} /></label>
            <p className="text-xs text-[var(--color-text-muted)]">The buyer sees both, and cannot change the address any more.</p>
            <div className="flex gap-2">
                <Button size="sm" type="submit" loading={ship.isPending}>It was shipped</Button>
                <Button size="sm" type="button" variant="ghost" disabled={ship.isPending} onClick={() => setOpen(false)}>Cancel</Button>
            </div>
            {ship.isError && <p role="alert" className="text-xs text-red-600">{errorMessage(ship.error, 'No answer from the server. Please look again before you repeat it.')}</p>}
        </form>
    );
}

export function DeliveriesPage() {
    return (
        <AdminList<Delivery> title="Deliveries" url="/admin/deliveries" search="Artwork, buyer or tracking number"
            filters={[{ param: 'fulfillment_status', label: 'Status', values: ['awaiting_payment', 'paid', 'preparing', 'shipped', 'delivered', 'payment_failed', 'returned'] }]}
            columns={[
                work, { head: 'Auction', cell: (row) => <Link to={`/admin/auctions/${row.auction.id}`} className={LINK}>{row.auction.title}, lot {row.lot_number}</Link> },
                buyer, cost, { head: 'Status', cell: (row) => <Status value={row.stopped ?? row.fulfillment_status} /> }, changed,
            ]}
            details={(row) => {
                return <Facts items={{
                    ...people(row),
                    'Pay before': row.fulfillment_status === 'awaiting_payment' && row.payment_deadline && time(row.payment_deadline),
                    ...shipment(row.delivery, row.fulfillment_status === 'paid' && !row.stopped),
                }} />;
            }}
            actions={(row) => {
                if (row.stopped) return null;
                if (row.delivery && ['paid', 'preparing'].includes(row.fulfillment_status)) return <Ship row={row} url={`/auction-items/${row.id}/ship`} />;
                return row.fulfillment_status === 'shipped' && <Action label="Delivered" about={row.artwork.title} question={OWNER} run={() => api.post(`/auction-items/${row.id}/confirm-delivery`)} />;
            }} />
    );
}

export function DirectSalesPage() {
    return (
        <AdminList<DirectSale> title="Direct sales" url="/admin/direct-sales" search="Artwork, buyer or tracking number"
            filters={[{ param: 'status', label: 'Status', values: ['accepted', 'paid', 'delivered', 'closed'] }]}
            columns={[work, buyer, cost, { head: 'Status', cell: (row) => <Status value={row.stopped ?? (row.status === 'paid' && row.delivery?.shipped_at ? 'shipped' : row.status)} /> }, changed]}
            details={(row) => <Facts items={{ ...people(row), 'Offered or bought': row.created_at && time(row.created_at), ...shipment(row.delivery, row.status === 'paid' && !row.stopped), Notes: row.notes }} />}
            actions={(row) => {
                if (row.stopped) return null;
                if (row.status === 'delivered') return <Action label="Close the sale" about={row.artwork.title} question={OWNER} run={() => api.post(`/sell-now-offers/${row.id}/close`)} />;
                if (row.status !== 'paid') return null;
                const sent = !!row.delivery?.shipped_at;
                return (
                    <>
                        {row.delivery && !sent && <Ship row={row} url={`/sell-now-offers/${row.id}/ship`} />}
                        <Action label="Delivered" about={row.artwork.title} question={sent ? 'The buyer has the work.' : 'The buyer has the work, although no shipment was recorded. They may have fetched it.'} run={() => api.post(`/sell-now-offers/${row.id}/confirm-delivery`)} />
                    </>
                );
            }} />
    );
}
