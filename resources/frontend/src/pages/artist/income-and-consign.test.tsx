/** What an artist earned, and the form that gives a work to a gallery. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@/context/AuthContext';
import ConsignPage from './ConsignPage';
import IncomePage from './IncomePage';

const { mockGet, mockPost } = vi.hoisted(() => ({ mockGet: vi.fn(), mockPost: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/api')>(), api: { get: mockGet, post: mockPost } }));

const Address = () => <output data-testid="address">{useLocation().pathname}</output>;
const ANA = { id: 1, name: 'Ana', email: 'a@test.com', role: 'artist' };
const show = (path: string, user: object | null = ANA) => render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AuthContext.Provider value={{ user: user as never, loading: false, refresh: async () => {} }}>
            <MemoryRouter initialEntries={[path]}>
                <Routes>
                    <Route path="dashboard/income" element={<IncomePage />} />
                    <Route path="dashboard/artworks/:slug/consign" element={<ConsignPage />} />
                    <Route path="*" element={null} />
                </Routes>
                <Address />
            </MemoryRouter>
        </AuthContext.Provider>
    </QueryClientProvider>,
);
const meta = (total: number, last_page = 1) => ({ current_page: 1, last_page, per_page: 25, total });
beforeEach(() => { vi.resetAllMocks(); });

describe('my income', () => {
    const SHARE = {
        id: 1, amount_cents: 4500, refunded_cents: 0, currency: 'EUR', status: 'pending', stripe_transfer_id: null,
        subject: { type: 'artwork', title: 'Sea', slug: 'sea' }, settlement: { gross_cents: 10_000, created_at: '2027-01-01T10:00:00Z' },
    };
    const answer = (data: object[], summary: object[] = []) => mockGet.mockResolvedValue({ data: { data, summary, meta: meta(data.length) } });

    it('adds up each currency, and says of each sale what it was and where the share is', async () => {
        answer([
            SHARE, { ...SHARE, id: 2, status: 'transferred', subject: { type: 'book', title: 'Rivers', slug: 'rivers' } }, { ...SHARE, id: 3, status: 'canceled', refunded_cents: 4500 },
            { ...SHARE, id: 4, status: 'reversal_pending', refunded_cents: 450, subject: null }, { ...SHARE, id: 5, status: 'reversal_pending', refunded_cents: 450, stripe_transfer_id: 'tr_1' },
        ], [{ currency: 'EUR', settlement_count: 5, allocated_cents: 22_500, pending_cents: 8550, transferred_cents: 8550, reversed_cents: 5400 }, { currency: 'USD', settlement_count: 1, allocated_cents: 100, pending_cents: 100, transferred_cents: 0, reversed_cents: 0 }]);
        show('/dashboard/income');
        const euro = within(await screen.findByRole('region', { name: 'All sales in EUR' }));
        for (const text of ['5 sales in EUR', '€225.00', '€54.00']) expect(euro.getByText(text)).toBeInTheDocument();
        expect(screen.getByText('One sale in USD')).toBeInTheDocument();
        const rows = screen.getAllByRole('listitem').map((row) => row.textContent);
        expect(rows).toEqual([
            expect.stringMatching(/^Sea1 Jan 2027Sold for €100\.00\. Your share: €45\.00\.Not paid out yet\.$/), expect.stringMatching(/^Rivers.*Paid out\.$/), expect.stringMatching(/The payment was given back to the buyer\.$/),
            expect.stringMatching(/^A sale.*€4\.50 of your share went back to the buyer\.Not paid out yet\.$/), expect.stringMatching(/Paid out\.$/),
        ]);
        expect(screen.getByRole('link', { name: 'Rivers' })).toHaveAttribute('href', '/library/rivers');
        expect(screen.getByText(/The line says when it has been paid out/)).toBeInTheDocument();
    });

    it('has words for nothing, for an error and for somebody who is not signed in', async () => {
        answer([]);
        show('/dashboard/income');
        expect(await screen.findByText('No income yet')).toBeInTheDocument();
        mockGet.mockRejectedValue(new Error('offline'));
        show('/dashboard/income');
        expect(await screen.findByRole('alert')).toHaveTextContent('Your income could not be loaded.');
        mockGet.mockClear();
        show('/dashboard/income', null);
        expect(screen.getByRole('link', { name: 'Sign in' })).toBeInTheDocument();
        expect(mockGet).not.toHaveBeenCalled();
    });
});

describe('giving a work to a gallery', () => {
    const open = async () => { show('/dashboard/artworks/sea/consign'); await screen.findByRole('heading', { name: 'Give “Sea” to a gallery' }); };
    const write = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    const send = () => fireEvent.click(screen.getByRole('button', { name: 'Send to the gallery' }));
    beforeEach(() => {
        mockGet.mockImplementation(async (url: string, config?: { params: { page: number } }) => {
            if (url === '/artworks/sea') return { data: { id: 3, title: 'Sea', slug: 'sea', status: 'listed' } };
            if (url === '/galleries') return { data: { data: [{ id: config!.params.page, name: `House ${config!.params.page}` }], meta: meta(2, 2) } };
            throw new Error(`Unexpected ${url}`);
        });
        mockPost.mockResolvedValue({ data: {} });
    });

    it('sends whole hundredths of a percent, and opens the consignments', async () => {
        await open();
        write(/^Gallery/, '2'); write(/^Commission/, '16,15'); write(/^First day/, '2037-02-01'); write(/^Last day/, '2037-03-01'); write(/^Notes/, ' Fragile ');
        send();
        await waitFor(() => expect(screen.getByTestId('address')).toHaveTextContent('/gallery/consignments'));
        expect(mockPost.mock.calls).toEqual([['/consignments', { artwork_id: 3, gallery_id: 2, commission_bps: 1615, notes: 'Fragile', starts_at: '2037-02-01', ends_at: '2037-03-01T23:59:59Z' }]]);
    });

    it('refuses a commission and dates that make no sense, and keeps the form when the server refuses', async () => {
        await open();
        write(/^Gallery/, '1');
        for (const wrong of ['101', '12.345', 'ten']) { write(/^Commission/, wrong); send(); expect(screen.getByRole('alert')).toHaveTextContent('a number from 0 to 100'); }
        write(/^Commission/, '0'); write(/^First day/, '2037-03-02'); write(/^Last day/, '2037-03-01'); send();
        expect(screen.getByRole('alert')).toHaveTextContent('before the first day');
        expect(mockPost).not.toHaveBeenCalled();
        mockPost.mockRejectedValue(Object.assign(new Error('x'), { isAxiosError: true, response: { status: 422, data: { message: 'This gallery does not work with us at the moment.' } } }));
        write(/^First day/, ''); write(/^Last day/, ''); send();
        expect(await screen.findByText('This gallery does not work with us at the moment.')).toBeInTheDocument();
        expect(mockPost).toHaveBeenCalledWith('/consignments', { artwork_id: 3, gallery_id: 1, commission_bps: 0, notes: null, starts_at: null, ends_at: null });
        expect(screen.getByLabelText(/^Commission/)).toHaveValue('0');
    });

    it('needs somebody who is signed in', () => {
        show('/dashboard/artworks/sea/consign', null);
        expect(screen.getByRole('link', { name: 'Sign in' })).toBeInTheDocument();
        expect(mockGet).not.toHaveBeenCalled();
    });
});
