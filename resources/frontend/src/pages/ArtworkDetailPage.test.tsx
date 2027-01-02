/**
 * Integration tests for ArtworkDetailPage.
 *
 * HTTP is mocked via vi.mock('@/lib/api'). Auth context is injected via Wrapper.
 * Tests cover: loading, not-found, artwork metadata display, status variants,
 * sell-now offer modal flow, active-offer state, and unauthenticated CTA.
 */

import { AxiosError, type AxiosResponse } from 'axios';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthContext } from '@/context/AuthContext';
import type { AuthUser } from '@/lib/auth';
import ArtworkDetailPage from './ArtworkDetailPage';

// ── Fake API ──────────────────────────────────────────────────────────────────

const { mockGet, mockPost, mockDelete } = vi.hoisted(() => ({
    mockGet: vi.fn(),
    mockPost: vi.fn(),
    mockDelete: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
    const mod = await importOriginal<typeof import('@/lib/api')>();
    return { ...mod, api: { get: mockGet, post: mockPost, delete: mockDelete } };
});

// ── Wrapper ───────────────────────────────────────────────────────────────────

const BUYER: AuthUser = { id: 10, name: 'Buyer', email: 'b@test.com', role: 'buyer' };
const ARTIST: AuthUser = { id: 20, name: 'Artist', email: 'a@test.com', role: 'artist' };

function makeQueryClient() {
    return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function Wrapper({ user = BUYER, slug = 'sunrise-sofia', children }: {
    user?: AuthUser | null;
    slug?: string;
    children: React.ReactNode;
}) {
    return (
        <QueryClientProvider client={makeQueryClient()}>
            <AuthContext.Provider value={{ user, loading: false, refresh: async () => {} }}>
                <MemoryRouter initialEntries={[`/artworks/${slug}`]}>
                    <Routes>
                        <Route path="/artworks/:slug" element={children} />
                        <Route path="/offers" element={<p>The offers page</p>} />
                    </Routes>
                </MemoryRouter>
            </AuthContext.Provider>
        </QueryClientProvider>
    );
}

// ── Fixtures ──────────────────────────────────────────────────────────────────

function makeArtwork(overrides: Record<string, unknown> = {}) {
    return {
        id: 1,
        title: 'Sunrise Over Sofia',
        slug: 'sunrise-sofia',
        status: 'listed',
        medium: 'Oil on canvas',
        dimensions: '80 × 60 cm',
        year_created: 2024,
        is_original: true,
        edition_number: null,
        edition_total: null,
        description: 'A beautiful morning scene.',
        artist: {
            id: 20,
            name: 'Ivan Petrov',
            profile_slug: 'ivan-petrov',
        },
        currency: 'EUR',
        ...overrides,
    };
}

const ACTIVE_LOT = { id: 55, sale_mode: 'sell_now', status: 'active', currency: 'EUR', buy_now_price_cents: null as number | null, buy_now_expires_at: null as string | null, own: false, auction: null as object | null };
const SOLD_LOT   = { ...ACTIVE_LOT, id: 56, status: 'sold' };
const AUCTION    = { id: 7, title: 'Winter', status: 'live', starts_at: '2027-01-01T10:00:00Z', ends_at: '2027-01-09T10:00:00Z', item_status: 'open' };

/** Answers each address, whatever the order of the requests. */
function serve(artwork: Record<string, unknown>, lots: object[] = [], offers: object[] = [], kept: object[] = []) {
    mockGet.mockImplementation(async (url: string) => ({
        data: url.endsWith('/lots') ? { data: lots } : url.endsWith('/sell-now-offers') ? { data: offers } : url === '/watchlist' ? { data: kept, meta: {} } : makeArtwork(artwork),
    }));
}
const refused = (message: string) => new AxiosError('refused', undefined, undefined, null, { status: 422, data: { message } } as AxiosResponse);

// ── Tests ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
    vi.clearAllMocks();
});

// ── 1. Loading and error states ───────────────────────────────────────────────

