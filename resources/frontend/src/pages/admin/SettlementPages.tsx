import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import AdminList, { Facts } from '@/components/admin/AdminList';
import { LIVE } from '@/components/admin/live';
import Status from '@/components/admin/Status';
import When from '@/components/admin/When';
import { Button, Spinner } from '@/components/ui';
import { api } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { price, time, words } from '@/lib/format';

const LINK = 'underline underline-offset-2';
const Amount = ({ cents, currency }: { cents: number; currency: string }) => <span className="whitespace-nowrap tabular-nums">{price(cents, currency)}</span>;
const percent = (bps: number) => `${bps / 100}%`;

type Settlement = {
    id: number; stripe_payment_intent_id: string; auction_id: number | null; book_purchase_id: number | null; gross_cents: number; currency: string; status: string;
    profile_key: string; artist_bps: number; fund_bps: number; ops_bps: number; artist_cents: number; fund_cents: number; ops_cents: number; created_at: string | null;
};
type Line = { id: number; recipient_type: string; name: string | null; amount_cents: number; currency: string; status: string; stripe_transfer_id: string | null };
type Refund = {
    id: number; settlement_id: number; stripe_refund_id: string; amount_cents: number; currency: string; is_partial: boolean;
    refund_status: string; reconciliation_status: string; reason: string | null; created_at: string | null;
};

/** What was sold. Older settlements know neither. */
function sale(row: Settlement): ReactNode {
    if (row.auction_id) return <Link to={`/admin/auctions/${row.auction_id}`} className={LINK}>Auction {row.auction_id}</Link>;
    return row.book_purchase_id ? `Book, purchase ${row.book_purchase_id}` : null;
}

/** The PDF needs the sign-in, so a plain link cannot open it. */
function StatementButton({ id }: { id: number }) {
    const download = useMutation({
        networkMode: 'always',
        mutationFn: async () => (await api.get<Blob>(`/admin/settlements/${id}/statement`, { responseType: 'blob' })).data,
        onSuccess: (pdf) => {
            const url = URL.createObjectURL(pdf);
            Object.assign(document.createElement('a'), { href: url, download: `settlement-${id}.pdf` }).click();
            setTimeout(() => URL.revokeObjectURL(url), 60_000);
        },
    });
    return (
        <div>
            <Button size="sm" variant="secondary" loading={download.isPending} aria-label={`Statement of settlement ${id}`} onClick={() => download.mutate()}>Statement (PDF)</Button>
            {download.isError && <p role="alert" className="mt-1 text-xs text-red-600">The statement could not be loaded. Please try again.</p>}
        </div>
    );
}

function Details({ row }: { row: Settlement }) {
    const { data, isError, error } = useQuery({
        queryKey: ['admin', 'settlement', row.id],
        queryFn: async () => (await api.get<{ settlement_lines: Line[]; refunds: Refund[] }>(`/admin/settlements/${row.id}`)).data, ...LIVE,
    });
    const share = (cents: number, bps: number) => `${price(cents, row.currency)} (${percent(bps)})`;
    return (
        <div className="space-y-4">
            <Facts items={{
                'Payment in Stripe': row.stripe_payment_intent_id, Profile: row.profile_key,
                Artist: share(row.artist_cents, row.artist_bps), Fund: share(row.fund_cents, row.fund_bps), Operations: share(row.ops_cents, row.ops_bps),
            }} />
            {isError && <p role="alert" className="text-sm text-red-600">{errorMessage(error, 'The shares could not be loaded. Please try again.')}</p>}
            {!data && !isError && <Spinner />}
            {data && (
                <ul aria-label="Shares" className="space-y-1 text-sm">
                    {data.settlement_lines.map((line) => (
                        <li key={line.id} className="flex flex-wrap items-center gap-2">
                            <span>{words(line.recipient_type)}{line.name && `: ${line.name}`}</span><Amount cents={line.amount_cents} currency={line.currency} /><Status value={line.status} />
                        </li>
                    ))}
                </ul>
            )}
            {data && data.refunds.length > 0 && (
                <ul aria-label="Refunds" className="space-y-1 text-sm">
                    {data.refunds.map((refund) => <li key={refund.id} className="flex flex-wrap items-center gap-2"><span>Refund</span><Amount cents={refund.amount_cents} currency={refund.currency} /><Status value={refund.refund_status} /></li>)}
                </ul>
            )}
            <div className="flex flex-wrap items-start gap-4 text-sm">
                <StatementButton id={row.id} />
                <Link to={`/admin/ledger?settlement_id=${row.id}`} className={`${LINK} py-1.5`}>Ledger entries</Link>
            </div>
        </div>
    );
}

export function SettlementsPage() {
    return (
        <AdminList<Settlement> title="Settlements" url="/admin/settlements" search="Payment in Stripe"
            filters={[{ param: 'status', label: 'Status', values: ['pending', 'completed', 'partially_refunded', 'refunded'] }]}
            only={{ auction_id: 'Auction' }}
            columns={[
                { head: 'Number', cell: (row) => row.id },
                { head: 'Sale', cell: sale },
                { head: 'Amount', cell: (row) => <Amount cents={row.gross_cents} currency={row.currency} /> },
                { head: 'Status', cell: (row) => <Status value={row.status} /> },
                { head: 'Created', cell: (row) => <When at={row.created_at} /> },
            ]}
            details={(row) => <Details row={row} />} />
    );
}

