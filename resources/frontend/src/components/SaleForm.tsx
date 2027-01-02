import { useId, useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui';
import { api, type LotForSale } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { toCents } from '@/lib/money';

const FIELD = 'w-full rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 text-sm';
const HINT = 'mt-1 text-xs text-[var(--color-text-muted)]';
const MODES = [
    ['auction', 'In an auction', 'We put it into one of our auctions.'],
    ['sell_now', 'Directly', 'At a fixed price, or to somebody whose offer you accept.'],
    ['hybrid', 'Both', 'It can be bought directly until somebody bids for it.'],
] as const;
type Mode = (typeof MODES)[number][0];
const AMOUNTS = [
    ['starting_bid_cents', 'Starting bid', 'The lowest first bid. Empty: any amount.', (mode: Mode) => mode !== 'sell_now'],
    ['reserve_price_cents', 'Reserve price', 'Nobody sees it. When the bids stay below it, you decide whether to sell.', (mode: Mode) => mode !== 'sell_now'],
    ['buy_now_price_cents', 'Fixed price', 'Empty: buyers can only make offers.', (mode: Mode) => mode !== 'auction'],
] as const;

/** How a work is sold and for how much: a new draft, a change of one, or the sale of a `consignment`. */
export default function SaleForm({ artworkId, lot, consignment, button = 'Save', onDone, onCancel }: { artworkId: number; lot?: LotForSale; consignment?: number; button?: string; onDone: () => void; onCancel: () => void }) {
    const id = useId();
    const queryClient = useQueryClient();
    const [mode, setMode] = useState<Mode>(MODES.some(([value]) => value === lot?.sale_mode) ? (lot!.sale_mode as Mode) : 'auction');
    const [error, setError] = useState<string | null>(null);
    const currency = lot?.currency ?? 'EUR';
    const save = useMutation({
        networkMode: 'always',
        mutationFn: async (body: object) => { await (lot ? api.patch(`/art-lots/${lot.id}`, body) : consignment ? api.post(`/consignments/${consignment}/create-lot`, body) : api.post('/art-lots', { artwork_id: artworkId, ...body })); },
        onSuccess: async () => { await Promise.all([['my-lots'], ['gallery-consignments']].map((queryKey) => queryClient.invalidateQueries({ queryKey }))); onDone(); },
    });
    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const cents: Record<string, number | null> = {};
        for (const [name, label] of AMOUNTS) {
            const text = String(form.get(name) ?? '').trim(); // a field that this way of selling does not have is empty
            cents[name] = text === '' ? null : toCents(text);
            if (text !== '' && !cents[name]) { setError(`${label}: please write an amount such as 250 or 250.00.`); return; }
        }
        const { starting_bid_cents: start, reserve_price_cents: reserve, buy_now_price_cents: fixed } = cents;
        if (mode === 'hybrid' && fixed === null) { setError('Please write a fixed price too, or choose another way of selling.'); return; }
        if (start && reserve && reserve < start) { setError('The reserve price is below the starting bid, so it would have no effect.'); return; }
        if (mode === 'hybrid' && fixed && Math.max(start ?? 0, reserve ?? 0) > fixed) { setError('The fixed price is below the starting bid or the reserve price.'); return; }
        setError(null);
        save.mutate({ sale_mode: mode, ...cents });
    };
    return (
        <form onSubmit={submit} className="space-y-5">
            <fieldset>
                <legend className="mb-2 text-sm font-medium">How do you want to sell it?</legend>
                <div className="space-y-2">
                    {MODES.map(([value, label, hint]) => (
                        <label key={value} className="flex items-start gap-2 text-sm">
                            <input type="radio" name="mode" value={value} checked={mode === value} onChange={() => setMode(value)} className="mt-1" />
                            <span><span className="font-medium">{label}</span><span className="block text-[var(--color-text-muted)]">{hint}</span></span>
                        </label>
                    ))}
                </div>
            </fieldset>
            {AMOUNTS.filter(([, , , shown]) => shown(mode)).map(([name, label, hint]) => (
                <div key={name}>
                    <label htmlFor={id + name} className="mb-1 block text-sm font-medium">{label} ({currency})</label>
                    <input id={id + name} name={name} inputMode="decimal" autoComplete="off" required={name === 'buy_now_price_cents' && mode === 'hybrid'} aria-describedby={`${id}${name}-hint`}
                        defaultValue={lot?.[name] ? (lot[name] / 100).toFixed(2) : ''} className={FIELD} />
                    <p id={`${id}${name}-hint`} className={HINT}>{name === 'buy_now_price_cents' && mode === 'hybrid' ? 'Whoever pays this gets the work at once.' : hint}</p>
                </div>
            ))}
            {(error || save.isError) && <p role="alert" className="text-sm text-red-600">{error ?? errorMessage(save.error, 'No answer from the server. Please look at your sales before you repeat it.')}</p>}
            <div className="flex gap-2">
                <Button type="submit" loading={save.isPending}>{button}</Button>
                <Button type="button" variant="ghost" disabled={save.isPending} onClick={onCancel}>Cancel</Button>
            </div>
        </form>
    );
}
