/**
 * Integration tests for AuctionRoomPage.
 *
 * HTTP is mocked via vi.mock('@/lib/api'). Realtime is mocked with a fake of the
 * '@/lib/echo' exports, typed against the real module so the two cannot drift.
 */

import { AxiosError, type AxiosResponse } from 'axios';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthContext } from '@/context/AuthContext';
import type { AuctionItem, MyLot } from '@/lib/api';
import type { AuthUser } from '@/lib/auth';
import type { RealtimeStatus } from '@/lib/echo';
import AuctionRoomPage from './AuctionRoomPage';

// ── Fake realtime client ──────────────────────────────────────────────────────

const rt = vi.hoisted(() => {
    const bid = new Map<number, (e: unknown) => void>();
    const closed = new Map<number, (e: unknown) => void>();
    const status = new Set<(s: string) => void>();
    return { bid, closed, status, joined: new Set<number>() };
});

vi.mock('@/lib/echo', (): typeof import('@/lib/echo') => ({
    subscribeLot: (lotId) => { rt.joined.add(lotId); },
    unsubscribeLot: (lotId) => { rt.joined.delete(lotId); },
    onBidPlaced: (lotId, cb) => {
        rt.bid.set(lotId, cb as (e: unknown) => void);
        return () => { rt.bid.delete(lotId); };
    },
    onLotClosed: (lotId, cb) => {
        rt.closed.set(lotId, cb as (e: unknown) => void);
        return () => { rt.closed.delete(lotId); };
    },
    onRealtimeStatus: (cb) => {
        rt.status.add(cb as (s: string) => void);
        cb('connecting');
        return () => { rt.status.delete(cb as (s: string) => void); };
    },
}));

const setStatus = (s: RealtimeStatus) => act(() => rt.status.forEach((cb) => cb(s)));
const emitBid = (lotId: number, amount_cents: number, bidId = 999) =>
    act(() => rt.bid.get(lotId)?.({ lotId, bidId, amount_cents, currency: 'EUR', placed_at: '2026-01-01T00:00:00Z' }));
const emitClosed = (lotId: number, winning_bid_cents: number | null) =>
    act(() => rt.closed.get(lotId)?.({ lotId, winning_bid_cents, currency: 'EUR' }));

// ── Fake API ──────────────────────────────────────────────────────────────────

// vi.mock factories are hoisted, so mock fns must be created with vi.hoisted.
const { mockGet, mockPost } = vi.hoisted(() => ({
    mockGet: vi.fn(),
    mockPost: vi.fn(),
}));

vi.mock('@/lib/api', async (importOriginal) => {
    const mod = await importOriginal<typeof import('@/lib/api')>();
    return {
        ...mod,
        api: { get: mockGet, post: mockPost },
    };
});

// ── Fake Stripe ───────────────────────────────────────────────────────────────

const st = vi.hoisted(() => {
    const on: Record<string, (event?: unknown) => void> = {};
    const card = { on: (name: string, cb: () => void) => { on[name] = cb; }, mount: vi.fn(), destroy: vi.fn(), focus: vi.fn() };
    return { on, card, configured: true, createPaymentMethod: vi.fn(), handleNextAction: vi.fn(), getStripe: vi.fn() };
});

vi.mock('@/lib/stripe', () => ({ get cardPayments() { return st.configured; }, getStripe: st.getStripe }));

const answer = (status: number, data: object) =>
    new AxiosError('refused', undefined, undefined, null, { status, data } as AxiosResponse);

