import { AxiosError, type AxiosResponse } from 'axios';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@/context/AuthContext';
import type { AuthUser } from '@/lib/auth';
import AdminArea from './AdminArea';

const { mockGet, mockPost, mockPatch } = vi.hoisted(() => ({ mockGet: vi.fn(), mockPost: vi.fn(), mockPatch: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/api')>(), api: { get: mockGet, post: mockPost, patch: mockPatch } }));

const DATE = '2026-12-30T10:00:00Z';
const refused = (status: number, data: object) => new AxiosError('refused', undefined, undefined, null, { status, data } as AxiosResponse);
const list = (rows: unknown[], meta = {}) => ({ data: { data: rows, meta: { current_page: 1, last_page: 1, per_page: 25, total: rows.length, ...meta } } });
const Address = () => <output data-testid="address">{useLocation().pathname + useLocation().search}</output>;

function show(path: string, role: AuthUser['role'] | null = 'admin') {
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AuthContext.Provider value={{ user: role && { id: 1, name: 'Boss', email: 'b@test.com', role }, loading: false, refresh: async () => {} }}>
                <MemoryRouter initialEntries={[path]}>
                    <Routes><Route path="admin/*" element={<AdminArea />} /></Routes>
                    <Address />
                </MemoryRouter>
            </AuthContext.Provider>
        </QueryClientProvider>,
    );
}
const address = () => screen.getByTestId('address').textContent;
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
/** The question or the text field that a button opened. */
const form = (name: string) => within(screen.getByRole('form', { name }));

beforeEach(() => { vi.resetAllMocks(); mockGet.mockResolvedValue({ data: { ...list([]).data, balances: [] } }); mockPost.mockResolvedValue({ data: {} }); mockPatch.mockResolvedValue({ data: {} }); });

describe('AdminArea', () => {
    it.each([['operator', 'Only administrators can open this page.'], ['buyer', 'Only administrators can open this page.'], [null, 'Sign in']] as const)('asks the server for nothing for %s', (role, text) => {
        show('/admin/users', role);
        expect(screen.getByText(text)).toBeInTheDocument();
        expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
        expect(mockGet).not.toHaveBeenCalled();
    });

    it('opens the operations first, and every link of the menu opens a list', async () => {
        show('/admin');
        expect(await screen.findByRole('heading', { level: 1, name: 'Operations' })).toBeInTheDocument();
        expect(address()).toBe('/admin/operations');
        const links = within(screen.getByRole('navigation', { name: 'Administration' })).getAllByRole('link');
        expect(links).toHaveLength(26);
        for (const link of links.slice(1)) {
            fireEvent.click(link);
            expect(await screen.findByText(/Nothing found|None yet/)).toBeInTheDocument();
            expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
            expect(link).toHaveAttribute('aria-current', 'page');
        }
        expect(new Set(mockGet.mock.calls.map(([url]) => url)).size).toBeGreaterThanOrEqual(24); // 4 of the operations and 20 lists
    }, 20_000); // 26 pages

    it('an unknown page is not found', () => {
        show('/admin/nothing');
        expect(screen.getByText(/not found/i)).toBeInTheDocument();
    });
});

describe('a list', () => {
    const ANA = { id: 7, name: 'Ana', email: 'ana@test.com', role: 'artist', email_verified_at: DATE, created_at: DATE };

    it('takes search, filter and page from the address, and writes them there', async () => {
        mockGet.mockResolvedValue(list([ANA], { current_page: 2, last_page: 3, total: 51 }));
        show('/admin/users?q=an&role=artist&page=2&other=1');
        expect(await screen.findByText('ana@test.com')).toBeInTheDocument();
        expect(mockGet).toHaveBeenLastCalledWith('/admin/users', { params: { q: 'an', role: 'artist', page: '2' } });
        expect(screen.getByRole('searchbox')).toHaveValue('an');
        expect(screen.getByRole('combobox', { name: 'Role' })).toHaveValue('artist');
        expect(screen.getByText('51 in all, page 2 of 3')).toBeInTheDocument();

        press('Next');
        expect(address()).toBe('/admin/users?q=an&role=artist&page=3&other=1');
        await waitFor(() => expect(screen.getByRole('button', { name: 'Previous' })).toBeEnabled());
        fireEvent.change(screen.getByRole('combobox', { name: 'Role' }), { target: { value: '' } });
        expect(address()).toBe('/admin/users?q=an&other=1'); // from the first page again
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: ' bo ' } });
        fireEvent.submit(screen.getByRole('search'));
        expect(address()).toBe('/admin/users?q=bo&other=1');
        await waitFor(() => expect(mockGet).toHaveBeenLastCalledWith('/admin/users', { params: { q: 'bo' } }));
    });

    it('leads back from a page that no longer exists', async () => {
        mockGet.mockResolvedValue(list([], { current_page: 9, last_page: 2, total: 30 }));
        show('/admin/users?page=9');
        expect(await screen.findByText(/Nothing found|None yet/)).toBeInTheDocument();
        press('Previous');
        expect(address()).toBe('/admin/users?page=2');
    });

    it('shows the reason instead of an old list when the server refuses', async () => {
        mockGet.mockResolvedValueOnce(list([ANA])).mockRejectedValue(refused(422, { message: 'role must be one of: buyer.' }));
        show('/admin/users');
        await screen.findByText('Ana');
        fireEvent.change(screen.getByRole('combobox', { name: 'Role' }), { target: { value: 'admin' } });
        expect(await screen.findByRole('alert')).toHaveTextContent('role must be one of: buyer.');
        expect(screen.queryByText('Ana')).not.toBeInTheDocument();
    });

    it('keeps the list and what was written in it when it cannot be read again', async () => {
        const mismatch = { id: 6, check_type: 'payment', stripe_transaction_id: 'txn_1', delta_cents: 1, resolution_status: 'open', created_at: DATE };
        mockGet.mockResolvedValue(list([mismatch]));
        show('/admin/mismatches');
        fireEvent.click(await screen.findByRole('button', { name: 'Resolve: Difference 6' }));
        fireEvent.change(screen.getByRole('textbox', { name: 'What was the reason' }), { target: { value: 'A fee' } });
        mockGet.mockRejectedValue(new Error('offline'));
        press('Investigate: Difference 6'); // reads the list again
        expect(await screen.findByText('The list could not be read again, so it may be out of date.')).toBeInTheDocument();
        expect(screen.getByRole('textbox', { name: 'What was the reason' })).toHaveValue('A fee');
    });

    it('a role is changed only after the question, and never the own one', async () => {
        mockGet.mockResolvedValue(list([ANA, { ...ANA, id: 1, name: 'Boss', role: 'admin' }]));
        show('/admin/users');
        await screen.findByText('Ana');
        press('Details of number 1');
        expect(screen.getByText('Nobody can change their own role.')).toBeInTheDocument();
        expect(screen.queryByRole('combobox', { name: 'New role' })).not.toBeInTheDocument();

        press('Details of number 7');
        expect(screen.getByRole('button', { name: 'Change role: Ana' })).toBeDisabled();
        fireEvent.change(screen.getByRole('combobox', { name: 'New role' }), { target: { value: 'admin' } });
        press('Change role: Ana');
        expect(screen.getByText(/Ana is now "Artist" and becomes "Admin". An administrator can change everything/)).toBeInTheDocument();
        fireEvent.change(screen.getByRole('combobox', { name: 'New role' }), { target: { value: 'curator' } }); // the question was about another role
        expect(screen.queryByRole('form', { name: 'Change role: Ana' })).not.toBeInTheDocument();
        press('Change role: Ana');
        expect(mockPatch).not.toHaveBeenCalled();
        fireEvent.click(form('Change role: Ana').getByRole('button', { name: 'Change role' }));
        await waitFor(() => expect(mockPatch.mock.calls).toEqual([['/admin/users/7', { role: 'curator', current_role: 'artist' }]]));
    });
});

