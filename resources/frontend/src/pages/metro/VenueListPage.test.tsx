/**
 * Integration tests for VenueListPage (ArtMetro venues).
 *
 * HTTP mocked via vi.mock('@/lib/api').
 * Tests cover: loading, empty state, venue card link/name/city/address/
 * description, status badges (Open/Closed), multiple venues.
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import VenueListPage from './VenueListPage';

// ── Fake API ──────────────────────────────────────────────────────────────────

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }));

vi.mock('@/lib/api', async (importOriginal) => {
    const mod = await importOriginal<typeof import('@/lib/api')>();
    return { ...mod, api: { get: mockGet } };
});

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeQueryClient() {
    return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function Wrapper({ children }: { children: React.ReactNode }) {
    return (
        <MemoryRouter>
            <QueryClientProvider client={makeQueryClient()}>
                {children}
            </QueryClientProvider>
        </MemoryRouter>
    );
}

function makeVenue(overrides: Record<string, unknown> = {}) {
    return {
        id: 1,
        name: 'Национална галерия',
        slug: 'natsionalna-galeriya',
        address: 'пл. „Александър Батенберг" 1',
        city: 'София',
        description: 'Главната художествена галерия на България.',
        lat: 42.697,
        lng: 23.332,
        website_url: null,
        status: 'active',
        ...overrides,
    };
}

function makePaginatedResponse(items: unknown[]) {
    return { data: { data: items, meta: { current_page: 1, last_page: 1, per_page: 15, total: items.length } } };
}

const answer = (venues: unknown, routes: object[] = []) =>
    mockGet.mockImplementation(async (url: string) => (url === '/artmetro/routes' ? { data: { routes } } : venues));

beforeEach(() => {
    vi.resetAllMocks();
});

// ── 1. Loading ────────────────────────────────────────────────────────────────

describe('VenueListPage — loading', () => {
    it('shows spinner while data loads', () => {
        mockGet.mockReturnValue(new Promise(() => {}));
        render(<Wrapper><VenueListPage /></Wrapper>);
        expect(screen.getByRole('status')).toBeInTheDocument();
    });
});

// ── 2. Empty state ────────────────────────────────────────────────────────────

describe('VenueListPage — empty state', () => {
    it('shows empty state when no venues', async () => {
        answer(makePaginatedResponse([]));
        render(<Wrapper><VenueListPage /></Wrapper>);
        await waitFor(() => expect(screen.getByText(/no venues yet/i)).toBeInTheDocument());
    });

    it('renders page heading ArtMetro', async () => {
        answer(makePaginatedResponse([]));
        render(<Wrapper><VenueListPage /></Wrapper>);
        await waitFor(() => screen.getByText(/no venues yet/i));
        expect(screen.getByRole('heading', { name: /artmetro/i })).toBeInTheDocument();
    });
});

// ── 3. Venue cards ────────────────────────────────────────────────────────────

describe('VenueListPage — venue cards', () => {
    it('renders venue name as a link to /metro/:slug', async () => {
        answer(makePaginatedResponse([makeVenue()]));
        render(<Wrapper><VenueListPage /></Wrapper>);
        await waitFor(() => screen.getByText('Национална галерия'));
        const link = screen.getByRole('link', { name: /национална галерия/i });
        expect(link).toHaveAttribute('href', '/metro/natsionalna-galeriya');
    });

    it('shows city', async () => {
        answer(makePaginatedResponse([makeVenue()]));
        render(<Wrapper><VenueListPage /></Wrapper>);
        await waitFor(() => screen.getByText('Национална галерия'));
        expect(screen.getByText('София')).toBeInTheDocument();
    });

    it('shows address', async () => {
        answer(makePaginatedResponse([makeVenue()]));
        render(<Wrapper><VenueListPage /></Wrapper>);
        await waitFor(() => screen.getByText('Национална галерия'));
        expect(screen.getByText(/батенберг/i)).toBeInTheDocument();
    });

    it('shows description', async () => {
        answer(makePaginatedResponse([makeVenue()]));
        render(<Wrapper><VenueListPage /></Wrapper>);
        await waitFor(() => screen.getByText('Национална галерия'));
        expect(screen.getByText(/главната художествена/i)).toBeInTheDocument();
    });

    it('omits city when null', async () => {
        answer(makePaginatedResponse([makeVenue({ city: null })]));
        render(<Wrapper><VenueListPage /></Wrapper>);
        await waitFor(() => screen.getByText('Национална галерия'));
        expect(screen.queryByText('София')).not.toBeInTheDocument();
    });

    it('renders multiple venue cards', async () => {
        answer(makePaginatedResponse([
            makeVenue({ id: 1, name: 'Галерия едно', slug: 'g1' }),
            makeVenue({ id: 2, name: 'Галерия две',  slug: 'g2' }),
        ]));
        render(<Wrapper><VenueListPage /></Wrapper>);
        await waitFor(() => screen.getByText('Галерия едно'));
        expect(screen.getByText('Галерия две')).toBeInTheDocument();
    });
});

// ── 4. Status badges ──────────────────────────────────────────────────────────

describe('VenueListPage — status badges', () => {
    it('shows Open badge for active venue', async () => {
        answer(makePaginatedResponse([makeVenue({ status: 'active' })]));
        render(<Wrapper><VenueListPage /></Wrapper>);
        await waitFor(() => screen.getByText('Национална галерия'));
        expect(screen.getByText('Open')).toBeInTheDocument();
    });

    it('shows Closed badge for inactive venue', async () => {
        answer(makePaginatedResponse([makeVenue({ status: 'inactive' })]));
        render(<Wrapper><VenueListPage /></Wrapper>);
        await waitFor(() => screen.getByText('Национална галерия'));
        expect(screen.getByText('Closed')).toBeInTheDocument();
    });
});

// ── 5. Routes, pages and errors ───────────────────────────────────────────────

describe('VenueListPage — routes, pages and errors', () => {
    it('shows the city routes, and nothing about them when there are none', async () => {
        const route = { id: 4, title: 'Old town', slug: 'old-town', difficulty: 'easy', walking_distance_km: '3.50', accessible: true, stops_count: 2 };
        answer(makePaginatedResponse([makeVenue()]), [route]);
        const { unmount } = render(<Wrapper><VenueListPage /></Wrapper>);
        expect(await screen.findByRole('link', { name: 'Old town' })).toHaveAttribute('href', '/metro/routes/4');
        expect(screen.getByText('Easy, 3.5 km, suitable for wheelchairs, 2 stops')).toBeInTheDocument();
        unmount();
        answer(makePaginatedResponse([makeVenue()]));
        render(<Wrapper><VenueListPage /></Wrapper>);
        await screen.findByText('Национална галерия');
        expect(screen.queryByRole('region', { name: 'City routes' })).not.toBeInTheDocument();
    });

    it('goes to the next page, and says what could not be loaded', async () => {
        const first = makePaginatedResponse([makeVenue()]);
        first.data.meta.last_page = 2;
        answer(first);
        render(<Wrapper><VenueListPage /></Wrapper>);
        const next = await screen.findByRole('button', { name: 'Next' });
        mockGet.mockRejectedValue(new Error('offline'));
        fireEvent.click(next);
        expect(await screen.findByRole('alert')).toHaveTextContent('The venues could not be loaded.');
        expect(mockGet).toHaveBeenLastCalledWith('/venues', { params: { page: 2 } });
    });
});
