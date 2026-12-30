import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@/context/AuthContext';
import AdminArea from './AdminArea';

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/api')>(), api: { get: mockGet } }));

const DATE = '2026-12-30T10:00:00Z';
const page = (rows: unknown[], more = {}) => ({ data: { data: rows, meta: { current_page: 1, last_page: 1, per_page: 25, total: rows.length }, ...more } });
const SETTLEMENT = {
    id: 5, stripe_payment_intent_id: 'pi_1', auction_id: 4, book_purchase_id: null, gross_cents: 10001, currency: 'EUR', status: 'completed', profile_key: 'social_pilot_45_45_10',
    artist_bps: 4500, fund_bps: 4500, ops_bps: 1000, artist_cents: 4501, fund_cents: 4500, ops_cents: 1000, created_at: DATE,
};
const Address = () => <output data-testid="address">{useLocation().pathname + useLocation().search}</output>;

/** What the server answers, by address. */
let answers: Record<string, unknown>;
function show(path: string) {
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AuthContext.Provider value={{ user: { id: 1, name: 'Boss', email: 'b@test.com', role: 'admin' }, loading: false, refresh: async () => {} }}>
                <MemoryRouter initialEntries={[path]}>
                    <Routes><Route path="admin/*" element={<AdminArea />} /></Routes>
                    <Address />
                </MemoryRouter>
            </AuthContext.Provider>
        </QueryClientProvider>,
    );
}
const address = () => screen.getByTestId('address').textContent;

beforeEach(() => {
    vi.resetAllMocks();
    answers = {};
    mockGet.mockImplementation(async (url: string) => {
        if (!(url in answers)) throw new Error(`Unexpected ${url}`);
        return answers[url];
    });
});