describe('ArtworkDetailPage — loading and error', () => {
    it('shows a spinner while loading', async () => {
        mockGet.mockReturnValue(new Promise(() => {})); // never resolves
        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        expect(screen.getByRole('status')).toBeInTheDocument(); // Spinner
    });

    it('shows not-found message on API error', async () => {
        mockGet.mockRejectedValue(new Error('Not Found'));
        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        await waitFor(() => expect(screen.getByText(/not found/i)).toBeInTheDocument());
    });
});

// ── 2. Artwork metadata ───────────────────────────────────────────────────────

describe('ArtworkDetailPage — metadata display', () => {
    it('renders title and artist name', async () => {
        mockGet.mockResolvedValue({ data: makeArtwork() });
        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        await waitFor(() => expect(screen.getByRole('heading', { name: 'Sunrise Over Sofia' })).toBeInTheDocument());
        expect(screen.getByText('Ivan Petrov')).toBeInTheDocument();
    });

    it('renders medium, dimensions, year and edition metadata', async () => {
        mockGet.mockResolvedValue({ data: makeArtwork() });
        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Sunrise Over Sofia' }));
        expect(screen.getByText('Oil on canvas')).toBeInTheDocument();
        expect(screen.getByText('80 × 60 cm')).toBeInTheDocument();
        expect(screen.getByText('2024')).toBeInTheDocument();
        expect(screen.getByText('Original')).toBeInTheDocument();
    });

    it('renders description', async () => {
        mockGet.mockResolvedValue({ data: makeArtwork() });
        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Sunrise Over Sofia' }));
        expect(screen.getByText('A beautiful morning scene.')).toBeInTheDocument();
    });

    it('renders artist profile link when profile_slug is set', async () => {
        mockGet.mockResolvedValue({ data: makeArtwork() });
        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Sunrise Over Sofia' }));
        const artistLink = screen.getByRole('link', { name: 'Ivan Petrov' });
        expect(artistLink).toHaveAttribute('href', '/artists/ivan-petrov');
    });

    it('shows edition fraction when artwork is not original', async () => {
        mockGet.mockResolvedValue({
            data: makeArtwork({ is_original: false, edition_number: 3, edition_total: 10 }),
        });
        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Sunrise Over Sofia' }));
        expect(screen.getByText('3 / 10')).toBeInTheDocument();
    });

    it('renders Bulgarian Cyrillic title correctly', async () => {
        mockGet.mockResolvedValue({ data: makeArtwork({ title: 'Изгрев над София' }) });
        render(<Wrapper slug="izgrев-sofia"><ArtworkDetailPage /></Wrapper>);
        await waitFor(() => expect(screen.getByRole('heading', { name: 'Изгрев над София' })).toBeInTheDocument());
    });
});

// ── 3. Status variants ────────────────────────────────────────────────────────

describe('ArtworkDetailPage — status badge variants', () => {
    it('shows "For Sale" badge when listed', async () => {
        serve({ status: 'listed' }, [ACTIVE_LOT]);
        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        expect(await screen.findByText('For Sale')).toBeInTheDocument();
    });

    it('shows "Sold" badge and sold message when sold', async () => {
        mockGet.mockResolvedValue({ data: makeArtwork({ status: 'sold' }) });
        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Sunrise Over Sofia' }));
        expect(screen.getByText('Sold')).toBeInTheDocument();
        expect(screen.getByText(/This artwork has been sold/)).toBeInTheDocument();
    });

    it('shows "In Auction" badge when in_auction', async () => {
        serve({ status: 'in_auction' }, [{ ...ACTIVE_LOT, status: 'scheduled', auction: AUCTION }]);
        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        expect(await screen.findByText('In Auction')).toBeInTheDocument();
    });
});

// ── 4. Make-an-offer CTA ──────────────────────────────────────────────────────