// Silence React Query retries in tests.
function makeQueryClient() {
    return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

// ── Auth context helper ───────────────────────────────────────────────────────

const BUYER: AuthUser = { id: 42, name: 'Test Buyer', email: 'buyer@test.com', role: 'buyer' };

function Wrapper({ user = BUYER, children }: { user?: AuthUser | null; children: React.ReactNode }) {
    return (
        <QueryClientProvider client={makeQueryClient()}>
            <AuthContext.Provider value={{ user, loading: false, refresh: async () => {} }}>
                <MemoryRouter initialEntries={['/auctions/7']}>
                    <Routes>
                        <Route path="/auctions/:id" element={children} />
                    </Routes>
                </MemoryRouter>
            </AuthContext.Provider>
        </QueryClientProvider>
    );
}

// ── Auction fixture ───────────────────────────────────────────────────────────

const ENDS_AT = new Date(Date.now() + 10 * 60 * 1_000).toISOString(); // 10 min from now

const LOT_1: AuctionItem = {
    id: 101,
    auction_id: 7,
    lot_number: 1,
    status: 'open',
    starting_bid_cents: 5_000,
    current_bid_cents: null,
    bid_count: 0,
    next_bid_cents: 5_000,
    currency: 'EUR',
    artwork: { id: 1, title: 'Sea', slug: 'sea', medium: 'painting', image_derivatives: null },
};

const LOT_2: AuctionItem = {
    ...LOT_1,
    id: 102,
    lot_number: 2,
    starting_bid_cents: 8_000,
    current_bid_cents: 10_000,
    bid_count: 1,
    next_bid_cents: 11_000,
    artwork: { id: 2, title: 'Stone', slug: 'stone', medium: 'sculpture', image_derivatives: null },
};

function makeAuction(overrides: Record<string, unknown> = {}) {
    return {
        id: 7,
        title: 'Spring Auction 2026',
        slug: 'spring-2026',
        status: 'live',
        starts_at: null,
        ends_at: ENDS_AT,
        created_at: '2026-01-01T00:00:00Z',
        items: [LOT_1, LOT_2],
        ...overrides,
    };
}

/** What the API answers from now on. */
function serve(auction = makeAuction(), mine: MyLot[] = []) {
    mockGet.mockImplementation(async (url: string) => ({ data: url.endsWith('/my-bids') ? { data: mine } : auction }));
}
const my = (lot: number, leading: boolean, amount_cents: number, maximum_cents: number | null = null): MyLot => ({ auction_item_id: lot, leading, amount_cents, maximum_cents });

async function renderAndConnect(user: AuthUser | null = BUYER, ...answers: Parameters<typeof serve>) {
    serve(...answers);
    const view = render(<Wrapper user={user}><AuctionRoomPage /></Wrapper>);
    // Wait for data to load — use heading role to avoid matching breadcrumb text too
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Spring Auction 2026' })).toBeInTheDocument());
    setStatus('connected');
    return view;
}

function submitBid(value: string, index = 0) {
    fireEvent.change(screen.getAllByTestId('bid-input')[index], { target: { value } });
    fireEvent.click(screen.getAllByTestId('bid-submit')[index]);
}

// ── Tests ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
    vi.resetAllMocks();
    st.configured = true;
    let n = 0;
    st.createPaymentMethod.mockImplementation(async () => ({ paymentMethod: { id: `pm_${++n}` } }));
    st.getStripe.mockResolvedValue({
        elements: () => ({ create: () => st.card }), createPaymentMethod: st.createPaymentMethod, handleNextAction: st.handleNextAction,
    });
    rt.bid.clear();
    rt.closed.clear();
    rt.status.clear();
    rt.joined.clear();
});

afterEach(() => {
    vi.useRealTimers();
});

// ── 1. Initial load ───────────────────────────────────────────────────────────

describe('AuctionRoomPage — initial load', () => {
    it('renders the auction title and LIVE badge', async () => {
        await renderAndConnect();
        expect(screen.getByRole('heading', { name: 'Spring Auction 2026' })).toBeInTheDocument();
        expect(screen.getByText('LIVE')).toBeInTheDocument();
    });

    it('renders both lots', async () => {
        await renderAndConnect();
        expect(screen.getByText('Lot 1')).toBeInTheDocument();
        expect(screen.getByText('Lot 2')).toBeInTheDocument();
    });

    it('shows starting bid on a lot with no current bid', async () => {
        await renderAndConnect();
        expect(screen.getByText(/Starting.*€50/)).toBeInTheDocument();
    });

    it('shows current bid on a lot that has bids', async () => {
        await renderAndConnect();
        expect(screen.getByText('€100.00')).toBeInTheDocument();
    });

    it('renders the countdown timer for a live auction with ends_at', async () => {
        await renderAndConnect();
        expect(screen.getByTestId('auction-timer')).toBeInTheDocument();
    });

    it('shows "Connected" once the socket connects', async () => {
        await renderAndConnect();
        expect(screen.getByText('Connected')).toBeInTheDocument();
    });
});

