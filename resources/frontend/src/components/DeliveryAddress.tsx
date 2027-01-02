import { useId, useState, type FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Button, Input } from '@/components/ui';
import { api, type Delivery } from '@/lib/api';
import { COUNTRIES, countryName } from '@/lib/countries';
import { errorMessage } from '@/lib/errors';

interface Props { title: string; url: string; address: Delivery | null; onSaved: () => void }

function AddressForm({ title, url, address: old, onSaved }: Props) {
    const id = useId();
    const save = useMutation({ networkMode: 'always', mutationFn: (address: object) => api.post(url, address), onSuccess: onSaved });
    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (!save.isPending) save.mutate(Object.fromEntries(new FormData(event.currentTarget)));
    };
    const field = (name: string) => ({ name, id: `${name}-${id}` });

    return (
        <form onSubmit={submit} className="mt-3 grid gap-3 sm:grid-cols-2" aria-label={`Delivery address for ${title}`}>
            <div className="sm:col-span-2"><Input {...field('name')} label="Name" required maxLength={200} autoComplete="name" defaultValue={old?.shipping_name} /></div>
            <div className="sm:col-span-2"><Input {...field('line1')} label="Street and number" required maxLength={255} autoComplete="address-line1" defaultValue={old?.shipping_line1} /></div>
            <div className="sm:col-span-2"><Input {...field('line2')} label="Apartment, floor (optional)" maxLength={255} autoComplete="address-line2" defaultValue={old?.shipping_line2 ?? ''} /></div>
            <Input {...field('postal_code')} label="Postal code" required maxLength={20} autoComplete="postal-code" defaultValue={old?.shipping_postal_code} />
            <Input {...field('city')} label="City" required maxLength={100} autoComplete="address-level2" defaultValue={old?.shipping_city} />
            <div className="sm:col-span-2">
                <label htmlFor={`country-${id}`} className="mb-1 block text-sm font-medium">Country<span className="ml-1 text-red-500">*</span></label>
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

/** Where a bought work goes. The buyer can change it until the work is sent. */
export default function DeliveryAddress(props: Props) {
    const [editing, setEditing] = useState(false);
    const { address, onSaved } = props;
    if (!address || editing) return <AddressForm {...props} onSaved={() => { setEditing(false); onSaved(); }} />;
    return (
        <div className="mt-3 text-sm">
            <address className="not-italic text-[var(--color-text-muted)]">
                {[address.shipping_name, address.shipping_line1, address.shipping_line2, `${address.shipping_postal_code} ${address.shipping_city}`, countryName(address.shipping_country)]
                    .filter(Boolean).map((line, i) => <span key={i} className="block">{line}</span>)}
            </address>
            {!address.shipped_at && !address.delivered_at && <button type="button" className="mt-1 text-xs underline" onClick={() => setEditing(true)}>Change the address</button>}
        </div>
    );
}
