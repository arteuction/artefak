import Action from '@/components/admin/Action';
import AdminList, { Facts } from '@/components/admin/AdminList';
import Status from '@/components/admin/Status';
import When from '@/components/admin/When';
import { needsLook, type Attempt } from '@/components/admin/transfer';
import { api } from '@/lib/api';
import { price, time, words } from '@/lib/format';

type Mismatch = {
    id: number; check_type: string; stripe_transaction_id: string | null; internal_reference: string | null; description: string | null;
    stripe_amount_cents: number | null; internal_amount_cents: number | null; delta_cents: number;
    resolution_status: string; resolution_notes: string | null; resolved_at: string | null; created_at: string | null;
};
/** The rows have no currency of their own. */
const cents = (value: number | null) => (value === null ? null : (value / 100).toLocaleString('en-GB', { minimumFractionDigits: 2 }));

export function MismatchesPage() {
    const update = (row: Mismatch, resolution_status: string) => (resolution_notes: string) =>
        api.patch(`/admin/reconciliation-mismatches/${row.id}`, { resolution_status, ...(resolution_notes && { resolution_notes }) });
    return (
        <AdminList<Mismatch> title="Differences with Stripe" url="/admin/reconciliation-mismatches"
            filters={[
                { param: 'resolution_status', label: 'Status', values: ['open', 'investigating', 'resolved', 'suppressed'] },
                { param: 'check_type', label: 'Type', values: ['payment', 'refund', 'transfer', 'payout'] },
            ]}
            columns={[
                { head: 'Type', cell: (row) => words(row.check_type) },
                { head: 'In Stripe', cell: (row) => <span className="whitespace-nowrap">{row.stripe_transaction_id}</span> },
                { head: 'Difference', cell: (row) => <span className="whitespace-nowrap tabular-nums">{cents(row.delta_cents)}</span> },
                { head: 'Status', cell: (row) => <Status value={row.resolution_status} /> },
                { head: 'Found', cell: (row) => <When at={row.created_at} /> },
            ]}
            details={(row) => <Facts items={{
                Number: row.id, Description: row.description, 'Amount in Stripe': cents(row.stripe_amount_cents), 'Amount here': cents(row.internal_amount_cents),
                'Reference here': row.internal_reference, Notes: row.resolution_notes, Finished: row.resolved_at && time(row.resolved_at),
            }} />}
            actions={(row) => {
                if (row.resolution_status !== 'open' && row.resolution_status !== 'investigating') return null;
                const about = `Difference ${row.id}`;
                return (
                    <>
                        {row.resolution_status === 'open' && <Action label="Investigate" about={about} run={update(row, 'investigating')} />}
                        <Action label="Resolve" about={about} note="What was the reason" run={update(row, 'resolved')} />
                        <Action label="Suppress" about={about} question="It will no longer count as a problem. This cannot be taken back." run={update(row, 'suppressed')} />
                    </>
                );
            }} />
    );
}

type Transfer = Attempt & {
    id: number; settlement_line_id: number; stripe_account_id: string; amount_cents: number; currency: string; status: string; last_error: string | null;
    next_attempt_at: string | null; dispatched_at: string | null; created_at: string | null;
};

export function TransfersPage() {
    return (
        <AdminList<Transfer> title="Transfers to artists and galleries" url="/admin/transfer-outbox"
            filters={[{ param: 'status', label: 'Status', values: ['pending', 'processing', 'dispatched', 'canceled', 'failed'] }]}
            columns={[
                { head: 'Number', cell: (row) => row.id },
                { head: 'To', cell: (row) => <span className="whitespace-nowrap">{row.stripe_account_id}</span> },
                { head: 'Amount', cell: (row) => <span className="whitespace-nowrap tabular-nums">{price(row.amount_cents, row.currency)}</span> },
                { head: 'Status', cell: (row) => <Status value={row.status} /> },
                { head: 'Attempts', cell: (row) => row.attempt },
                { head: 'Created', cell: (row) => <When at={row.created_at} /> },
            ]}
            details={(row) => <Facts items={{
                'Last error': row.last_error, 'Transfer in Stripe': row.stripe_transfer_id, 'Line of the settlement': row.settlement_line_id,
                'Next attempt': row.next_attempt_at && time(row.next_attempt_at), Sent: row.dispatched_at && time(row.dispatched_at),
            }} />}
            actions={(row) => row.status === 'failed' && (
                <Action label="Try again" about={`Transfer ${row.id}`}
                    question={needsLook(row) ? 'Look in Stripe first. Continue only if this transfer was not made there, or it is paid twice.' : undefined}
                    run={() => api.post(`/ops/transfer-outbox/${row.id}/retry`, needsLook(row) ? { no_transfer_at_stripe: true } : {})} />
            )} />
    );
}