export function RefundsPage() {
    return (
        <AdminList<Refund> title="Refunds" url="/admin/refunds"
            filters={[
                { param: 'refund_status', label: 'In Stripe', values: ['pending', 'succeeded', 'failed', 'canceled'] },
                { param: 'reconciliation_status', label: 'Money of the artists', values: ['not_required', 'pending', 'completed', 'manual_intervention'] },
            ]}
            only={{ settlement_id: 'Settlement' }}
            columns={[
                { head: 'Settlement', cell: (row) => <Link to={`/admin/ledger?settlement_id=${row.settlement_id}`} className={LINK}>{row.settlement_id}</Link> },
                { head: 'Amount', cell: (row) => <Amount cents={row.amount_cents} currency={row.currency} /> },
                { head: 'In Stripe', cell: (row) => <Status value={row.refund_status} /> },
                { head: 'Money of the artists', cell: (row) => <Status value={row.reconciliation_status} /> },
                { head: 'Created', cell: (row) => <When at={row.created_at} /> },
            ]}
            details={(row) => <Facts items={{ 'Refund in Stripe': row.stripe_refund_id, Kind: row.is_partial ? 'A part of the payment' : 'The whole payment', Reason: row.reason && words(row.reason) }} />} />
    );
}

type Entry = { id: number; settlement_id: number; type: 'credit' | 'debit'; amount_cents: number; currency: string; note: string | null; idempotency_key: string; created_at: string | null };
type Balance = { currency: string; credit_cents: number; debit_cents: number; balance_cents: number };

export function LedgerPage() {
    return (
        <AdminList<Entry, { balances: Balance[] }> title="Ledger" url="/admin/ledger"
            filters={[{ param: 'type', label: 'Type', values: ['credit', 'debit'] }]}
            only={{ settlement_id: 'Settlement' }}
            above={({ balances }) => (
                <ul aria-label="Balance" className="mb-4 space-y-1 text-sm">
                    {balances.map((row) => (
                        <li key={row.currency}>
                            In <Amount cents={row.credit_cents} currency={row.currency} />, out <Amount cents={row.debit_cents} currency={row.currency} />, balance <strong><Amount cents={row.balance_cents} currency={row.currency} /></strong>
                        </li>
                    ))}
                </ul>
            )}
            columns={[
                { head: 'Number', cell: (row) => row.id },
                { head: 'Settlement', cell: (row) => <Link to={`/admin/ledger?settlement_id=${row.settlement_id}`} className={LINK}>{row.settlement_id}</Link> },
                { head: 'Type', cell: (row) => <Status value={row.type} /> },
                { head: 'Amount', cell: (row) => <Amount cents={row.amount_cents} currency={row.currency} /> },
                { head: 'Note', cell: (row) => row.note },
                { head: 'Created', cell: (row) => <When at={row.created_at} /> },
            ]}
            details={(row) => <Facts items={{ Key: row.idempotency_key }} />} />
    );
}

type Payout = {
    id: number; stripe_payout_id: string; stripe_account_id: string; amount_cents: number; currency: string; status: string;
    failure_code: string | null; failure_message: string | null; arrival_date: string | null; created_at: string | null;
};

export function PayoutsPage() {
    return (
        <AdminList<Payout> title="Payouts to bank accounts" url="/admin/connected-payouts"
            filters={[{ param: 'status', label: 'Status', values: ['paid', 'failed', 'canceled'] }]}
            columns={[
                { head: 'Number', cell: (row) => row.id },
                { head: 'Account in Stripe', cell: (row) => <span className="whitespace-nowrap">{row.stripe_account_id}</span> },
                { head: 'Amount', cell: (row) => <Amount cents={row.amount_cents} currency={row.currency} /> },
                { head: 'Status', cell: (row) => <Status value={row.status} /> },
                { head: 'Arrives', cell: (row) => <When at={row.arrival_date} /> },
            ]}
            details={(row) => <Facts items={{ 'Payout in Stripe': row.stripe_payout_id, Problem: row.failure_message ?? row.failure_code, Noted: row.created_at && time(row.created_at) }} />} />
    );
}

type Log = { id: number; action: string; subject_type: string; subject_id: number; payload: unknown; created_at: string; users: { id: number; name: string } | null };

export function AuditPage() {
    return (
        <AdminList<Log> title="What administrators did" url="/admin/audit-log"
            only={{ actor_id: 'Administrator', action: 'Action' }}
            columns={[
                { head: 'When', cell: (row) => <When at={row.created_at} /> },
                { head: 'Who', cell: (row) => row.users && <Link to={`/admin/audit?actor_id=${row.users.id}`} className={LINK}>{row.users.name}</Link> },
                { head: 'What', cell: (row) => <Link to={`/admin/audit?action=${encodeURIComponent(row.action)}`} className={LINK}>{words(row.action.replace(/\./g, ' '))}</Link> },
                { head: 'On', cell: (row) => `${row.subject_type.split('\\').pop()} ${row.subject_id}` },
            ]}
            details={(row) => (row.payload ? <pre className="overflow-x-auto text-xs">{JSON.stringify(row.payload, null, 2)}</pre> : 'Nothing more was written down.')} />
    );
}
