import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@/context/AuthContext';
import type { BidLot } from '@/lib/api';
import type { AuthUser } from '@/lib/auth';
import BidsPage from './BidsPage';

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/api')>(), api: { get: mockGet } }));

const LOT: BidLot = {
    id: 5, lot_number: 3, auction: { id: 7, title: 'Winter', slug: 'winter', status: 'live', ends_at: new Date(Date.now() + 864e5).toISOString() },
    artwork: { id: 1, title: 'Sea', slug: 'sea', image_derivatives: null }, currency: 'EUR', amount_cents: 123_450, maximum_cents: null, result: 'leading', reserved: true,
};
const ANA: AuthUser = { id: 1, name: 'Ana', email: 'a@test.com', role: 'artist' };

function show(user: AuthUser | null = ANA) {
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AuthContext.Provider value={{ user, loading: false, refresh: async () => {} }}><MemoryRouter><BidsPage /></MemoryRouter></AuthContext.Provider>
        </QueryClientProvider>,
    );
}
const answer = (...lots: Partial<BidLot>[]) => mockGet.mockResolvedValue({ data: { data: lots.map((lot) => ({ ...LOT, ...lot })), meta: { current_page: 1, last_page: 2, per_page: 20, total: lots.length } } });

beforeEach(() => vi.resetAllMocks());

describe('BidsPage', () => {
    it('asks a visitor to sign in', () => {
        show(null);
        expect(screen.getByRole('link', { name: 'Sign in' })).toBeInTheDocument();
        expect(mockGet).not.toHaveBeenCalled();
    });

    it('shows a lot on which the user leads', async () => {
        answer({ maximum_cents: 200_000 });
        show();
        expect(await screen.findByRole('link', { name: 'Winter' })).toHaveAttribute('href', '/auctions/7');
        expect(screen.getByText('€1,234.50')).toBeInTheDocument();
        expect(screen.getByText('We bid for you up to €2,000.00.')).toBeInTheDocument();
        expect(screen.getByText(/You have the highest bid\. The bidding ends on/)).toBeInTheDocument();
        expect(screen.getByText(/still reserved on your card/)).toBeInTheDocument();
        expect(screen.getByText('1 of 2')).toBeInTheDocument();
    });

    it('says how it ended', async () => {
        answer({ id: 1, result: 'won' }, { id: 2, result: 'lost', reserved: false }, { id: 3, result: 'outbid', auction: { ...LOT.auction, ends_at: new Date(Date.now() - 1000).toISOString() } });
        show();
        expect(await screen.findByRole('link', { name: 'See your won lots' })).toHaveAttribute('href', '/wins');
        expect(screen.getByText('Your bid did not win.')).toBeInTheDocument();
        expect(screen.getByText('No money for this lot is reserved on your card.')).toBeInTheDocument();
        expect(screen.getByText(/The result comes soon/)).toBeInTheDocument();
    });

    it('says that there is nothing, or that it does not know', async () => {
        answer();
        show();
        expect(await screen.findByText('No bids yet')).toBeInTheDocument();
        mockGet.mockRejectedValue(new Error('offline'));
        show();
        expect(await screen.findByRole('alert')).toHaveTextContent('Your bids could not be loaded');
    });
});