// ── 2. Bid submission — HTTP authoritative ────────────────────────────────────

describe('AuctionRoomPage — bid submission', () => {
    it('shows confirmed banner immediately from HTTP, no realtime event needed', async () => {
        mockPost.mockResolvedValue({ data: { bid_id: '500', amount_cents: '6000', status: 'accepted' } });
        await renderAndConnect();

        const inputs = screen.getAllByTestId('bid-input');
        fireEvent.change(inputs[0], { target: { value: '60.00' } });
        fireEvent.click(screen.getAllByTestId('bid-submit')[0]);

        await waitFor(() => expect(screen.getByTestId('confirmed-banner')).toBeInTheDocument());
        expect(mockPost).toHaveBeenCalledWith('/auctions/7/items/101/bids', { amount_cents: 6_000, payment_method_id: 'pm_1' });
    });

    it('uses a new payment method for every bid', async () => {
        mockPost.mockResolvedValue({ data: { bid_id: '500', amount_cents: '6000', status: 'accepted' } });
        await renderAndConnect();
        submitBid('60.00');
        await waitFor(() => expect(screen.getByTestId('confirmed-banner')).toBeInTheDocument());
        submitBid('70.00');
        await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
        expect(mockPost.mock.calls.map(([, body]) => body.payment_method_id)).toEqual(['pm_1', 'pm_2']);
    });

    it('lets the bidder confirm with the bank, and sends the bid again', async () => {
        mockPost.mockRejectedValueOnce(answer(402, { code: 'confirmation_required', payment_intent_id: 'pi_1', client_secret: 'pi_1_secret' }));
        mockPost.mockResolvedValueOnce({ data: { bid_id: '500', amount_cents: '6000', status: 'accepted' } });
        st.handleNextAction.mockResolvedValue({ paymentIntent: { id: 'pi_1' } });
        await renderAndConnect();
        submitBid('60.00');
        await waitFor(() => expect(screen.getByTestId('confirmed-banner')).toBeInTheDocument());
        expect(st.handleNextAction).toHaveBeenCalledWith({ clientSecret: 'pi_1_secret' });
        expect(mockPost).toHaveBeenLastCalledWith('/auctions/7/items/101/bids', { amount_cents: 6_000, payment_intent_id: 'pi_1' });
    });

    it('sends no second bid when the bank did not confirm', async () => {
        mockPost.mockRejectedValueOnce(answer(402, { code: 'confirmation_required', payment_intent_id: 'pi_1', client_secret: 'pi_1_secret' }));
        st.handleNextAction.mockResolvedValue({ error: { message: 'We are unable to authenticate your payment method.' } });
        await renderAndConnect();
        submitBid('60.00');
        await waitFor(() => expect(screen.getByTestId('rejected-banner')).toHaveTextContent('unable to authenticate'));
        expect(mockPost).toHaveBeenCalledTimes(1);
    });

    it('says what is wrong with the card, before and after the server saw it', async () => {
        st.createPaymentMethod.mockResolvedValueOnce({ error: { type: 'validation_error', message: 'Your card number is incomplete.' } });
        await renderAndConnect();
        submitBid('60.00');
        await waitFor(() => expect(screen.getByTestId('rejected-banner')).toHaveTextContent('Your card number is incomplete.'));
        expect(st.card.focus).toHaveBeenCalled();
        expect(mockPost).not.toHaveBeenCalled();

        mockPost.mockRejectedValue(answer(402, { message: 'Card declined: Insufficient funds' }));
        submitBid('60.00');
        await waitFor(() => expect(screen.getByTestId('rejected-banner')).toHaveTextContent('Insufficient funds'));
    });

    it('does not call a bid failed when only the answer was lost', async () => {
        mockPost.mockRejectedValue(new AxiosError('Network Error'));
        await renderAndConnect();
        const reads = mockGet.mock.calls.length;
        submitBid('60.00');
        await waitFor(() => expect(screen.getByTestId('rejected-banner')).toHaveTextContent('We do not know if your bid was placed'));
        await waitFor(() => expect(mockGet.mock.calls.length).toBeGreaterThan(reads));
    });

    it('maps other HTTP errors to rejection message in BidControl', async () => {
        const err = new AxiosError('Bid failed', undefined, undefined, null, {
            status: 422, data: { message: 'Below the minimum' },
        } as AxiosResponse);
        mockPost.mockRejectedValue(err);
        await renderAndConnect();

        const inputs = screen.getAllByTestId('bid-input');
        fireEvent.change(inputs[0], { target: { value: '60.00' } });
        fireEvent.click(screen.getAllByTestId('bid-submit')[0]);

        await waitFor(() => expect(screen.getByTestId('rejected-banner')).toBeInTheDocument());
        expect(screen.getByTestId('rejected-banner').textContent).toContain('Below the minimum');
    });
});

