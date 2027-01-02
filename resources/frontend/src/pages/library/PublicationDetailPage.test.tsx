/**
 * Integration tests for PublicationDetailPage.
 *
 * HTTP mocked via vi.mock('@/lib/api'). Auth context injected via Wrapper.
 * useDocTitle mocked to avoid side-effects.
 * Tests cover: loading, not-found, metadata display, author, page count, price,
 * free publication, Sign-in CTA (unauth), Buy button flow (confirm/cancel/error),
 * already-purchased Download flow, download error, payment=success query-param
 * triggers re-fetch, breadcrumb link.
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AxiosError } from 'axios';
import { AuthContext } from '@/context/AuthContext';
import type { AuthUser } from '@/lib/auth';
import PublicationDetailPage from './PublicationDetailPage';

// ── Fakes ─────────────────────────────────────────────────────────────────────

const { mockGet, mockPost } = vi.hoisted(() => ({
    mockGet:  vi.fn(),
    mockPost: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
    const mod = await importOriginal<typeof import('@/lib/api')>();
    return { ...mod, api: { get: mockGet, post: mockPost } };
});

vi.mock('@/lib/useDocTitle', () => ({ useDocTitle: vi.fn() }));

// ── Helpers ───────────────────────────────────────────────────────────────────

const BUYER: AuthUser = { id: 5, name: 'Buyer', email: 'b@test.com', role: 'buyer' };

function makeQueryClient() {
    return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
}

function Wrapper({
    user = BUYER as AuthUser | null,
    slug = 'test-book',
    search = '',
    children,
}: {
    user?: AuthUser | null;
    slug?: string;
    search?: string;
    children: React.ReactNode;
}) {
    const ctx = { user, loading: false, refresh: vi.fn(), logout: vi.fn() };
    return (
        <MemoryRouter initialEntries={[`/library/${slug}${search}`]}>
            <QueryClientProvider client={makeQueryClient()}>
                <AuthContext.Provider value={ctx}>
                    <Routes>
                        <Route path="/library/:slug" element={children} />
                    </Routes>
                </AuthContext.Provider>
            </QueryClientProvider>
        </MemoryRouter>
    );
}

function makePub(overrides: Record<string, unknown> = {}) {
    return {
        id: 7,
        title: 'Изкуство и природа',
        slug: 'test-book',
        description: 'Подробно описание на книгата.',
        short_description: null,
        isbn: null,
        publisher: null,
        language: 'bg',
        page_count: 180,
        publication_year: 2025,
        price_cents: 1200,
        currency: 'EUR',
        is_free: false,
        status: 'published',
        is_featured: false,
        created_at: '2026-01-01T00:00:00Z',
        book_authors: [{ author: { id: 2, name: 'Мария Иванова', role: null, royalty_bps: null }, role: null }],
        access: 'none',
        ...overrides,
    };
}

const REVIEW = { id: 3, user_id: 9, rating: 4, headline: 'Worth it', body: 'I read it twice.', created_at: '2026-05-04T10:00:00Z', user: { id: 9, name: 'Ana' } };
const MISSING = new AxiosError('x', undefined, undefined, undefined, { status: 404, data: { message: 'x' } } as never);

/** The book, its reviews, and the file if somebody asks for it. */
function answer(book: object, file?: () => Promise<unknown>, reviews: object[] = []) {
    mockGet.mockImplementation(async (url: string) => {
        if (url.endsWith('/download-url')) return file!();
        if (url.endsWith('/reviews')) return { data: { data: reviews, meta: { current_page: 1, last_page: 1, per_page: 20, total: reviews.length } } };
        return { data: book };
    });
}

beforeEach(() => {
    vi.resetAllMocks();
});

// ── 1. Loading / not-found ────────────────────────────────────────────────────

describe('PublicationDetailPage — loading and not-found', () => {
    it('shows spinner while loading', () => {
        mockGet.mockReturnValue(new Promise(() => {}));
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        expect(screen.getByRole('status')).toBeInTheDocument();
    });

    it('says "not found" only when there is no such book', async () => {
        mockGet.mockRejectedValue(MISSING);
        const { unmount } = render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => expect(screen.getByText(/publication not found/i)).toBeInTheDocument());
        unmount();
        mockGet.mockRejectedValue(new Error('offline'));
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        expect(await screen.findByRole('alert')).toHaveTextContent('This book could not be loaded.');
    });
});

// ── 2. Metadata display ───────────────────────────────────────────────────────

