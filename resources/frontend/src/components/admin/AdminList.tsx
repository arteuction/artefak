import { Fragment, useState, type FormEvent, type ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Button, Spinner } from '@/components/ui';
import { api, type PaginatedResponse } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { words } from '@/lib/format';
import { useDocTitle } from '@/lib/useDocTitle';
import { LIVE } from './live';

export interface Column<T> { head: string; cell: (row: T) => ReactNode }

interface Props<T, Extra> {
    title: string;
    /** Next to the title, for example a link to a page that adds something. */
    beside?: ReactNode;
    url: string;
    columns: Column<T>[];
    /** What `q` searches in, for example "Title or artist". Without it there is no search field. */
    search?: string;
    /** The parameter, its name on the page and the values that it can have. */
    filters?: { param: string; label: string; values: readonly string[] }[];
    /** Parameters that only a link sets, with their names. The page says that the list is limited, and can show everything again. */
    only?: Record<string, string>;
    /** Above the table, from the other fields of the answer. */
    above?: (answer: Extra) => ReactNode;
    /** What a row shows when it is opened. */
    details?: (row: T) => ReactNode;
    /** The buttons of a row. They have a line of their own, so that a phone shows them without scrolling to the side. */
    actions?: (row: T) => ReactNode;
}

const FIELD = 'rounded-[var(--radius-sm)] border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-1.5 text-sm';