describe('AuctionRoomPage — card form', () => {
    it('asks a visitor to sign in, and loads nothing from Stripe', async () => {
        await renderAndConnect(null);
        expect(screen.getAllByRole('link', { name: 'Sign in to bid' })).toHaveLength(2);
        expect(screen.queryByTestId('bid-control')).not.toBeInTheDocument();
        expect(st.getStripe).not.toHaveBeenCalled();
    });

    it('says so when the form cannot be loaded or is not set up', async () => {
        st.getStripe.mockRejectedValue(new Error('blocked'));
        const { unmount } = await renderAndConnect();
        expect(await screen.findByText(/could not be loaded/)).toBeInTheDocument();
        submitBid('60.00');
        await waitFor(() => expect(screen.getByTestId('rejected-banner')).toHaveTextContent('not ready'));
        expect(mockPost).not.toHaveBeenCalled();
        unmount();

        st.configured = false;
        await renderAndConnect();
        expect(screen.getByText(/card payments are not set up/)).toBeInTheDocument();
    });

    it('removes the form of Stripe with the page', async () => {
        const { unmount } = await renderAndConnect();
        await waitFor(() => expect(st.card.mount).toHaveBeenCalled());
        unmount();
        expect(st.card.destroy).toHaveBeenCalledTimes(1);
    });
});

// ── 3. Realtime events ────────────────────────────────────────────────────────

describe('AuctionRoomPage — bid:placed', () => {
    it('joins the room of every lot', async () => {
        await renderAndConnect();
        expect([...rt.joined]).toEqual([101, 102]);
    });

    it('updates the lot and the recent bids sidebar', async () => {
        await renderAndConnect();
        emitBid(101, 7_000);
        await waitFor(() => expect(screen.getAllByText('€70.00')).toHaveLength(2));
        expect(screen.getByText('● Just updated')).toBeInTheDocument();
    });

    it('does not let an older event hide a higher bid from the API', async () => {
        await renderAndConnect();
        emitBid(102, 9_000); // API already reports 10_000
        await waitFor(() => expect(screen.getByText('€90.00')).toBeInTheDocument()); // sidebar only
        expect(screen.getByText('€100.00')).toBeInTheDocument();
    });
});

