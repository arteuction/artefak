import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { LIVE } from '@/components/admin/live';
import { Button, Spinner } from '@/components/ui';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { toCents } from '@/lib/money';
import { useDocTitle } from '@/lib/useDocTitle';

export type Rules = { id: number; name: string; default_bid_increment_cents: number; reserve_enabled: boolean; proxy_bid_enabled: boolean; max_bid_policy: string; tie_policy: string };

const FIELD = 'w-full rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-2 text-sm';
const LABEL = 'mb-1 block text-sm font-medium';
const AUTOMATIC: Record<string, string> = { disabled: 'No automatic bids', enabled: 'Bidders may give a highest amount', required: 'Every bidder gives a highest amount' };
/** The same as `automaticBidding` in the API. */
const automatic = (rules: Rules) => (rules.proxy_bid_enabled && rules.tie_policy !== 'admin_decides' && rules.max_bid_policy in AUTOMATIC ? rules.max_bid_policy : 'disabled');
/** The step has no currency of its own: it counts in the currency of the auction. */
const amount = (cents: number) => (cents / 100).toFixed(2);

/** New rules, or a change of rules that no started auction uses. */
function RulesForm({ rules, onDone }: { rules?: Rules; onDone: () => void }) {
    const queryClient = useQueryClient();
    const [error, setError] = useState<string | null>(null);
    const save = useMutation({
        networkMode: 'always',
        mutationFn: (body: object) => (rules ? api.patch(`/admin/rulesets/${rules.id}`, body) : api.post('/admin/rulesets', body)),
        onSuccess: async () => { await queryClient.invalidateQueries({ queryKey: ['admin'] }); onDone(); },
    });
    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const step = toCents(String(form.get('step') ?? ''));
        if (step === null || step < 100) { setError('The step must be an amount of at least 1.00.'); return; }
        setError(null);
        const policy = String(form.get('automatic'));
        save.mutate({
            name: String(form.get('name')).trim(), default_bid_increment_cents: step, reserve_enabled: form.get('reserve') === 'on',
            proxy_bid_enabled: policy !== 'disabled', max_bid_policy: policy, ...(policy !== 'disabled' && { tie_policy: 'first_wins' }),
        });
    };
    return (
        <form onSubmit={submit} aria-label={rules ? `Change ${rules.name}` : 'New rules'} className="max-w-md space-y-4 rounded-[var(--radius-lg)] border border-[var(--color-border)] p-4">
            <div>
                <label htmlFor="name" className={LABEL}>Name</label>
                <input id="name" name="name" required maxLength={100} defaultValue={rules?.name} className={FIELD} />
            </div>
            <div>
                <label htmlFor="step" className={LABEL}>Smallest step between bids</label>
                <input id="step" name="step" required inputMode="decimal" defaultValue={rules ? amount(rules.default_bid_increment_cents) : '10.00'} className={FIELD} />
            </div>
            <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" name="reserve" defaultChecked={rules?.reserve_enabled ?? true} className="mt-1" />
                <span>Reserve prices count. A lot whose bids stay below its reserve is not sold until the seller agrees.</span>
            </label>
            <div>
                <label htmlFor="automatic" className={LABEL}>Automatic bids</label>
                <select id="automatic" name="automatic" defaultValue={rules ? automatic(rules) : 'disabled'} aria-describedby="automatic-hint" className={FIELD}>
                    {Object.entries(AUTOMATIC).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
                <p id="automatic-hint" className="mt-1 text-xs text-[var(--color-text-muted)]">The website bids for a person, step by step, up to the highest amount.</p>
            </div>
            {(error || save.isError) && <p role="alert" className="text-sm text-red-600">{error ?? errorMessage(save.error, 'No answer from the server. Please look at the list before you repeat it.')}</p>}
            <div className="flex gap-2">
                <Button size="sm" type="submit" loading={save.isPending}>{rules ? 'Save' : 'Create'}</Button>
                <Button size="sm" type="button" variant="ghost" disabled={save.isPending} onClick={onDone}>Cancel</Button>
            </div>
        </form>
    );
}

/** What holds for the bidding in an auction: the step, the reserve prices and automatic bids. */
export default function RulesPage() {
    useDocTitle('Auction rules');
    const [editing, setEditing] = useState<number | 'new' | null>(null);
    const { data, isError, error } = useQuery({ queryKey: ['admin', 'rulesets'], queryFn: async () => (await api.get<{ data: Rules[] }>('/admin/rulesets')).data.data, ...LIVE });
    return (
        <div>
            <h1 className="mb-1 text-3xl font-semibold">Auction rules</h1>
            <p className="mb-6 text-sm text-[var(--color-text-muted)]">You choose the rules when you create an auction. They cannot change any more once such an auction has started.</p>
            {editing === 'new' ? <RulesForm onDone={() => setEditing(null)} /> : <Button size="sm" onClick={() => setEditing('new')}>New rules</Button>}
            {isError && <p role="alert" className="mt-6 text-sm text-red-600">{errorMessage(error, 'The rules could not be loaded. Please try again.')}</p>}
            {!data && !isError && <Spinner />}
            {data && (
                <ul className="mt-6 divide-y divide-[var(--color-border)] rounded-[var(--radius-lg)] border border-[var(--color-border)]">
                    {data.map((rules) => (
                        <li key={rules.id} className="px-4 py-3 text-sm">
                            {editing === rules.id ? <RulesForm rules={rules} onDone={() => setEditing(null)} /> : (
                                <div className="flex flex-wrap items-start justify-between gap-3">
                                    <div>
                                        <p className="font-medium">{rules.name}</p>
                                        <p className="text-[var(--color-text-muted)]">
                                            Step {amount(rules.default_bid_increment_cents)}. Reserve prices {rules.reserve_enabled ? 'count' : 'do not count'}. {AUTOMATIC[automatic(rules)]}.
                                        </p>
                                    </div>
                                    <Button size="sm" variant="secondary" aria-label={`Change ${rules.name}`} onClick={() => setEditing(rules.id)}>Change</Button>
                                </div>
                            )}
                        </li>
                    ))}
                    {data.length === 0 && <li className="px-4 py-6 text-center text-[var(--color-text-muted)]">None yet. Without rules the reserve prices of the lots do not count.</li>}
                </ul>
            )}
        </div>
    );
}