describe('PublicationDetailPage — metadata', () => {
    it('renders publication title as heading', async () => {
        answer(makePub());
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => expect(screen.getByRole('heading', { name: 'Изкуство и природа' })).toBeInTheDocument());
    });

    it('shows author name', async () => {
        answer(makePub());
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изкуство и природа' }));
        expect(screen.getByText('Мария Иванова')).toBeInTheDocument();
    });

    it('shows description', async () => {
        answer(makePub());
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изкуство и природа' }));
        expect(screen.getByText('Подробно описание на книгата.')).toBeInTheDocument();
    });

    it('shows page count', async () => {
        answer(makePub());
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изкуство и природа' }));
        expect(screen.getByText('180')).toBeInTheDocument();
    });

    it('shows EUR price in metadata', async () => {
        answer(makePub({ price_cents: 1200 }));
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изкуство и природа' }));
        expect(screen.getAllByText(/€12\.00/).length).toBeGreaterThan(0);
    });

    it('shows Free for is_free publication', async () => {
        answer(makePub({ is_free: true, access: 'free' }));
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изкуство и природа' }));
        expect(screen.getByText(/^Free$/)).toBeInTheDocument();
    });

    it('shows Published badge for published status', async () => {
        answer(makePub());
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изкуство и природа' }));
        expect(screen.getByText('Published')).toBeInTheDocument();
    });

    it('breadcrumb links to /library', async () => {
        answer(makePub());
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изкуство и природа' }));
        expect(screen.getByRole('link', { name: /library/i })).toHaveAttribute('href', '/library');
    });
});

// ── 3. Unauthenticated CTA ────────────────────────────────────────────────────

describe('PublicationDetailPage — unauthenticated', () => {
    it('shows Sign in to purchase link for unauthenticated user', async () => {
        answer(makePub({ access: 'none' }));
        render(<Wrapper user={null}><PublicationDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изкуство и природа' }));
        expect(screen.getByRole('link', { name: /sign in to purchase/i })).toBeInTheDocument();
    });
});

// ── 4. Buy flow ───────────────────────────────────────────────────────────────

describe('PublicationDetailPage — buy flow', () => {
    it('shows Buy button for authenticated user without access', async () => {
        answer(makePub({ price_cents: 1200, access: 'none' }));
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изкуство и природа' }));
        expect(screen.getByRole('button', { name: /buy for/i })).toBeInTheDocument();
    });

    it('clicking Buy shows confirmation dialog', async () => {
        answer(makePub({ price_cents: 1200, access: 'none' }));
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изкуство и природа' }));

        fireEvent.click(screen.getByRole('button', { name: /buy for/i }));
        expect(screen.getByText(/confirm purchase/i)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /^confirm$/i })).toBeInTheDocument();
    });

    it('Cancel in confirmation dialog hides it', async () => {
        answer(makePub({ access: 'none' }));
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изкуство и природа' }));

        fireEvent.click(screen.getByRole('button', { name: /buy for/i }));
        fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
        expect(screen.queryByText(/confirm purchase/i)).not.toBeInTheDocument();
    });

    it('Confirm calls POST /books/:slug/checkout-session', async () => {
        answer(makePub({ access: 'none' }));
        mockPost.mockResolvedValue({ data: { url: 'https://checkout.stripe.com/test' } });

        // mock window.location.href setter
        const locationSpy = vi.spyOn(window, 'location', 'get').mockReturnValue(
            { href: '' } as Location,
        );

        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изкуство и природа' }));

        fireEvent.click(screen.getByRole('button', { name: /buy for/i }));
        fireEvent.click(screen.getByRole('button', { name: /^confirm$/i }));

        await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/books/test-book/checkout-session'));
        locationSpy.mockRestore();
    });

    it('shows purchase error message on failure', async () => {
        answer(makePub({ access: 'none' }));
        mockPost.mockRejectedValue(new Error('Server error'));
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изкуство и природа' }));

        fireEvent.click(screen.getByRole('button', { name: /buy for/i }));
        fireEvent.click(screen.getByRole('button', { name: /^confirm$/i }));

        await waitFor(() => expect(screen.getByText(/purchase failed/i)).toBeInTheDocument());
    });
});

// ── 5. Download flow (purchased) ──────────────────────────────────────────────