/** A list with search, filters and pages. They are in the address, so that Back, a reload and a link keep them. */
export default function AdminList<T extends { id: number }, Extra = unknown>({ title, beside, url, columns, search, filters = [], only = {}, above, details, actions }: Props<T, Extra>) {
    useDocTitle(title);
    const [address, setAddress] = useSearchParams();
    const [open, setOpen] = useState<number | null>(null);
    const params = Object.fromEntries(['q', 'page', ...filters.map(({ param }) => param), ...Object.keys(only)].flatMap((name) => {
        const value = address.get(name);
        return value ? [[name, value]] : [];
    }));
    const { data, error, isError, isLoading, isPlaceholderData } = useQuery({
        queryKey: ['admin', url, params],
        queryFn: async () => (await api.get<PaginatedResponse<T> & Extra>(url, { params })).data,
        placeholderData: keepPreviousData,
        ...LIVE,
    });

    /** Every change but that of the page starts again from the first page. */
    const change = (name: string, value: string) => {
        const next = new URLSearchParams(address);
        if (name !== 'page') next.delete('page');
        if (value) next.set(name, value); else next.delete(name);
        setOpen(null);
        setAddress(next);
    };
    const find = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        change('q', String(new FormData(event.currentTarget).get('q') ?? '').trim());
    };
    const page = data?.meta.current_page ?? 1;
    const lastPage = data?.meta.last_page ?? 1;
    const width = columns.length + (details ? 1 : 0);

    return (
        <div>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3"><h1 className="text-3xl font-semibold">{title}</h1>{beside}</div>

            {(search || filters.length > 0) && (
                <div className="mb-4 flex flex-wrap items-end gap-3">
                    {search && (
                        <form role="search" onSubmit={find} className="flex items-end gap-2">
                            <label className="text-xs text-[var(--color-text-muted)]">
                                <span className="mb-1 block">{search}</span>
                                <input key={params.q ?? ''} type="search" name="q" defaultValue={params.q ?? ''} className={FIELD} />
                            </label>
                            <Button size="sm" variant="secondary" type="submit">Find</Button>
                        </form>
                    )}
                    {filters.map(({ param, label, values }) => (
                        <label key={param} className="text-xs text-[var(--color-text-muted)]">
                            <span className="mb-1 block">{label}</span>
                            <select value={params[param] ?? ''} onChange={(event) => change(param, event.target.value)} className={FIELD}>
                                <option value="">All</option>
                                {values.map((value) => <option key={value} value={value}>{words(value)}</option>)}
                            </select>
                        </label>
                    ))}
                </div>
            )}

            {Object.entries(only).filter(([param]) => params[param]).map(([param, label]) => (
                <p key={param} className="mb-4 flex items-center gap-3 text-sm">
                    <span>Only {label.toLowerCase()} {words(params[param])}</span>
                    <Button size="sm" variant="ghost" onClick={() => change(param, '')}>Show all</Button>
                </p>
            ))}

            {isLoading && <Spinner />}
            {/* An old list stays under the message, because somebody may be writing in it. */}
            {isError && <p role="alert" className="mb-4 text-sm text-red-600">{errorMessage(error, data ? 'The list could not be read again, so it may be out of date.' : 'The list could not be loaded. Please try again.')}</p>}
            {data && (
                <>
                    {!isPlaceholderData && above?.(data)}
                    <div className="overflow-x-auto rounded-[var(--radius-lg)] border border-[var(--color-border)]" aria-busy={isPlaceholderData}>
                        <table className={`w-full text-left text-sm ${isPlaceholderData ? 'opacity-50' : ''}`}>
                            <thead className="border-b border-[var(--color-border)] text-xs text-[var(--color-text-muted)]">
                                <tr>
                                    {details && <th scope="col" className="w-px"><span className="sr-only">Details</span></th>}
                                    {columns.map(({ head }) => <th key={head} scope="col" className="whitespace-nowrap px-4 py-2 font-medium">{head}</th>)}
                                </tr>
                            </thead>
                            <tbody>
                                {data.data.map((row) => {
                                    const buttons = actions?.(row);
                                    return (
                                        <Fragment key={row.id}>
                                            <tr className="border-t border-[var(--color-border)] align-top first:border-t-0">
                                                {details && (
                                                    <td className="py-2 pl-2">
                                                        <Button size="sm" variant="ghost" aria-expanded={open === row.id} aria-label={`Details of number ${row.id}`}
                                                            onClick={() => setOpen(open === row.id ? null : row.id)}>
                                                            <span aria-hidden className={open === row.id ? 'rotate-90' : ''}>▸</span>
                                                        </Button>
                                                    </td>
                                                )}
                                                {columns.map(({ head, cell }) => <td key={head} className="px-4 py-3">{cell(row)}</td>)}
                                            </tr>
                                            {buttons && <tr><td colSpan={width} className="px-4 pb-3"><div className="flex flex-wrap items-start gap-2">{buttons}</div></td></tr>}
                                            {details && open === row.id && <tr><td colSpan={width} className="bg-[var(--color-bg-muted)] px-4 py-4">{details(row)}</td></tr>}
                                        </Fragment>
                                    );
                                })}
                                {data.data.length === 0 && <tr><td colSpan={width} className="px-4 py-8 text-center text-[var(--color-text-muted)]">Nothing found.</td></tr>}
                            </tbody>
                        </table>
                    </div>
                    <nav aria-label="Pages" className="mt-4 flex items-center justify-between gap-4 text-sm text-[var(--color-text-muted)]">
                        <span role="status">{data.meta.total} in all{lastPage > 1 && `, page ${page} of ${lastPage}`}</span>
                        {(lastPage > 1 || page > 1) && (
                            <span className="flex gap-2">
                                <Button size="sm" variant="secondary" disabled={page <= 1 || isPlaceholderData} onClick={() => change('page', page > 2 ? String(Math.min(page - 1, lastPage)) : '')}>Previous</Button>
                                <Button size="sm" variant="secondary" disabled={page >= lastPage || isPlaceholderData} onClick={() => change('page', String(page + 1))}>Next</Button>
                            </span>
                        )}
                    </nav>
                </>
            )}
        </div>
    );
}

/** Names and values of a row that was opened. Empty ones and `false` are left out. */
export function Facts({ items }: { items: Record<string, ReactNode> }) {
    const filled = Object.entries(items).filter(([, value]) => value !== null && value !== undefined && value !== '' && value !== false);
    if (filled.length === 0) return <p className="text-sm text-[var(--color-text-muted)]">Nothing more is known.</p>;
    return (
        <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[max-content_1fr]">
            {filled.map(([name, value]) => (
                <Fragment key={name}>
                    <dt className="text-[var(--color-text-muted)]">{name}</dt>
                    <dd className="whitespace-pre-line break-words">{value}</dd>
                </Fragment>
            ))}
        </dl>
    );
}