describe('what can be done with a row', () => {
    const ARTWORK = { id: 3, title: 'Sea', slug: 'sea' };
    const EVIDENCE = { id: 5, type: 'certificate', issuer: 'Museum', issued_at: '2020-05-01T00:00:00Z', document_path: 'private/a.pdf', notes: null, verification_status: 'pending', visibility: 'restricted', created_at: DATE, artwork: ARTWORK };

    it('evidence is verified first, and shown to everybody or hidden afterwards', async () => {
        mockGet.mockResolvedValue(list([EVIDENCE]));
        show('/admin/evidence');
        await screen.findByText('Sea');
        press('Details of number 5');
        expect(screen.getByText('private/a.pdf')).toBeInTheDocument();
        expect(screen.getByText('1 May 2020')).toBeInTheDocument();
        expect(screen.queryByText('Notes')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Show to everybody/ })).not.toBeInTheDocument();

        press('Verify: Certificate of Sea');
        expect(screen.getByRole('form', { name: 'Verify: Certificate of Sea' })).toHaveFocus();
        expect(screen.getByRole('form', { name: 'Verify: Certificate of Sea' })).toHaveAccessibleDescription(/Only the staff will see/);
        press('Cancel');
        expect(screen.getByRole('button', { name: 'Verify: Certificate of Sea' })).toHaveFocus();
        press('Verify: Certificate of Sea');
        mockGet.mockResolvedValue(list([{ ...EVIDENCE, verification_status: 'verified' }]));
        fireEvent.click(form('Verify: Certificate of Sea').getByRole('button', { name: 'Verify' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Show to everybody: Certificate of Sea' }));
        expect(mockPost.mock.calls).toEqual([['/admin/artwork-evidence/5/review', { status: 'verified' }]]);
        mockGet.mockResolvedValue(list([{ ...EVIDENCE, verification_status: 'verified', visibility: 'public' }]));
        fireEvent.click(form('Show to everybody: Certificate of Sea').getByRole('button', { name: 'Show to everybody' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Hide: Certificate of Sea' }));
        fireEvent.click(form('Hide: Certificate of Sea').getByRole('button', { name: 'Hide' }));
        await waitFor(() => expect(mockPatch.mock.calls).toEqual([['/admin/artwork-evidence/5', { visibility: 'public' }], ['/admin/artwork-evidence/5', { visibility: 'restricted' }]]));
    });

    it('sensitive evidence has no button that shows it to everybody', async () => {
        mockGet.mockResolvedValue(list([{ ...EVIDENCE, verification_status: 'verified', visibility: 'sensitive' }]));
        show('/admin/evidence');
        expect(await screen.findByText('Sea')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /of Sea/ })).not.toBeInTheDocument();
    });

    it('a dispute is taken over, and finished only with a text', async () => {
        const dispute = { id: 9, type: 'other', status: 'open', description: 'It is broken', resolution: null, resolved_at: null, created_at: DATE, opened_by: { id: 7, name: 'Ana' }, assigned_to: null, art_lot_id: null, auction_item_id: 4, sell_now_offer_id: null, ownership_transfer_id: null };
        mockGet.mockResolvedValue(list([dispute, { ...dispute, id: 10, status: 'dismissed' }]));
        show('/admin/disputes');
        const take = await screen.findByRole('button', { name: 'Assign to me: Dispute 9' });
        expect(screen.queryByRole('button', { name: /Dispute 10/ })).not.toBeInTheDocument();
        mockGet.mockResolvedValue(list([{ ...dispute, status: 'under_review', assigned_to: { id: 1, name: 'Boss' } }]));
        fireEvent.click(take);
        await waitFor(() => expect(screen.queryByRole('button', { name: 'Assign to me: Dispute 9' })).not.toBeInTheDocument());
        expect(mockPost).toHaveBeenLastCalledWith('/disputes/9/assign', { user_id: 1 });

        press('Dismiss: Dispute 9');
        const send = form('Dismiss: Dispute 9').getByRole('button', { name: 'Dismiss' });
        expect(send).toBeDisabled();
        fireEvent.change(screen.getByRole('textbox', { name: /^Why it is dismissed/ }), { target: { value: ' No damage. ' } });
        mockPost.mockRejectedValue(refused(422, { message: 'The dispute is already resolved.' })); // a colleague was faster
        mockGet.mockResolvedValue(list([{ ...dispute, status: 'resolved' }]));
        fireEvent.click(send);
        expect(await screen.findByRole('alert')).toHaveTextContent('The dispute is already resolved.');
        expect(mockPost).toHaveBeenLastCalledWith('/disputes/9/resolve', { outcome: 'dismissed', resolution: 'No damage.' });
        expect(screen.getByRole('textbox', { name: /^Why it is dismissed/ })).toHaveValue(' No damage. '); // not lost
        press('Show how it is now');
        expect(await screen.findByText('Resolved', { selector: 'span' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Dispute 9/ })).not.toBeInTheDocument();
    });

    it('a sale that nobody paid ends after a question', async () => {
        const lot = { id: 4, status: 'sold', sale_mode: 'sell_now', currency: 'EUR', created_at: DATE, artwork: { ...ARTWORK, artist: { id: 7, name: 'Ana' } }, gallery: null, seller: { id: 7, name: 'Ana' }, starting_bid_cents: null, reserve_price_cents: null, buy_now_price_cents: 5000, estimate_low_cents: null, estimate_high_cents: null, auction: null, unpaid: true, to_return: null };
        mockGet.mockResolvedValue(list([lot, { ...lot, id: 5, unpaid: false }]));
        show('/admin/lots');
        await waitFor(() => expect(screen.getAllByRole('button', { name: 'End the unpaid sale: Sea' })).toHaveLength(1));
        press('End the unpaid sale: Sea');
        expect(mockPost).not.toHaveBeenCalled();
        fireEvent.click(form('End the unpaid sale: Sea').getByRole('button', { name: 'End the unpaid sale' }));
        await waitFor(() => expect(mockPost.mock.calls).toEqual([['/art-lots/4/end-unpaid-sale']]));
    });

    it('a work that came back after a refund returns to its seller', async () => {
        const lot = { id: 4, status: 'sold', sale_mode: 'sell_now', currency: 'EUR', created_at: DATE, artwork: { ...ARTWORK, artist: { id: 7, name: 'Ana' } }, gallery: null, seller: { id: 7, name: 'Ana' }, starting_bid_cents: null, reserve_price_cents: null, buy_now_price_cents: 5000, estimate_low_cents: null, estimate_high_cents: null, auction: null, unpaid: false, to_return: 31 };
        mockGet.mockResolvedValue(list([lot, { ...lot, id: 5, to_return: null }]));
        show('/admin/lots');
        await waitFor(() => expect(screen.getAllByRole('button', { name: 'The work came back: Sea' })).toHaveLength(1));
        press('The work came back: Sea');
        fireEvent.change(screen.getByRole('textbox', { name: /What happened/ }), { target: { value: 'Damaged' } });
        fireEvent.click(form('The work came back: Sea').getByRole('button', { name: 'The work came back' }));
        await waitFor(() => expect(mockPost.mock.calls).toEqual([['/ownership-transfers/31/return', { reason: 'Damaged' }]]));
    });

    it('a draft consignment is approved', async () => {
        const row = { id: 2, status: 'draft', commission_bps: 1250, starts_at: null, ends_at: null, notes: null, created_at: DATE, artwork: ARTWORK, gallery: null, owner: { id: 7, name: 'Ana' }, consignor: { id: 7, name: 'Ana' } };
        mockGet.mockResolvedValue(list([row, { ...row, id: 3, status: 'active' }]));
        show('/admin/consignments');
        await waitFor(() => expect(screen.getAllByRole('button', { name: 'Approve: Sea' })).toHaveLength(1));
        expect(screen.getAllByText('12.5%')).toHaveLength(2);
        press('Approve: Sea');
        fireEvent.click(form('Approve: Sea').getByRole('button', { name: 'Approve' }));
        await waitFor(() => expect(mockPost.mock.calls).toEqual([['/consignments/2/approve']]));
    });

    it('a difference with Stripe is resolved with its reason, and suppressed after a question', async () => {
        const row = { id: 6, check_type: 'payment', stripe_transaction_id: 'txn_1', internal_reference: null, description: null, stripe_amount_cents: 0, internal_amount_cents: null, delta_cents: -123450, resolution_status: 'open', resolution_notes: null, resolved_at: null, created_at: DATE };
        mockGet.mockResolvedValue(list([row]));
        show('/admin/mismatches');
        expect(await screen.findByText('-1,234.50')).toBeInTheDocument();
        press('Details of number 6');
        expect(screen.getByText('0.00')).toBeInTheDocument(); // zero is an amount, a missing one is left out
        expect(screen.queryByText('Amount here')).not.toBeInTheDocument();
        press('Investigate: Difference 6');
        await waitFor(() => expect(mockPatch).toHaveBeenLastCalledWith('/admin/reconciliation-mismatches/6', { resolution_status: 'investigating' }));
        await waitFor(() => expect(screen.getByRole('button', { name: 'Investigate: Difference 6' })).toBeEnabled());
        press('Resolve: Difference 6');
        fireEvent.change(screen.getByRole('textbox', { name: 'What was the reason' }), { target: { value: 'A fee' } });
        fireEvent.click(form('Resolve: Difference 6').getByRole('button', { name: 'Resolve' }));
        await waitFor(() => expect(mockPatch).toHaveBeenLastCalledWith('/admin/reconciliation-mismatches/6', { resolution_status: 'resolved', resolution_notes: 'A fee' }));
        await waitFor(() => expect(screen.queryByRole('form')).not.toBeInTheDocument());
        press('Suppress: Difference 6');
        expect(mockPatch).toHaveBeenCalledTimes(2);
        fireEvent.click(form('Suppress: Difference 6').getByRole('button', { name: 'Suppress' }));
        await waitFor(() => expect(mockPatch).toHaveBeenLastCalledWith('/admin/reconciliation-mismatches/6', { resolution_status: 'suppressed' }));
    });

    it('a failed transfer without a mark in Stripe is tried again only after the question', async () => {
        const row = { id: 4, settlement_line_id: 8, stripe_account_id: 'acct_ana', amount_cents: 45_000, currency: 'EUR', status: 'failed', attempt: 2, last_error: 'No account', next_attempt_at: null, dispatched_at: null, created_at: DATE, stripe_transfer_id: null, external_ref: null };
        mockGet.mockResolvedValue(list([row, { ...row, id: 5, external_ref: 'to-5' }, { ...row, id: 6, status: 'dispatched' }]));
        show('/admin/transfers');
        expect(await screen.findAllByText('€450.00')).toHaveLength(3);
        expect(screen.queryByRole('button', { name: 'Try again: Transfer 6' })).not.toBeInTheDocument();
        press('Try again: Transfer 5');
        await waitFor(() => expect(mockPost.mock.calls).toEqual([['/ops/transfer-outbox/5/retry', {}]]));
        press('Try again: Transfer 4');
        expect(screen.getByText(/Look in Stripe first/)).toBeInTheDocument();
        expect(mockPost).toHaveBeenCalledTimes(1);
        fireEvent.click(form('Try again: Transfer 4').getByRole('button', { name: 'Try again' }));
        await waitFor(() => expect(mockPost).toHaveBeenLastCalledWith('/ops/transfer-outbox/4/retry', { no_transfer_at_stripe: true }));
    });
});
