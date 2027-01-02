import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import { AxiosError } from 'axios';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ArtistListPage from '@/pages/ArtistListPage';
import GalleryListPage from './GalleryListPage';
import GalleryPage from './GalleryPage';
import RoutePage from './RoutePage';

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/api')>(), api: { get: mockGet } }));

const show = (address: string) => render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter initialEntries={[address]}>
            <Routes>
                <Route path="artists" element={<ArtistListPage />} />
                <Route path="galleries" element={<GalleryListPage />} />
                <Route path="galleries/:slug" element={<GalleryPage />} />
                <Route path="metro/routes/:id" element={<RoutePage />} />
            </Routes>
        </MemoryRouter>
    </QueryClientProvider>,
);
const list = (data: object[]) => ({ data: { data, meta: { current_page: 1, last_page: 1, per_page: 20, total: data.length } } });
const refusal = (status: number) => new AxiosError('x', undefined, undefined, undefined, { status, data: { message: 'x' } } as never);

beforeEach(() => vi.resetAllMocks());

describe.each([
    ['/artists', { id: 1, display_name: 'Ana', slug: 'ana', bio: null }, 'Ana', '/artists/ana', 'No artists yet'],
    ['/galleries', { id: 1, name: 'House', slug: 'house', type: 'private' }, 'House', '/galleries/house', 'No galleries yet'],
])('the list %s', (address, row, name, link, empty) => {
    it('links to each page, and says when there is nothing or no answer', async () => {
        mockGet.mockResolvedValue(list([row]));
        show(address);
        expect(await screen.findByRole('link', { name })).toHaveAttribute('href', link);
        expect(mockGet).toHaveBeenCalledWith(address, { params: { page: 1 } });
        cleanup();
        mockGet.mockResolvedValue(list([]));
        show(address);
        expect(await screen.findByText(empty)).toBeInTheDocument();
        cleanup();
        mockGet.mockRejectedValue(new Error('offline'));
        show(address);
        expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    });
});

describe('RoutePage', () => {
    it('shows the stops in the order of the walk, each with its venue', async () => {
        const stop = (id: number, name: string, notes: string | null) => ({ sort_order: 1, notes, venue: { id, name, slug: `v${id}`, type: 'state', locality: 'Sofia' } });
        mockGet.mockResolvedValue({ data: { route: { id: 4, title: 'Old town', slug: 'old', difficulty: 'moderate', walking_distance_km: null, accessible: false, description: 'A walk', stops: [stop(9, 'Hall', 'Start here'), stop(2, 'House', null)] } } });
        show('/metro/routes/4');
        expect(await screen.findByRole('heading', { name: 'Old town' })).toBeInTheDocument();
        expect(mockGet).toHaveBeenCalledWith('/artmetro/routes/4');
        expect(within(screen.getByRole('list')).getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])).toEqual([['Hall', '/metro/v9'], ['House', '/metro/v2']]);
        for (const text of ['Moderate', 'Start here']) expect(screen.getByText(text)).toBeInTheDocument();
    });

    it.each([['4', 404, 'Route not found.'], ['old-town', 400, 'Route not found.'], ['4', 500, 'This route could not be loaded. Please try again.']])('/metro/routes/%s with the answer %i', async (id, status, text) => {
        mockGet.mockRejectedValue(refusal(status));
        show(`/metro/routes/${id}`);
        expect(await screen.findByText(text)).toBeInTheDocument();
    });
});

describe('GalleryPage', () => {
    it('shows the venue, what is for sale, who works there and no exhibition that is over', async () => {
        const today = new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString();
        const exhibition = { id: 1, title: 'Last day', slug: 'a', starts_at: '2020-01-01T00:00:00Z', ends_at: today };
        mockGet.mockResolvedValue({ data: {
            gallery: { id: 3, name: 'House', slug: 'house', type: 'private', website: 'https://house.example/', contact_email: 'hi@house.example', venue: { id: 9, name: 'Hall', slug: 'hall', address: 'Square 1' } },
            active_lots: [{ id: 5, buy_now_price_cents: 12345, currency: 'EUR', artwork: { id: 1, title: 'Sea', slug: 'sea' } }, { id: 6, buy_now_price_cents: null, currency: 'EUR', artwork: { id: 2, title: 'Stone', slug: 'stone' } }],
            exhibitions: [exhibition, { ...exhibition, id: 2, title: 'Over', ends_at: '2020-02-01T00:00:00Z' }],
            staff: [{ id: 1, role: 'owner', user: { id: 4, name: 'Ana' } }],
        } });
        show('/galleries/house');
        expect(await screen.findByRole('link', { name: 'Hall' })).toHaveAttribute('href', '/metro/hall');
        expect(mockGet).toHaveBeenCalledWith('/galleries/house/profile');
        expect(screen.getByRole('link', { name: 'Sea' }).closest('li')).toHaveTextContent('Sea€123.45');
        expect(screen.getByRole('link', { name: 'Stone' }).closest('li')).toHaveTextContent(/^Stone$/);
        expect(screen.getByText('Ana, owner')).toBeInTheDocument();
        expect(screen.getByText('Last day')).toBeInTheDocument();
        expect(screen.queryByText('Over')).not.toBeInTheDocument();
    });

    it('tells a missing gallery from an error', async () => {
        mockGet.mockRejectedValue(refusal(404));
        show('/galleries/none');
        expect(await screen.findByText('Gallery not found.')).toBeInTheDocument();
        cleanup();
        mockGet.mockRejectedValue(refusal(500));
        show('/galleries/none');
        expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    });
});