describe('AuctionRoomPage — lot:closed', () => {
    it('shows a sold lot, hides its BidControl and keeps the other one', async () => {
        await renderAndConnect();
        expect(screen.getAllByTestId('bid-submit')).toHaveLength(2);
        emitClosed(101, 6_500);
        await waitFor(() => expect(screen.getByText('Sold')).toBeInTheDocument());
        expect(screen.getAllByTestId('bid-submit')).toHaveLength(1);
    });

    it('shows a lot closed without a winner as unsold', async () => {
        await renderAndConnect();
        emitClosed(101, null);
        await waitFor(() => expect(screen.getByText('Not sold')).toBeInTheDocument());
    });

    it('tells the winner, and only the winner', async () => {
        mockPost.mockResolvedValue({ data: { bid_id: '500', amount_cents: '6000', status: 'accepted' } });
        await renderAndConnect();
        serve(makeAuction(), [my(101, true, 6_000)]);
        submitBid('60.00');
        await waitFor(() => expect(screen.getByTestId('confirmed-banner')).toBeInTheDocument());
        emitClosed(102, 11_000);
        expect(screen.queryByText(/You won this lot/)).not.toBeInTheDocument();
        emitClosed(101, 6_000);
        expect(screen.getByRole('link', { name: 'See your won lots' })).toHaveAttribute('href', '/wins');
    });

    it('prefers the final status reported by the API', async () => {
        await renderAndConnect();
        serve(makeAuction({ items: [{ ...LOT_1, status: 'reserve_not_met' }, LOT_2] }));
        emitClosed(101, null);
        await waitFor(() => expect(screen.getByText('Reserve not met')).toBeInTheDocument());
        expect(screen.getAllByTestId('bid-submit')).toHaveLength(1);
    });
});

describe('AuctionRoomPage — outbid', () => {
    it('shows the banner only on the lot where our accepted bid was beaten', async () => {
        mockPost.mockResolvedValue({ data: { bid_id: '1', amount_cents: '6000', status: 'accepted' } });
        await renderAndConnect();
        serve(makeAuction(), [my(101, true, 6_000)]);
        submitBid('60.00');
        await waitFor(() => expect(screen.getByTestId('confirmed-banner')).toBeInTheDocument());

        emitBid(101, 6_000, 1); // broadcast of our own bid
        expect(screen.queryByTestId('outbid-banner')).not.toBeInTheDocument();

        serve(makeAuction(), [my(101, false, 6_000)]);
        emitBid(101, 7_000, 2);
        await waitFor(() => expect(screen.getAllByTestId('outbid-banner')).toHaveLength(1));
    });

    it('says it also after the page is loaded again', async () => {
        await renderAndConnect(BUYER, makeAuction(), [my(102, false, 9_000)]);
        expect(await screen.findByTestId('outbid-banner')).toHaveTextContent('New leading bid: €100.00');
    });

    it('keeps the reason of a rejected bid on the page of a bidder who is outbid', async () => {
        mockPost.mockRejectedValue(new AxiosError('Bid failed', undefined, undefined, null, { status: 402, data: { message: 'Insufficient funds' } } as AxiosResponse));
        await renderAndConnect(BUYER, makeAuction(), [my(101, false, 6_000)]);
        const reads = mockGet.mock.calls.length;
        submitBid('80.00');
        await screen.findByTestId('rejected-banner');
        await waitFor(() => expect(mockGet.mock.calls.length).toBeGreaterThan(reads)); // the auction and our bids are read again
        emitBid(101, 9_000, 5);
        await waitFor(() => expect(screen.getByTestId('outbid-banner')).toHaveTextContent('€90.00'));
        expect(screen.getByTestId('rejected-banner')).toHaveTextContent('Insufficient funds');
    });

    it('does not report outbid when our own higher bid is broadcast before its HTTP response', async () => {
        mockPost.mockResolvedValueOnce({ data: { bid_id: '1', amount_cents: '6000', status: 'accepted' } });
        await renderAndConnect(BUYER, makeAuction(), [my(101, false, 6_000)]);
        submitBid('60.00');
        await waitFor(() => expect(screen.getByTestId('confirmed-banner')).toBeInTheDocument());

        let resolvePost!: (v: unknown) => void;
        mockPost.mockReturnValueOnce(new Promise(r => { resolvePost = r; }));
        submitBid('80.00');
        emitBid(101, 8_000, 2);
        serve(makeAuction(), [my(101, true, 8_000)]);
        await act(async () => resolvePost({ data: { bid_id: '2', amount_cents: '8000', status: 'accepted' } }));

        await waitFor(() => expect(screen.getByTestId('confirmed-banner')).toHaveTextContent('€80.00'));
        expect(screen.queryByTestId('outbid-banner')).not.toBeInTheDocument();
    });

    it('never shows the banner to someone who has not bid', async () => {
        await renderAndConnect(null);
        emitBid(102, 11_000);
        await waitFor(() => expect(screen.getAllByText('€110.00').length).toBeGreaterThan(0));
        expect(screen.queryByTestId('outbid-banner')).not.toBeInTheDocument();
    });
});

