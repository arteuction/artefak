import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui';
import { LIVE } from './live';
import { api } from '@/lib/api';
import { words } from '@/lib/format';
import { FIELD, reason } from './SmallForm';

/** The artist of a work and the town of a venue tell apart what has the same name. */
export type Option = { id: number; name?: string; title?: string; artist?: { name: string } | null; locality?: { name: string } | null };
export interface RecordField {
    name: string;
    label: string;
    kind?: 'text' | 'area' | 'number' | 'check' | 'day' | 'email' | 'url' | 'choice' | 'pick';
    required?: boolean;
    max?: number;
    min?: number;
    /** For a choice. */
    values?: readonly string[];
    /** For a pick: the list to search in. */
    from?: string;
}
type Values = Record<string, unknown>;
const LABEL = 'mb-1 block text-sm font-medium';
const named = ({ id, name, title, artist, locality }: Option) => [name ?? title ?? `Number ${id}`, artist?.name ?? locality?.name].filter(Boolean).join(', ');
/** The same name once more, then only the number helps. */
const choiceOf = (option: Option, all: Option[]) => named(option) + (all.some((other) => other.id !== option.id && named(other) === named(option)) ? `, number ${option.id}` : '');

/** Finds another record by its name. Nobody has to know its number. */
export function Pick({ name, label, from, required, now = null }: { name: string; label: string; from: string; required?: boolean; now?: Option | null }) {
    const [typed, setTyped] = useState('');
    const [q, setQ] = useState('');
    const [chosen, setChosen] = useState<Option | null>(now);
    useEffect(() => { const wait = setTimeout(() => setQ(typed.trim()), 300); return () => clearTimeout(wait); }, [typed]);
    const { data = [], isError, isSuccess, refetch } = useQuery({
        queryKey: ['admin', 'pick', from, q], enabled: q.length >= 2, queryFn: async () => (await api.get<{ data: Option[] }>(from, { params: { q, per_page: 50 } })).data.data, ...LIVE,
    });
    const options = [...(chosen ? [chosen] : []), ...data.filter(({ id }) => id !== chosen?.id)];
    return (
        <div className="grid gap-2 sm:grid-cols-2">
            <label><span className={LABEL}>Search: {label.toLowerCase()}</span><input type="search" value={typed} onChange={(event) => setTyped(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); if (typed.trim() === q && q.length >= 2) void refetch(); else setQ(typed.trim()); } }} className={FIELD} /></label>
            <label><span className={LABEL}>{label}</span>
                <select name={name} required={required} value={chosen?.id ?? ''} onChange={(event) => setChosen(options.find(({ id }) => String(id) === event.target.value) ?? null)} className={FIELD}>
                    <option value="">{required ? 'Please choose' : 'None'}</option>
                    {options.map((option) => <option key={option.id} value={option.id}>{choiceOf(option, options)}</option>)}
                </select>
            </label>
            <p role="status" className="text-xs text-[var(--color-text-muted)] sm:col-span-2">
                {isError ? 'The search did not work. Please try again.' : q.length >= 2 && isSuccess && (data.length === 0 ? 'Nothing found.' : `${data.length} found.`)}
            </p>
        </div>
    );
}

function read(form: FormData, { name, kind }: RecordField): unknown {
    if (kind === 'check') return form.get(name) === 'on';
    const value = String(form.get(name) ?? '').trim();
    if (value === '') return null;
    return kind === 'number' || kind === 'pick' ? Number(value) : value;
}
/** What the record has now, in the shape in which the form sends it. */
function shown(before: Values, { name, kind }: RecordField): unknown {
    const value = before[name] ?? null;
    if (typeof value !== 'string') return value;
    return (kind === 'day' ? value.slice(0, 10) : value.replaceAll('\r\n', '\n').trim()) || null;
}

interface Props {
    name: string;
    fields: readonly RecordField[];
    before?: Values;
    /** The records that a pick shows before anybody searches. */
    picked?: Record<string, Option | null>;
    /** Gets every filled field of a new record, or only what was changed: the rest may be newer than this form. */
    send: (values: Values) => Promise<unknown>;
    onSaved: (answer: unknown) => void;
}

export default function RecordForm({ name, fields, before: given, picked = {}, send, onSaved }: Props) {
    const queryClient = useQueryClient();
    const [before] = useState(given);
    const save = useMutation({
        networkMode: 'always',
        mutationFn: async (form: FormData) => {
            const values = fields.map((field) => [field.name, read(form, field), before && shown(before, field)] as const);
            const changed = values.filter(([, now, old]) => (before ? now !== old : now !== null)).map(([field, now]) => [field, now]);
            return before && changed.length === 0 ? null : send(Object.fromEntries(changed));
        },
        onSuccess: async (answer) => { await queryClient.invalidateQueries(); onSaved(answer); },
    });
    return (
        <form aria-label={name} className="max-w-2xl space-y-4" onSubmit={(event: FormEvent<HTMLFormElement>) => { event.preventDefault(); save.mutate(new FormData(event.currentTarget)); }}>
            {fields.map((field) => {
                const { kind = 'text', label, required, min, max, values = [] } = field;
                const now = before && shown(before, field);
                const text = now === null || now === undefined ? '' : String(now);
                if (kind === 'pick') return <Pick key={field.name} name={field.name} label={label} from={field.from!} required={required} now={picked[field.name]} />;
                if (kind === 'check') return <label key={field.name} className="flex items-center gap-2 text-sm"><input type="checkbox" name={field.name} defaultChecked={now === true} /> {label}</label>;
                return (
                    <label key={field.name} className="block"><span className={LABEL}>{label}</span>
                        {kind === 'area' && <textarea name={field.name} rows={5} maxLength={max} required={required} defaultValue={text} className={FIELD} />}
                        {kind === 'choice' && (
                            <select name={field.name} defaultValue={text || values[0]} className={FIELD}>
                                {(text && !values.includes(text) ? [text, ...values] : values).map((value) => <option key={value} value={value}>{words(value)}</option>)}
                            </select>
                        )}
                        {kind === 'number' && <input type="number" step="any" name={field.name} min={min} max={max} required={required} defaultValue={text} className={FIELD} />}
                        {kind === 'day' && <input type="date" name={field.name} required={required} defaultValue={text} className={FIELD} />}
                        {(kind === 'text' || kind === 'email' || kind === 'url') && <input type={kind} name={field.name} maxLength={max} required={required} defaultValue={text} className={FIELD} />}
                    </label>
                );
            })}
            {save.isError && <p role="alert" className="text-sm text-red-600">{reason(save.error)}</p>}
            <Button size="sm" type="submit" loading={save.isPending}>{before ? 'Save' : 'Create'}</Button>
        </form>
    );
}
