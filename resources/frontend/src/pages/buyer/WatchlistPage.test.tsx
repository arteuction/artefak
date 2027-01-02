import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@/context/AuthContext';
import type { WatchedThing } from '@/lib/api';
import type { AuthUser } from '@/lib/auth';
import WatchlistPage from './WatchlistPage';

const { mockGet, mockDelete } = vi.hoisted(() => ({ mockGet: vi.fn(), mockDelete: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/api')>(), api: { get: mockGet, delete: mockDelete } }));

const SEA: WatchedThing = { id: 1, subject_type: 'artwork', subject_id: 10, subject: { title: 'Sea', slug: 'sea', status: 'sold', image_derivatives: { thumb: 'a/thumb.webp' } } };
const LOT: WatchedThing = { id: 2, subject_type: 'auction_item', subject_id: 20, subject: { status: 'open', auction: { id: 7, title: 'Winter' }, artwork: { title: 'Hill', slug: 'hill', image_derivatives: null } } };
const GONE: WatchedThing = { id: 3, subject_type: 'artwork', subject_id: 30, subject: null };

function show(user: AuthUser | null = { id: 1, name: 'Ana', email: 'a@test.com', role: 'buyer' }) {
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AuthContext.Provider value={{ user, loading: false, refresh: async () => {} }}><MemoryRouter><WatchlistPage /></MemoryRouter></AuthContext.Provider>
        </QueryClientProvider>,
    );
}
const answer = (...things: WatchedThing[]) => mockGet.mockResolvedValue({ data: { data: things, meta: { current_page: 1, last_page: 1, per_page: 25, total: things.length } } });

beforeEach(() => vi.resetAllMocks());

describe('WatchlistPage', () => {
    it('asks a visitor to sign in', () => {
        show(null);
        expect(screen.getByRole('link', { name: 'Sign in' })).toBeInTheDocument();
        expect(mockGet).not.toHaveBeenCalled();
    });

    it('shows works, lots and what is gone', async () => {
        answer(SEA, LOT, GONE);
        show();
        expect(await screen.findByRole('link', { name: 'Sea' })).toHaveAttribute('href', '/artworks/sea');
        expect(screen.getByText('Sold')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Hill' })).toHaveAttribute('href', '/artworks/hill');
        expect(screen.getByRole('link', { name: 'Winter' })).toHaveAttribute('href', '/auctions/7');
        expect(screen.getByText('This is no longer available.')).toBeInTheDocument();
    });

    it('removes an entry', async () => {
        answer(GONE);
        mockDelete.mockImplementation(async () => { answer(); return {}; });
        show();
        fireEvent.click(await screen.findByRole('button', { name: 'Remove: no longer available' }));
        expect(await screen.findByText('Nothing here yet')).toBeInTheDocument();
        expect(mockDelete).toHaveBeenCalledWith('/watchlist/3');
    });

    it('says when removing or loading fails', async () => {
        answer(SEA);
        mockDelete.mockRejectedValue(new Error('offline'));
        show();
        fireEvent.click(await screen.findByRole('button', { name: 'Remove: Sea' }));
        await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('No answer from the server'));
    });
});