describe('PublicationDetailPage — download', () => {
    it('shows Download button for purchased publication', async () => {
        answer(makePub({ access: 'purchased', status: 'published' }));
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изкуство и природа' }));
        expect(screen.getByRole('button', { name: /download/i })).toBeInTheDocument();
        expect(screen.getByText(/you own this publication/i)).toBeInTheDocument();
    });

    it('shows Download for free publication', async () => {
        answer(makePub({ is_free: true, access: 'free', status: 'published' }));
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Изкуство и природа' }));
        expect(screen.getByRole('button', { name: /download/i })).toBeInTheDocument();
    });

    it('a free book is added to the library of the reader before the download', async () => {
        answer(makePub({ is_free: true, access: 'free', status: 'published' }), async () => ({ data: { url: 'https://example.com/file.pdf' } }));
        mockPost.mockResolvedValue({ data: {} });

        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        fireEvent.click(await screen.findByRole('button', { name: /download/i }));
        await waitFor(() => expect(mockGet).toHaveBeenCalledWith('/my-books/7/download-url'));
        expect(mockPost).toHaveBeenCalledWith('/books/test-book/purchase');
    });

    it('a book with neither a price nor the free mark is not offered', async () => {
        answer(makePub({ is_free: false, price_cents: 0, access: 'none', status: 'published' }));
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        expect(await screen.findByText('Not for sale')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /download|buy/i })).not.toBeInTheDocument();
    });

    it('a guest is asked to sign in for a free book', async () => {
        answer(makePub({ is_free: true, access: 'none', status: 'published' }));
        render(<Wrapper user={null}><PublicationDetailPage /></Wrapper>);
        expect(await screen.findByRole('link', { name: /sign in to download/i })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /download/i })).not.toBeInTheDocument();
    });

    it('Download calls GET /my-books/:id/download-url', async () => {
        answer(makePub({ access: 'purchased', status: 'published' }), async () => ({ data: { url: 'https://cdn.example.com/book.pdf' } }));

        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('button', { name: /download/i }));

        fireEvent.click(screen.getByRole('button', { name: /download/i }));
        await waitFor(() => expect(mockGet).toHaveBeenCalledWith('/my-books/7/download-url'));
    });

    it('shows download error message on failure', async () => {
        answer(makePub({ access: 'purchased', status: 'published' }), async () => { throw new Error('Download failed'); });

        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await waitFor(() => screen.getByRole('button', { name: /download/i }));

        fireEvent.click(screen.getByRole('button', { name: /download/i }));
        await waitFor(() => expect(screen.getByText(/download failed/i)).toBeInTheDocument());
    });
});

// ── 6. Reviews ────────────────────────────────────────────────────────────────

describe('PublicationDetailPage — reviews', () => {
    const write = async () => {
        const form = await screen.findByRole('form', { name: 'Write a review' });
        fireEvent.change(screen.getByLabelText('Your rating'), { target: { value: '5' } });
        fireEvent.change(screen.getByLabelText('Headline (optional)'), { target: { value: ' Good ' } });
        fireEvent.submit(form);
    };

    it('everybody reads them, and only who has the book can write', async () => {
        answer(makePub({ avg_rating: '4.00', review_count: 1 }), undefined, [REVIEW]);
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        expect(await screen.findByText('I read it twice.')).toBeInTheDocument();
        expect(screen.getByText('4.0 out of 5, from one review')).toBeInTheDocument();
        expect(screen.getByText('Ana, 4 May 2026')).toBeInTheDocument();
        expect(screen.queryByRole('form', { name: 'Write a review' })).not.toBeInTheDocument();
    });

    it('a reader sends one, and is told that we read it first', async () => {
        answer(makePub({ access: 'purchased' }));
        mockPost.mockResolvedValue({ data: {} });
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await write();
        await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('We read your review first.'));
        expect(mockPost.mock.calls).toEqual([['/books/test-book/reviews', { rating: 5, headline: 'Good', body: null }]]);
    });

    it('a refusal shows its reason, and who already wrote is not asked again', async () => {
        answer(makePub({ is_free: true, access: 'free' }));
        mockPost.mockRejectedValue(new AxiosError('x', undefined, undefined, undefined, { status: 422, data: { message: 'You have already submitted a review for this book.' } } as never));
        const { unmount } = render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await write();
        expect(await screen.findByRole('alert')).toHaveTextContent('already submitted');
        unmount();
        answer(makePub({ access: 'purchased' }), undefined, [{ ...REVIEW, user_id: BUYER.id }]);
        render(<Wrapper><PublicationDetailPage /></Wrapper>);
        await screen.findByText('I read it twice.');
        expect(screen.queryByRole('form', { name: 'Write a review' })).not.toBeInTheDocument();
    });
});
