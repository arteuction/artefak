import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Spinner } from '@/components/ui';
import { useAuth } from '@/context/AuthContext';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { useDocTitle } from '@/lib/useDocTitle';

type Alert = { alert_type: string; count: number; message: string };
type Failed = { id: number; last_error: string | null; attempt: number; updated_at: string | null };
type Transfer = Failed & { amount_cents: number; currency: string; stripe_account_id: string; stripe_transfer_id: string | null; external_ref: string | null };
type Reversal = Failed & { amount_cents: number; currency: string; stripe_transfer_id: string };
type DomainEvent = Failed & { event_type: string; aggregate_type: string; aggregate_id: number };

const price = (cents: number, currency: string) => new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(cents / 100);
const time = (date: string) => new Date(date).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
/** Without a connection the request fails and the page says so. Otherwise it would wait and keep showing the old answer. */
const LIVE = { networkMode: 'always', refetchOnReconnect: true, refetchInterval: 60_000 } as const;
/** A new attempt is a new row, so that its button works again. */
const rowKey = (row: Failed) => `${row.id} ${row.attempt} ${row.updated_at}`;
/** An older attempt left no mark in Stripe, so the server cannot find out whether the money was sent. */
const needsLook = (row: Transfer) => row.external_ref === null && row.stripe_transfer_id === null && row.attempt > 0;

function RetryRow({ row, title, detail, path, question }: { row: Failed; title: string; detail: string; path: string; question?: string }) {
    const queryClient = useQueryClient();
    const [checked, setChecked] = useState(false);
    const retry = useMutation({
        networkMode: 'always',
        mutationFn: () => api.post(path, question ? { no_transfer_at_stripe: checked } : {}),
        onSettled: () => queryClient.invalidateQueries({ queryKey: ['operations'] }), // also after a failure, because only the answer may have been lost
    });
    return (
        <li className="flex flex-wrap items-start justify-between gap-3 px-5 py-4">
            <div className="min-w-0 flex-1">
                <p className="font-medium">{title}</p>
                <p className="break-words text-xs text-[var(--color-text-muted)]">
                    {detail}. {row.attempt} {row.attempt === 1 ? 'attempt' : 'attempts'}{row.updated_at && `, the last on ${time(row.updated_at)}`}.
                </p>
                {row.last_error && <p className="mt-1 break-words text-sm">{row.last_error}</p>}
                {question && (
                    <label className="mt-2 flex items-start gap-2 text-sm">
                        <input type="checkbox" className="mt-1" checked={checked} onChange={(event) => setChecked(event.target.checked)} />
                        {question}
                    </label>
                )}
                {retry.isError && <p role="alert" className="mt-1 text-xs text-red-600">{errorMessage(retry.error, 'No answer from the server. Please look again before you repeat it.')}</p>}
            </div>
            <Button size="sm" variant="secondary" loading={retry.isPending} disabled={retry.isPending || retry.isSuccess || (!!question && !checked)}
                aria-label={retry.isSuccess ? undefined : `Try again: ${title}`} onClick={() => retry.mutate()}>
                {retry.isSuccess ? 'Will be tried again' : 'Try again'}
            </Button>
        </li>
    );
}

/** Failed work of one kind. Nothing is shown when there is none. */
function FailedList<T extends Failed>({ title, name, url, children }: { title: string; name: string; url: string; children: (row: T) => ReactNode }) {
    const { data, isError } = useQuery({
        queryKey: ['operations', name],
        queryFn: async () => (await api.get<{ data: T[] }>(url)).data.data,
        ...LIVE,
    });
    if (isError) return <p role="alert" className="mb-8 text-sm text-red-600">{title}: the list could not be loaded.</p>;
    if (!data || data.length === 0) return null;
    return (
        <section className="mb-8" aria-labelledby={name}>
            <h2 id={name} className="mb-2 text-lg font-semibold">{title}</h2>
            <ul className="divide-y divide-[var(--color-border)] rounded-[var(--radius-lg)] border border-[var(--color-border)]">{data.map(children)}</ul>
        </section>
    );
}

function Operations() {
    const alerts = useQuery({
        queryKey: ['operations', 'alerts'],
        queryFn: async () => (await api.get<{ data: Alert[] }>('/ops/alerts')).data.data,
        ...LIVE,
    });
    return (
        <div className="max-w-3xl">
            <h1 className="mb-6 text-3xl font-semibold">Operations</h1>

            <section className="mb-8" aria-labelledby="alerts">
                <h2 id="alerts" className="mb-2 text-lg font-semibold">Needs attention</h2>
                {alerts.isLoading && <Spinner />}
                {alerts.isError && <p role="alert" className="text-sm text-red-600">The alerts could not be loaded. This does not mean that all is well.</p>}
                {alerts.data?.length === 0 && !alerts.isError && <p className="text-sm text-[var(--color-text-muted)]">Nothing needs attention.</p>}
                {alerts.data && alerts.data.length > 0 && (
                    <ul className="list-disc space-y-1 pl-5 text-sm">{alerts.data.map((alert) => <li key={alert.alert_type}>{alert.message}</li>)}</ul>
                )}
            </section>

            <FailedList<Transfer> title="Transfers that failed" name="failed-transfers" url="/ops/failed-outbox">
                {(row) => (
                    <RetryRow key={rowKey(row)} row={row} title={`Transfer ${row.id}: ${price(row.amount_cents, row.currency)}`} detail={`To ${row.stripe_account_id}`} path={`/ops/transfer-outbox/${row.id}/retry`}
                        question={needsLook(row) ? 'I looked in Stripe, and this transfer was not made.' : undefined} />
                )}
            </FailedList>
            <FailedList<Reversal> title="Reversals that failed" name="failed-reversals" url="/ops/failed-reversals">
                {(row) => <RetryRow key={rowKey(row)} row={row} title={`Reversal ${row.id}: ${price(row.amount_cents, row.currency)}`} detail={`Of the transfer ${row.stripe_transfer_id}`} path={`/ops/transfer-reversals/${row.id}/retry`} />}
            </FailedList>
            <FailedList<DomainEvent> title="Events that failed" name="failed-events" url="/domain-events?status=failed&per_page=50">
                {(row) => <RetryRow key={rowKey(row)} row={row} title={`Event ${row.id}: ${row.event_type}`} detail={`About ${row.aggregate_type} ${row.aggregate_id}`} path={`/ops/domain-events/${row.id}/retry`} />}
            </FailedList>
        </div>
    );
}

export default function OperationsPage() {
    useDocTitle('Operations');
    const { user, loading } = useAuth();
    if (loading) return null;
    if (user?.role === 'admin') return <Operations />;
    return (
        <div className="py-16 text-center text-[var(--color-text-muted)]">
            {user ? <p>Only administrators can open this page.</p> : <Link to="/login" className="underline">Sign in</Link>}
        </div>
    );
}