describe('AuctionRoomPage — place', () => {
    it('says where the auction takes place', async () => {
        await renderAndConnect(BUYER, makeAuction({ venue: { id: 5, name: 'Hall', slug: 'hall', address: '1 Main Street', city: 'Vidin' } }));
        expect(screen.getByText('Hall, 1 Main Street, Vidin')).toBeInTheDocument();
    });
});

describe('AuctionRoomPage — automatic bids', () => {
    const automatic = makeAuction({ automatic_bidding: 'enabled' });
    const giveMaximum = (value: string) => {
        fireEvent.click(screen.getAllByRole('checkbox', { name: /my maximum/ })[0]);
        submitBid(value);
    };

    it('sends the maximum, and then tells the bidder that we bid for them', async () => {
        mockPost.mockResolvedValue({ data: { bid_id: '1', amount_cents: '5000', status: 'accepted', ceiling_cents: '20000' } });
        await renderAndConnect(BUYER, automatic);
        expect(screen.getByText(/it reserves the whole maximum/)).toBeInTheDocument();
        serve(automatic, [my(101, true, 5_000, 20_000)]);
        giveMaximum('200.00');
        expect(await screen.findByText('You lead. We bid for you up to €200.00.')).toBeInTheDocument();
        expect(mockPost).toHaveBeenCalledWith('/auctions/7/items/101/max-bid', { ceiling_cents: 20_000, payment_method_id: 'pm_1' });

        // Somebody bids 70, and our automatic bid answers with 80. We still lead.
        serve(makeAuction({ automatic_bidding: 'enabled', items: [{ ...LOT_1, current_bid_cents: 8_000, next_bid_cents: 9_000 }, LOT_2] }), [my(101, true, 8_000, 20_000)]);
        emitBid(101, 7_000, 2); emitBid(101, 8_000, 3);
        await waitFor(() => expect(screen.getAllByText('€80.00').length).toBeGreaterThan(1));
        expect(screen.queryByTestId('outbid-banner')).not.toBeInTheDocument();
    });

    it('explains a bid that a maximum of somebody else has beaten at once', async () => {
        mockPost.mockResolvedValue({ data: { bid_id: '1', amount_cents: '6000', status: 'outbid' } });
        await renderAndConnect(BUYER, automatic);
        submitBid('60.00');
        await waitFor(() => expect(screen.getByTestId('rejected-banner')).toHaveTextContent('Somebody else has a maximum that is at least as high.'));
        serve(automatic, [my(101, false, 6_000)]);
        emitBid(101, 6_000, 2);
        await waitFor(() => expect(screen.getByTestId('outbid-banner')).toHaveTextContent('€60.00. Somebody else offered the same amount and leads by the rules of this auction.'));
    });
});

// ── 4. Race conditions ────────────────────────────────────────────────────────

describe('AuctionRoomPage — race conditions', () => {
    it('tells the bidder they are outbid when a higher bid landed while theirs was in flight', async () => {
        let resolvePost!: (v: unknown) => void;
        mockPost.mockReturnValue(new Promise(r => { resolvePost = r; }));
        await renderAndConnect();

        submitBid('60.00');
        serve(makeAuction(), [my(101, false, 6_000)]);
        emitBid(101, 7_000, 888);
        await act(async () => resolvePost({ data: { bid_id: '501', amount_cents: '6000', status: 'accepted' } }));

        await waitFor(() => expect(screen.getByTestId('outbid-banner')).toHaveTextContent('€70.00'));
    });
});

// ── 5. Connection lifecycle ───────────────────────────────────────────────────