describe('ArtworkDetailPage — offer CTA', () => {
    const offerButton = () => screen.queryByRole('button', { name: /make an offer/i });

    it.each([['buyer', BUYER], ['artist', { ...ARTIST, id: 21 }]])('shows "Make an offer" to a signed-in %s', async (_role, user) => {
        serve({}, [ACTIVE_LOT]);
        render(<Wrapper user={user}><ArtworkDetailPage /></Wrapper>);
        expect(await screen.findByRole('button', { name: /make an offer/i })).toBeInTheDocument();
    });

    it('asks a visitor to sign in, but only when an offer is possible', async () => {
        serve({}, [ACTIVE_LOT]);
        const { unmount } = render(<Wrapper user={null}><ArtworkDetailPage /></Wrapper>);
        expect(await screen.findByRole('link', { name: /sign in/i })).toBeInTheDocument();
        expect(offerButton()).toBeNull();
        expect(screen.queryByRole('button', { name: /^keep/i })).toBeNull();
        unmount();

        serve({}, [SOLD_LOT]);
        render(<Wrapper user={null}><ArtworkDetailPage /></Wrapper>);
        expect(await screen.findByText('This work is not for sale now.')).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: /sign in/i })).toBeNull();
        expect(screen.queryByText('For Sale')).toBeNull();
    });

    it('shows the own active offer, and not that of somebody else', async () => {
        serve({}, [ACTIVE_LOT], [{ id: 1, buyer_id: BUYER.id, status: 'submitted' }]);
        const { unmount } = render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        expect(await screen.findByText(/active offer/i)).toBeInTheDocument();
        expect(offerButton()).toBeNull();
        unmount();

        serve({}, [ACTIVE_LOT], [{ id: 1, buyer_id: 77, status: 'submitted' }]);
        render(<Wrapper user={{ ...BUYER, role: 'admin' }}><ArtworkDetailPage /></Wrapper>);
        await screen.findByRole('button', { name: /make an offer/i });
        await waitFor(() => expect(mockGet).toHaveBeenCalledWith('/art-lots/55/sell-now-offers'));
        expect(screen.queryByText(/active offer/i)).toBeNull();
    });

    it('offers the seller neither an offer nor a purchase', async () => {
        serve({}, [{ ...ACTIVE_LOT, own: true, buy_now_price_cents: 50_000 }]);
        render(<Wrapper user={ARTIST}><ArtworkDetailPage /></Wrapper>);
        expect(await screen.findByText(/You sell this work/)).toBeInTheDocument();
        expect(offerButton()).toBeNull();
        expect(screen.queryByRole('button', { name: /^buy/i })).toBeNull();
    });

    it('says when it is not known whether the work is for sale', async () => {
        mockGet.mockImplementation(async (url: string) => { if (url.endsWith('/lots')) throw new Error('offline'); return { data: makeArtwork() }; });
        render(<Wrapper user={null}><ArtworkDetailPage /></Wrapper>);
        expect(await screen.findByRole('alert')).toHaveTextContent('We could not find out');
        expect(screen.queryByText(/not for sale/i)).toBeNull();
    });
});

describe('ArtworkDetailPage — fixed price', () => {
    const PRICED = { ...ACTIVE_LOT, buy_now_price_cents: 123_450 };

    it('buys after a question and goes to the payment', async () => {
        serve({}, [PRICED]);
        mockPost.mockResolvedValue({ data: { id: 9 } });
        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        fireEvent.click(await screen.findByRole('button', { name: 'Buy for €1,234.50: Sunrise Over Sofia' }));
        expect(mockPost).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', { name: 'Yes, buy it' }));
        expect(await screen.findByText('The offers page')).toBeInTheDocument();
        expect(mockPost.mock.calls).toEqual([['/art-lots/55/purchase-now']]);
    });

    it('shows why the purchase was refused, and Cancel buys nothing', async () => {
        serve({}, [PRICED]);
        mockPost.mockRejectedValue(refused('Please confirm your e-mail address first.'));
        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        fireEvent.click(await screen.findByRole('button', { name: /^Buy for/ }));
        fireEvent.click(screen.getByRole('button', { name: 'Yes, buy it' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Please confirm your e-mail address first.');
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(screen.getByRole('button', { name: /^Buy for/ })).toHaveFocus();
        expect(mockPost).toHaveBeenCalledTimes(1);
    });

    it('hides a price whose time is over', async () => {
        serve({}, [{ ...PRICED, buy_now_expires_at: new Date(Date.now() - 1000).toISOString() }]);
        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        await screen.findByRole('button', { name: /make an offer/i });
        expect(screen.queryByText(/1,234\.50/)).toBeNull();
    });
});

describe('ArtworkDetailPage — auction', () => {
    it.each([['live', 'The bidding ends on'], ['published', 'The bidding begins on']])('links to a %s auction', async (status, text) => {
        serve({}, [{ ...ACTIVE_LOT, status: 'scheduled', auction: { ...AUCTION, status } }]);
        render(<Wrapper user={null}><ArtworkDetailPage /></Wrapper>);
        expect(await screen.findByRole('link', { name: 'Winter' })).toHaveAttribute('href', '/auctions/7');
        expect(screen.getByText(new RegExp(text))).toBeInTheDocument();
        expect(screen.queryByText(/not for sale/i)).toBeNull();
        expect(screen.queryByRole('link', { name: /sign in/i })).toBeNull();
    });

    it('does not name an auction in which the lot was passed', async () => {
        serve({}, [{ ...ACTIVE_LOT, status: 'catalogued', auction: { ...AUCTION, item_status: 'passed' } }]);
        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        expect(await screen.findByText('This work is not for sale now.')).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'Winter' })).toBeNull();
    });
});

