import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ReportProblem from '@/components/ReportProblem';
import { AuthContext } from '@/context/AuthContext';
import type { AuthUser } from '@/lib/auth';
import ReportsPage from './ReportsPage';

const { mockGet, mockPost } = vi.hoisted(() => ({ mockGet: vi.fn(), mockPost: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/api')>(), api: { get: mockGet, post: mockPost } }));

const ANA: AuthUser = { id: 1, name: 'Ana', email: 'a@test.com', role: 'buyer' };
const show = (page: ReactNode, user: AuthUser | null = ANA) => render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AuthContext.Provider value={{ user, loading: false, refresh: async () => {} }}><MemoryRouter>{page}</MemoryRouter></AuthContext.Provider>
    </QueryClientProvider>,
);
const REPORT = { id: 4, type: 'other', status: 'open', description: 'The frame is broken', resolution: null, created_at: '2027-01-02T10:00:00Z', resolved_at: null, artwork: { id: 1, title: 'Sea', slug: 'sea' } };
const list = (data: object[]) => ({ data: { data, meta: { current_page: 1, last_page: 1, per_page: 20, total: data.length } } });

beforeEach(() => vi.resetAllMocks());

describe('ReportsPage', () => {
    it('shows what was reported and the answer, also when the work is gone', async () => {
        mockGet.mockResolvedValue(list([REPORT, { ...REPORT, id: 5, status: 'resolved', resolution: 'We send a new one', artwork: null }]));
        show(<ReportsPage />);
        expect(await screen.findByRole('link', { name: 'Sea' })).toHaveAttribute('href', '/artworks/sea');
        expect(mockGet).toHaveBeenCalledWith('/disputes', { params: { page: 1, mine: 1 } });
        for (const text of ['Sent', 'Report 5', 'Solved', 'We send a new one']) expect(screen.getByText(text)).toBeInTheDocument();
    });

    it('asks a visitor to sign in, and says when there is nothing', async () => {
        show(<ReportsPage />, null);
        expect(screen.getByRole('link', { name: 'Sign in' })).toBeInTheDocument();
        expect(mockGet).not.toHaveBeenCalled();
        cleanup();
        mockGet.mockResolvedValue(list([]));
        show(<ReportsPage />);
        expect(await screen.findByText('Nothing reported')).toBeInTheDocument();
    });
});

describe('ReportProblem', () => {
    const fill = () => {
        fireEvent.click(screen.getByRole('button', { name: 'Report a problem: Sea' }));
        fireEvent.change(screen.getByLabelText('What is wrong?'), { target: { value: 'damage_after_delivery' } });
        fireEvent.change(screen.getByLabelText('What happened?'), { target: { value: ' Torn ' } });
        fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    };

    it('sends the report once and says where the answer comes', async () => {
        mockPost.mockResolvedValue({ data: {} });
        show(<ReportProblem as="buyer" title="Sea" about={{ auction_item_id: 5 }} />);
        fill();
        expect(await screen.findByRole('link', { name: 'My reports' })).toHaveAttribute('href', '/reports');
        expect(mockPost.mock.calls).toEqual([['/disputes', { auction_item_id: 5, type: 'damage_after_delivery', description: 'Torn' }]]);
        expect(screen.getByRole('status')).toHaveFocus();
    });

    it('keeps the text when it was not sent', async () => {
        mockPost.mockRejectedValue(new Error('offline'));
        show(<ReportProblem as="buyer" title="Sea" about={{ auction_item_id: 5 }} />);
        fill();
        await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('No answer from the server'));
        expect(screen.getByLabelText('What happened?')).toHaveValue(' Torn ');
    });

    it('a seller is not asked about the state of the work', () => {
        show(<ReportProblem as="seller" title="Sea" about={{ art_lot_id: 5 }} />);
        fireEvent.click(screen.getByRole('button', { name: 'Report a problem: Sea' }));
        expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Choose', 'Something is wrong with the payment', 'Something else']);
    });
});