describe('AuctionRoomPage — connection lifecycle', () => {
    it('shows "Connecting…" initially', async () => {
        serve();
        render(<Wrapper><AuctionRoomPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Spring Auction 2026' }));
        expect(screen.getByText('Connecting…')).toBeInTheDocument();
    });

    it('warns when disconnected but still allows bidding over HTTP', async () => {
        await renderAndConnect();
        setStatus('disconnected');
        expect(screen.getByText('Reconnecting…')).toBeInTheDocument();
        expect(screen.getAllByTestId('disconnection-warning')).toHaveLength(2);
        fireEvent.change(screen.getAllByTestId('bid-input')[0], { target: { value: '60.00' } });
        expect(screen.getAllByTestId('bid-submit')[0]).not.toBeDisabled();
    });

    it('re-reads the auction after a reconnect to recover missed events', async () => {
        await renderAndConnect();
        setStatus('disconnected');
        serve(makeAuction({ items: [{ ...LOT_1, current_bid_cents: 9_000 }, LOT_2] }));
        setStatus('connected');
        await waitFor(() => expect(screen.getByText('€90.00')).toBeInTheDocument());
        expect(screen.getByText('Connected')).toBeInTheDocument();
    });
});

// ── 6. Cleanup on unmount ─────────────────────────────────────────────────────

describe('AuctionRoomPage — cleanup', () => {
    it('leaves every room and removes all listeners', async () => {
        const { unmount } = await renderAndConnect();
        expect(rt.joined.size).toBe(2);
        unmount();
        expect(rt.joined.size + rt.bid.size + rt.closed.size + rt.status.size).toBe(0);
    });
});

// ── 7. Non-live auction ───────────────────────────────────────────────────────

describe('AuctionRoomPage — non-live auction', () => {
    it('hides BidControl when auction is not live', async () => {
        mockGet.mockResolvedValue({ data: makeAuction({ status: 'scheduled' }) });
        render(<Wrapper><AuctionRoomPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Spring Auction 2026' }));
        expect(screen.queryByTestId('bid-submit')).not.toBeInTheDocument();
    });

    it('shows the lots of an announced auction, when it begins, and nothing about bids', async () => {
        const lot = { ...LOT_1, status: 'pending', current_bid_cents: null, bid_count: 0, estimate_low_cents: 200000, estimate_high_cents: 300000 };
        mockGet.mockResolvedValue({ data: makeAuction({ status: 'published', starts_at: '2027-03-05T10:00:00Z', items: [lot] as AuctionItem[] }) });
        render(<Wrapper><AuctionRoomPage /></Wrapper>);
        expect(await screen.findByText(/^Begins 5 March 2027/)).toBeInTheDocument();
        expect(screen.getByText('Not open yet')).toBeInTheDocument();
        expect(screen.getByText(/^Estimate .*2,?000.*3,?000/)).toBeInTheDocument();
        for (const text of [/\d bids?$/, 'Recent bids', /Connecting|Connected/, 'LIVE']) expect(screen.queryByText(text)).not.toBeInTheDocument();
    });

    it('says that an auction has ended', async () => {
        mockGet.mockResolvedValue({ data: makeAuction({ status: 'closed' }) });
        render(<Wrapper><AuctionRoomPage /></Wrapper>);
        expect(await screen.findByText('This auction has ended')).toBeInTheDocument();
    });

    it('hides the LIVE badge when auction is not live', async () => {
        mockGet.mockResolvedValue({ data: makeAuction({ status: 'scheduled' }) });
        render(<Wrapper><AuctionRoomPage /></Wrapper>);
        await waitFor(() => screen.getByRole('heading', { name: 'Spring Auction 2026' }));
        expect(screen.queryByText('LIVE')).not.toBeInTheDocument();
    });
});

// ── 8. Double-submit prevention ───────────────────────────────────────────────

describe('AuctionRoomPage — double-submit prevention', () => {
    it('disables bid submit button while mutation is in-flight', async () => {
        // Hold the POST promise open so the mutation stays pending
        mockPost.mockReturnValue(new Promise(() => {}));
        await renderAndConnect();

        const inputs = screen.getAllByTestId('bid-input');
        fireEvent.change(inputs[0], { target: { value: '60.00' } });
        fireEvent.click(screen.getAllByTestId('bid-submit')[0]);

        // While pending the submit button must be disabled to prevent double-submit
        await waitFor(() => {
            expect(screen.getAllByTestId('bid-submit')[0]).toBeDisabled();
        });
    });
});