describe('ArtworkDetailPage — keep', () => {
    it('puts the work on the list', async () => {
        serve({}, []);
        mockPost.mockImplementation(async () => { serve({}, [], [], [{ id: 3 }]); return { data: {} }; });
        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        fireEvent.click(await screen.findByRole('button', { name: 'Keep: Sunrise Over Sofia' }));
        expect(await screen.findByRole('button', { name: 'Kept: Sunrise Over Sofia' })).toBeInTheDocument();
        expect(mockPost).toHaveBeenCalledWith('/watchlist', { subject_type: 'artwork', subject_id: 1 });
    });

    it('takes it off again', async () => {
        serve({ status: 'sold' }, [], [], [{ id: 3 }]);
        mockDelete.mockImplementation(async () => { serve({ status: 'sold' }); return {}; });
        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        fireEvent.click(await screen.findByRole('button', { name: 'Kept: Sunrise Over Sofia' }));
        expect(await screen.findByRole('button', { name: 'Keep: Sunrise Over Sofia' })).toBeInTheDocument();
        expect(mockDelete).toHaveBeenCalledWith('/watchlist/artwork/1');
    });
});

// ── 5. Offer modal ────────────────────────────────────────────────────────────

describe('ArtworkDetailPage — offer modal', () => {
    async function openModal() {
        serve({}, [ACTIVE_LOT]);
        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('button', { name: /make an offer/i }));
        fireEvent.click(screen.getByRole('button', { name: /make an offer/i }));
        await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
    }

    it('opens the offer modal with price input', async () => {
        await openModal();
        expect(screen.getByRole('dialog')).toBeInTheDocument();
        expect(screen.getByLabelText(/offer price/i)).toBeInTheDocument();
    });

    it('cancel button closes the modal', async () => {
        await openModal();
        fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    });

    it('submit button is disabled when price is empty', async () => {
        await openModal();
        expect(screen.getByRole('button', { name: /submit offer/i })).toBeDisabled();
    });

    it('submits offer and closes modal on success', async () => {
        mockPost.mockResolvedValue({ data: { id: 99, status: 'submitted' } });
        serve({}, [ACTIVE_LOT]);

        render(<Wrapper><ArtworkDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('button', { name: /make an offer/i }));
        fireEvent.click(screen.getByRole('button', { name: /make an offer/i }));
        await waitFor(() => screen.getByRole('dialog'));

        fireEvent.change(screen.getByLabelText(/offer price/i), { target: { value: '500' } });
        fireEvent.click(screen.getByRole('button', { name: /submit offer/i }));

        await waitFor(() => expect(mockPost).toHaveBeenCalledWith(
            `/art-lots/${ACTIVE_LOT.id}/sell-now-offers`,
            expect.objectContaining({ offered_price_cents: 50000 }),
        ));
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    });

    it('shows error message when offer submission fails', async () => {
        mockPost.mockRejectedValue(new Error('Server error'));
        await openModal();

        fireEvent.change(screen.getByLabelText(/offer price/i), { target: { value: '500' } });
        fireEvent.click(screen.getByRole('button', { name: /submit offer/i }));

        await waitFor(() => expect(screen.getByText(/failed to submit offer/i)).toBeInTheDocument());
        // Modal stays open after error
        expect(screen.getByRole('dialog')).toBeInTheDocument();
    });
});
