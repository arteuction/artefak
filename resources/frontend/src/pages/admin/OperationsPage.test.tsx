import { AxiosError, type AxiosResponse } from 'axios';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@/context/AuthContext';
import type { AuthUser } from '@/lib/auth';
import OperationsPage from './OperationsPage';

const { mockGet, mockPost } = vi.hoisted(() => ({ mockGet: vi.fn(), mockPost: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/api')>(), api: { get: mockGet, post: mockPost } }));

const FAILED = { last_error: 'No such destination', attempt: 5, updated_at: '2026-12-30T10:00:00Z' };
const TRANSFER = { ...FAILED, id: 4, amount_cents: 45_000, currency: 'EUR', stripe_account_id: 'acct_ana', stripe_transfer_id: null, external_ref: 'to-4' };
const EVENTS = '/domain-events?status=failed&per_page=50';
const refused = (status: number, data: object) => new AxiosError('refused', undefined, undefined, null, { status, data } as AxiosResponse);

function show(answers: Record<string, unknown[] | Error>, role: AuthUser['role'] | null = 'admin') {
    mockGet.mockImplementation(async (url: string) => {
        const answer = answers[url] ?? [];
        if (answer instanceof Error) throw answer;
        return { data: { data: answer } };
    });
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AuthContext.Provider value={{ user: role && { id: 1, name: 'Ana', email: 'a@test.com', role }, loading: false, refresh: async () => {} }}>
                <MemoryRouter><OperationsPage /></MemoryRouter>
            </AuthContext.Provider>
        </QueryClientProvider>,
    );
}

beforeEach(() => { vi.resetAllMocks(); });
afterEach(() => { onlineManager.setOnline(true); vi.useRealTimers(); });

describe('OperationsPage', () => {
    it.each([['operator', 'Only administrators can open this page.'], [null, 'Sign in']] as const)('asks the server for nothing for %s', (role, text) => {
        show({}, role);
        expect(screen.getByText(text)).toBeInTheDocument();
        expect(mockGet).not.toHaveBeenCalled();
    });

    it('says when all is well', async () => {
        show({});
        expect(await screen.findByText('Nothing needs attention.')).toBeInTheDocument();
        expect(screen.getAllByRole('heading').map((h) => h.textContent)).toEqual(['Operations', 'Needs attention']);
    });

    it('does not say that all is well when the server does not answer', async () => {
        show({ '/ops/alerts': new Error('offline'), '/ops/failed-outbox': new Error('offline') });
        expect(await screen.findByText(/This does not mean that all is well/)).toBeInTheDocument();
        expect(await screen.findByText('Transfers that failed: the list could not be loaded.')).toBeInTheDocument();
        expect(screen.queryByText('Nothing needs attention.')).not.toBeInTheDocument();
    });

    it('does not go on saying that all is well after the connection was lost', async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        show({});
        expect(await screen.findByText('Nothing needs attention.')).toBeInTheDocument();
        onlineManager.setOnline(false);
        mockGet.mockRejectedValue(new Error('offline'));
        await vi.advanceTimersByTimeAsync(61_000);
        expect(await screen.findByText(/This does not mean that all is well/)).toBeInTheDocument();
        expect(screen.queryByText('Nothing needs attention.')).not.toBeInTheDocument();
    });

    it('a transfer that failed again before the list was read can be started once more', async () => {
        const answers = { '/ops/failed-outbox': [TRANSFER] };
        show(answers);
        const button = await screen.findByRole('button', { name: 'Try again: Transfer 4: €450.00' });
        mockPost.mockImplementation(async () => {
            answers['/ops/failed-outbox'] = [{ ...TRANSFER, last_error: 'Still no such destination', updated_at: '2026-12-30T10:05:00Z' }];
            return { data: {} };
        });
        fireEvent.click(button);
        expect(await screen.findByText('Still no such destination')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Try again: Transfer 4: €450.00' })).toBeEnabled();
    });

    it('lists the alerts and the failed work, and starts one thing again', async () => {
        show({
            '/ops/alerts': [{ alert_type: 'transfer_failed', count: 1, message: '1 transfer(s) failed and need a manual review.' }],
            '/ops/failed-outbox': [TRANSFER],
            '/ops/failed-reversals': [{ ...FAILED, id: 6, amount_cents: 1050, currency: 'EUR', stripe_transfer_id: 'tr_1', attempt: 1 }],
            [EVENTS]: [{ ...FAILED, id: 8, event_type: 'bid.outbid', aggregate_type: 'AuctionItem', aggregate_id: 3 }],
        });
        expect(await screen.findByText('1 transfer(s) failed and need a manual review.')).toBeInTheDocument();
        const transfer = within(await screen.findByRole('region', { name: 'Transfers that failed' }));
        expect(transfer.getByText('Transfer 4: €450.00')).toBeInTheDocument();
        expect(transfer.getByText(/To acct_ana. 5 attempts, the last on 30 Dec 2026/)).toBeInTheDocument();
        expect(transfer.getByText('No such destination')).toBeInTheDocument();
        expect(transfer.queryByRole('checkbox')).not.toBeInTheDocument();
        expect(await screen.findByText(/Of the transfer tr_1. 1 attempt,/)).toBeInTheDocument();

        const asked = mockGet.mock.calls.length;
        mockPost.mockResolvedValue({ data: {} });
        fireEvent.click(await screen.findByRole('button', { name: 'Try again: Event 8: bid.outbid' }));
        await waitFor(() => expect(mockGet.mock.calls.length).toBeGreaterThan(asked)); // the lists are read again
        expect(mockPost.mock.calls).toEqual([['/ops/domain-events/8/retry', {}]]);
        expect(screen.getByRole('button', { name: 'Will be tried again' })).toBeDisabled();
    });

    it('a transfer without a mark needs a look in Stripe first', async () => {
        show({ '/ops/failed-outbox': [{ ...TRANSFER, external_ref: null }] });
        const button = await screen.findByRole('button', { name: 'Try again: Transfer 4: €450.00' });
        expect(button).toBeDisabled();
        fireEvent.click(screen.getByRole('checkbox', { name: 'I looked in Stripe, and this transfer was not made.' }));
        mockPost.mockRejectedValue(refused(422, { message: "Row #4 has status 'pending'; only 'failed' rows can be retried." }));
        fireEvent.click(button);
        expect(await screen.findByRole('alert')).toHaveTextContent("Row #4 has status 'pending'");
        expect(mockPost).toHaveBeenCalledWith('/ops/transfer-outbox/4/retry', { no_transfer_at_stripe: true });
        expect(button).toBeEnabled();
    });
});