describe('settlements', () => {
    beforeEach(() => {
        answers['/admin/settlements'] = page([SETTLEMENT, { ...SETTLEMENT, id: 6, auction_id: null, book_purchase_id: 3 }]);
        answers['/admin/settlements/5'] = { data: {
            settlement_lines: [
                { id: 1, recipient_type: 'artist', name: 'Ana', amount_cents: 4501, currency: 'EUR', status: 'transferred', stripe_transfer_id: 'tr_1' },
                { id: 2, recipient_type: 'fund', name: null, amount_cents: 4500, currency: 'EUR', status: 'pending', stripe_transfer_id: null },
            ],
            refunds: [{ id: 9, amount_cents: 2000, currency: 'EUR', refund_status: 'succeeded' }],
        } };
    });

    it('show what was sold, and on demand who gets what', async () => {
        show('/admin/settlements');
        expect(await screen.findByRole('link', { name: 'Auction 4' })).toHaveAttribute('href', '/admin/auctions/4');
        expect(screen.getByText('Book, purchase 3')).toBeInTheDocument();
        expect(mockGet).toHaveBeenCalledTimes(1);
        fireEvent.click(screen.getByRole('button', { name: 'Details of number 5' }));
        const shares = within(await screen.findByRole('list', { name: 'Shares' })).getAllByRole('listitem');
        expect(shares.map((row) => row.textContent)).toEqual([expect.stringMatching(/^Artist: Ana.*45\.01.*Transferred$/), expect.stringMatching(/^Fund.*45\.00.*Pending$/)]);
        expect(within(screen.getByRole('list', { name: 'Refunds' })).getByText(/20\.00/)).toBeInTheDocument();
        expect(screen.getByText(/45\.01 \(45%\)/)).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Ledger entries' })).toHaveAttribute('href', '/admin/ledger?settlement_id=5');
    });

    it('give the statement as a file, and say when that fails', async () => {
        const clicked: string[] = [];
        vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:statement'), revokeObjectURL: vi.fn() }));
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { clicked.push(`${this.download} ${this.href}`); });
        const pdf = new Blob(['%PDF']);
        answers['/admin/settlements/5/statement'] = { data: pdf };
        show('/admin/settlements');
        fireEvent.click(await screen.findByRole('button', { name: 'Details of number 5' }));
        fireEvent.click(screen.getByRole('button', { name: 'Statement of settlement 5' }));
        await waitFor(() => expect(clicked).toEqual(['settlement-5.pdf blob:statement']));
        expect(mockGet).toHaveBeenLastCalledWith('/admin/settlements/5/statement', { responseType: 'blob' });
        expect(URL.createObjectURL).toHaveBeenCalledWith(pdf);
        delete answers['/admin/settlements/5/statement'];
        fireEvent.click(screen.getByRole('button', { name: 'Statement of settlement 5' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('The statement could not be loaded.');
    });
});

describe('the ledger', () => {
    it('shows a balance for each currency, and can be limited to one settlement', async () => {
        const entry = { id: 1, settlement_id: 5, type: 'debit', amount_cents: 2000, currency: 'EUR', note: 'Refund', idempotency_key: 'k1', created_at: DATE };
        answers['/admin/ledger'] = page([entry], { balances: [
            { currency: 'EUR', credit_cents: 10000, debit_cents: 2000, balance_cents: 8000 }, { currency: 'USD', credit_cents: 700, debit_cents: 900, balance_cents: -200 },
        ] });
        show('/admin/ledger?type=debit');
        const rows = within(await screen.findByRole('list', { name: 'Balance' })).getAllByRole('listitem');
        expect(rows.map((row) => row.textContent)).toEqual([expect.stringMatching(/100\.00.*20\.00.*80\.00/), expect.stringMatching(/7\.00.*9\.00.*-.*2\.00/)]);
        expect(screen.queryByText(/^Only settlement/)).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('link', { name: '5' }));
        expect(await screen.findByText('Only settlement 5')).toBeInTheDocument();
        expect(mockGet).toHaveBeenLastCalledWith('/admin/ledger', { params: { settlement_id: '5' } });
        fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
        expect(address()).toBe('/admin/ledger');
    });
});

it('refunds say what still has to happen with the money of the artists', async () => {
    answers['/admin/refunds'] = page([{ id: 9, settlement_id: 5, stripe_refund_id: 're_1', amount_cents: 2000, currency: 'EUR', is_partial: true, refund_status: 'succeeded', reconciliation_status: 'manual_intervention', reason: 'requested_by_customer', created_at: DATE }]);
    show('/admin/refunds?reconciliation_status=manual_intervention');
    expect(await screen.findByText('Manual intervention', { selector: 'span' })).toBeInTheDocument();
    expect(mockGet).toHaveBeenCalledWith('/admin/refunds', { params: { reconciliation_status: 'manual_intervention' } });
    fireEvent.click(screen.getByRole('button', { name: 'Details of number 9' }));
    expect(screen.getByText('A part of the payment')).toBeInTheDocument();
});

it('payouts show why they failed', async () => {
    answers['/admin/connected-payouts'] = page([{ id: 2, stripe_payout_id: 'po_1', stripe_account_id: 'acct_1', amount_cents: 4500, currency: 'EUR', status: 'failed', failure_code: 'account_closed', failure_message: 'The bank account was closed.', arrival_date: null, created_at: DATE }]);
    show('/admin/payouts');
    fireEvent.click(await screen.findByRole('button', { name: 'Details of number 2' }));
    expect(screen.getByText('The bank account was closed.')).toBeInTheDocument();
});

it('the audit log can be limited to one person or one action', async () => {
    answers['/admin/audit-log'] = page([{ id: 3, action: 'user.role_changed', subject_type: 'App\\Models\\User', subject_id: 7, payload: { from: 'buyer', to: 'curator' }, created_at: DATE, users: { id: 1, name: 'Boss' } }]);
    show('/admin/audit');
    expect(await screen.findByText('User 7')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Details of number 3' }));
    expect(screen.getByText(/"to": "curator"/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Boss' }));
    await waitFor(() => expect(mockGet).toHaveBeenLastCalledWith('/admin/audit-log', { params: { actor_id: '1' } }));
    fireEvent.click(await screen.findByRole('link', { name: 'User role changed' }));
    await waitFor(() => expect(mockGet).toHaveBeenLastCalledWith('/admin/audit-log', { params: { action: 'user.role_changed' } }));
});
