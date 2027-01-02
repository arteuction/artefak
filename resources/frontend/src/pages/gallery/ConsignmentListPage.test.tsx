/**
 * Integration tests for gallery ConsignmentListPage.
 *
 * HTTP mocked via vi.mock('@/lib/api'). Auth context injected via Wrapper.
 * Tests cover: unauthenticated state, loading, empty state, consignment list
 * rendering, status badges, artwork link, commission display, admin
 * and the steps that the server allows.
 */

import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthContext } from '@/context/AuthContext';
import type { AuthUser } from '@/lib/auth';
import ConsignmentListPage from './ConsignmentListPage';

// ── Fake API ──────────────────────────────────────────────────────────────────

const { mockGet, mockPost } = vi.hoisted(() => ({
    mockGet:  vi.fn(),
    mockPost: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
    const mod = await importOriginal<typeof import('@/lib/api')>();
    return { ...mod, api: { get: mockGet, post: mockPost } };
});

// ── Helpers ───────────────────────────────────────────────────────────────────

const ADMIN:  AuthUser = { id: 1, name: 'Admin', email: 'admin@test.com', role: 'admin' };
const ARTIST: AuthUser = { id: 2, name: 'Artist', email: 'artist@test.com', role: 'artist' };

function makeQueryClient() {
    return new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
}

function Wrapper({ user = ADMIN as AuthUser | null, children }: {
    user?: AuthUser | null;
    children: React.ReactNode;
}) {
    const ctx = { user, loading: false, refresh: vi.fn(), logout: vi.fn() };
    return (
        <MemoryRouter>
            <QueryClientProvider client={makeQueryClient()}>
                <AuthContext.Provider value={ctx}>
                    {children}
                </AuthContext.Provider>
            </QueryClientProvider>
        </MemoryRouter>
    );
}

function makeConsignment(overrides: Record<string, unknown> = {}) {
    return {
        id: 1,
        artwork_id: 10,
        gallery_id: 5,
        status: 'draft',
        commission_bps: 1500,
        notes: null,
        starts_at: null, ends_at: null, lot_status: null, own: false, can_review: false, can_start: false, can_sell: false, can_end: false,
        gallery: { id: 5, name: 'House', slug: 'house' }, owner: { id: 2, name: 'Ana' },
        created_at: '2026-01-01T00:00:00Z',
        artwork: {
            id: 10,
            title: 'Балкански пейзаж',
            slug: 'balkanski-peyazh',
            status: 'listed',
            medium: 'painting',
        },
        ...overrides,
    };
}

function makePaginatedResponse(items: unknown[]) {
    return { data: { data: items, meta: { current_page: 1, last_page: 1, per_page: 15, total: items.length } } };
}

beforeEach(() => {
    vi.clearAllMocks();
});

// ── 1. Auth guard ─────────────────────────────────────────────────────────────

describe('ConsignmentListPage — auth guard', () => {
    it('shows sign-in prompt when unauthenticated', () => {
        render(<Wrapper user={null}><ConsignmentListPage /></Wrapper>);
        expect(screen.getByText(/sign in to view consignments/i)).toBeInTheDocument();
        expect(screen.getByRole('link', { name: /sign in/i })).toBeInTheDocument();
    });

    it('does not call API when unauthenticated', () => {
        render(<Wrapper user={null}><ConsignmentListPage /></Wrapper>);
        expect(mockGet).not.toHaveBeenCalled();
    });
});

// ── 2. Loading ────────────────────────────────────────────────────────────────

describe('ConsignmentListPage — loading', () => {
    it('shows spinner while data loads', () => {
        mockGet.mockReturnValue(new Promise(() => {}));
        render(<Wrapper><ConsignmentListPage /></Wrapper>);
        expect(screen.getByRole('status')).toBeInTheDocument();
    });
});

// ── 3. Empty state ────────────────────────────────────────────────────────────

describe('ConsignmentListPage — empty state', () => {
    it('shows empty state when there are no consignments', async () => {
        mockGet.mockResolvedValue(makePaginatedResponse([]));
        render(<Wrapper><ConsignmentListPage /></Wrapper>);
        await waitFor(() => expect(screen.getByText(/no consignments/i)).toBeInTheDocument());
    });

    it('renders the page heading', async () => {
        mockGet.mockResolvedValue(makePaginatedResponse([]));
        render(<Wrapper><ConsignmentListPage /></Wrapper>);
        await waitFor(() => screen.getByText(/no consignments/i));
        expect(screen.getByRole('heading', { name: /consignments/i })).toBeInTheDocument();
    });
});

// ── 4. Consignment list ───────────────────────────────────────────────────────

describe('ConsignmentListPage — list rendering', () => {
    it('renders artwork title as a link', async () => {
        mockGet.mockResolvedValue(makePaginatedResponse([makeConsignment()]));
        render(<Wrapper><ConsignmentListPage /></Wrapper>);
        await waitFor(() => expect(screen.getByText('Балкански пейзаж')).toBeInTheDocument());
        const link = screen.getByRole('link', { name: 'Балкански пейзаж' });
        expect(link).toHaveAttribute('href', '/artworks/balkanski-peyazh');
    });

    it('shows commission percentage', async () => {
        mockGet.mockResolvedValue(makePaginatedResponse([makeConsignment()]));
        render(<Wrapper><ConsignmentListPage /></Wrapper>);
        await waitFor(() => screen.getByText('Балкански пейзаж'));
        expect(screen.getByText(/commission: 15%/i)).toBeInTheDocument();
    });

    it('shows artwork medium', async () => {
        mockGet.mockResolvedValue(makePaginatedResponse([makeConsignment()]));
        render(<Wrapper><ConsignmentListPage /></Wrapper>);
        await waitFor(() => screen.getByText('Балкански пейзаж'));
        expect(screen.getByText('Owner: Ana · Gallery: House · painting')).toBeInTheDocument();
    });

    it('shows notes when present', async () => {
        mockGet.mockResolvedValue(makePaginatedResponse([makeConsignment({ notes: 'Handle with care.' })]));
        render(<Wrapper><ConsignmentListPage /></Wrapper>);
        await waitFor(() => screen.getByText('Балкански пейзаж'));
        expect(screen.getByText('Handle with care.')).toBeInTheDocument();
    });

    it('falls back to Artwork #id when artwork relation missing', async () => {
        mockGet.mockResolvedValue(makePaginatedResponse([makeConsignment({ artwork: undefined })]));
        render(<Wrapper><ConsignmentListPage /></Wrapper>);
        await waitFor(() => screen.getByText(/artwork #10/i));
    });
});

// ── 5. Status badges ──────────────────────────────────────────────────────────

describe('ConsignmentListPage — status badges', () => {
    it.each([
        ['draft',      'Pending review'],
        ['active',    'Active'],
        ['completed', 'Completed'],
        ['terminated', 'Ended'],
    ])('shows "%s" badge label as "%s"', async (status, label) => {
        mockGet.mockResolvedValue(makePaginatedResponse([makeConsignment({ status })]));
        render(<Wrapper><ConsignmentListPage /></Wrapper>);
        await waitFor(() => screen.getByText('Балкански пейзаж'));
        expect(screen.getByText(label)).toBeInTheDocument();
    });
});

// ── 6. Steps ──────────────────────────────────────────────────────────────────

describe('ConsignmentListPage — steps', () => {
    const SEA = { id: 10, title: 'Sea', slug: 'sea', status: 'listed', medium: null };
    const open = async (fields: object, user: AuthUser = ARTIST) => {
        mockGet.mockResolvedValue(makePaginatedResponse([makeConsignment({ id: 7, artwork: SEA, ...fields })]));
        render(<Wrapper user={user}><ConsignmentListPage /></Wrapper>);
        await screen.findByText('Sea');
    };
    const names = () => screen.queryAllByRole('button').map((button) => button.getAttribute('aria-label'));
    const press = (label: string) => {
        fireEvent.click(screen.getByRole('button', { name: `${label}: Sea` }));
        return within(screen.getByRole('form', { name: `${label}: Sea` }));
    };
    beforeEach(() => { mockPost.mockResolvedValue({ data: {} }); });

    it('offers only what the server allows, whatever the role', async () => {
        await open({ status: 'active' }, ADMIN);
        expect(names()).toEqual([]);
    });

    it('a curator approves, or asks for changes with a reason', async () => {
        await open({ can_review: true });
        expect(screen.getByText('It waits for your answer.')).toBeInTheDocument();
        expect(names()).toEqual(['Approve: Sea', 'Ask for changes: Sea']);
        const changes = press('Ask for changes');
        expect(changes.getByRole('button', { name: 'Ask for changes' })).toBeDisabled();
        fireEvent.change(changes.getByLabelText('What should be different?'), { target: { value: ' More photos ' } });
        fireEvent.click(changes.getByRole('button', { name: 'Ask for changes' }));
        await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/consignments/7/request-changes', { reason: 'More photos' }));
        await waitFor(() => expect(screen.queryByRole('form')).not.toBeInTheDocument());
        fireEvent.click(press('Approve').getByRole('button', { name: 'Approve' }));
        await waitFor(() => expect(mockPost).toHaveBeenLastCalledWith('/consignments/7/approve', undefined));
    });

    it('the owner starts one without a gallery, and ends it', async () => {
        await open({ gallery_id: null, gallery: null, own: true, can_start: true, can_end: true });
        expect(screen.getByText('Without a gallery')).toBeInTheDocument();
        fireEvent.click(press('Start').getByRole('button', { name: 'Start' }));
        await waitFor(() => expect(mockPost).toHaveBeenLastCalledWith('/consignments/7/activate', undefined));
        await waitFor(() => expect(screen.queryByRole('form')).not.toBeInTheDocument());
        fireEvent.click(press('End').getByRole('button', { name: 'End' }));
        await waitFor(() => expect(mockPost).toHaveBeenLastCalledWith('/consignments/7/terminate', undefined));
    });

    it.each([[true, 'Put up for sale', /goes on sale as soon as/], [false, 'Save', /makes a draft under My sales/]])('puts an active one up for sale (reviewer: %s)', async (can_review, button, hint) => {
        await open({ status: 'active', own: !can_review, can_review, can_sell: true });
        fireEvent.click(screen.getByRole('button', { name: 'Put up for sale: Sea' }));
        expect(screen.getByText(hint)).toBeInTheDocument();
        fireEvent.change(screen.getByLabelText(/Starting bid/), { target: { value: '100,5' } });
        fireEvent.click(screen.getByRole('button', { name: button }));
        await waitFor(() => expect(mockPost.mock.calls).toEqual([['/consignments/7/create-lot', { sale_mode: 'auction', starting_bid_cents: 10_050, reserve_price_cents: null, buy_now_price_cents: null }]]));
        await waitFor(() => expect(screen.queryByLabelText(/Starting bid/)).not.toBeInTheDocument());
        expect(mockGet).toHaveBeenCalledTimes(2); // the list is read again
    });

    it('shows the dates, and where the sale is', async () => {
        await open({ status: 'active', own: true, lot_status: 'draft', starts_at: '2027-02-01T00:00:00Z', ends_at: '2027-03-01T23:59:59Z' });
        expect(screen.getByText('Commission: 15% · 1 Feb 2027 to 1 Mar 2027')).toBeInTheDocument();
        expect(screen.getByText(/The sale is a draft/)).toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'My sales' })).toHaveAttribute('href', '/dashboard/sales');
    });

    it('does not lead the gallery to a page that only the artist can open', async () => {
        await open({ artwork: { ...SEA, status: 'draft' } });
        expect(screen.queryByRole('link', { name: 'Sea' })).not.toBeInTheDocument();
    });

    it('shows why a step was refused, and when the list cannot be loaded', async () => {
        mockPost.mockRejectedValue(Object.assign(new Error('x'), { isAxiosError: true, response: { status: 422, data: { message: 'This gallery does not work with us at the moment.' } } }));
        await open({ can_review: true });
        fireEvent.click(press('Approve').getByRole('button', { name: 'Approve' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('This gallery does not work with us at the moment.');
        mockGet.mockRejectedValue(new Error('offline'));
        render(<Wrapper><ConsignmentListPage /></Wrapper>);
        expect(await screen.findByText(/The consignments could not be loaded/)).toBeInTheDocument();
    });

    it('has more than one page', async () => {
        mockGet.mockImplementation(async (_url: string, { params }: { params: { page: number } }) => ({ data: { data: [makeConsignment({ artwork: { ...SEA, title: `Work ${params.page}` } })], meta: { current_page: params.page, last_page: 2, per_page: 1, total: 2 } } }));
        render(<Wrapper><ConsignmentListPage /></Wrapper>);
        await screen.findByText('Work 1');
        fireEvent.click(screen.getByRole('button', { name: 'Next' }));
        expect(await screen.findByText('Work 2')).toBeInTheDocument();
    });
});
