import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@/context/AuthContext';
import type { LotForSale } from '@/lib/api';
import SalesPage from './SalesPage';
import SellPage from './SellPage';

const { mockGet, mockPost, mockPatch } = vi.hoisted(() => ({ mockGet: vi.fn(), mockPost: vi.fn(), mockPatch: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/api')>(), api: { get: mockGet, post: mockPost, patch: mockPatch } }));

const LOT: LotForSale = {
    id: 7, sale_mode: 'auction', status: 'draft', currency: 'EUR', starting_bid_cents: 10_000, reserve_price_cents: 25_050, buy_now_price_cents: null, created_at: '2026-12-30T10:00:00Z',
    artwork: { id: 3, title: 'Forest', slug: 'forest', image_derivatives: null }, open_offers: 0, auction: null, waiting_bid: null, refunded: false, sale: null, can_sell_again: false,
};
const AUCTION = { id: 4, title: 'Winter', status: 'live', starts_at: '2027-01-05T10:00:00Z', ends_at: '2027-01-09T10:00:00Z' };
const Address = () => <output data-testid="address">{useLocation().pathname}</output>;
let lots: LotForSale[];

function show(path = '/dashboard/sales', user: object | null = { id: 1, name: 'Ana', email: 'a@test.com', role: 'artist' }) {
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AuthContext.Provider value={{ user: user as never, loading: false, refresh: async () => {} }}>
                <MemoryRouter initialEntries={[path]}>
                    <Routes>
                        <Route path="dashboard/sales" element={<SalesPage />} />
                        <Route path="dashboard/artworks/:slug/sell" element={<SellPage />} />
                        <Route path="*" element={null} />
                    </Routes>
                    <Address />
                </MemoryRouter>
            </AuthContext.Provider>
        </QueryClientProvider>,
    );
}
const press = (name: string, from: Pick<typeof screen, 'getByRole'> = screen) => fireEvent.click(from.getByRole('button', { name }));
const write = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
    vi.resetAllMocks();
    lots = [LOT];
    mockGet.mockImplementation(async (url: string) => {
        if (url === '/artworks/forest') return { data: { id: 3, title: 'Forest', slug: 'forest', status: 'listed' } };
        if (url === '/my/lots') return { data: { data: lots, meta: { current_page: 1, last_page: 1, per_page: 25, total: lots.length } } };
        throw new Error(`Unexpected ${url}`);
    });
    mockPost.mockResolvedValue({ data: {} }); mockPatch.mockResolvedValue({ data: {} });
});

describe('my sales', () => {
    it('offers to sell a work again when the payment was given back and it is still theirs', async () => {
        lots = [{ ...LOT, status: 'sold', refunded: true, can_sell_again: true }, { ...LOT, id: 6, status: 'sold', refunded: true }, { ...LOT, id: 5, status: 'sold' }];
        show();
        expect(await screen.findAllByText('The payment was given back to the buyer.')).toHaveLength(2);
        expect(screen.getAllByRole('link', { name: 'Sell it again' }).map((link) => link.getAttribute('href'))).toEqual(['/dashboard/artworks/forest/sell']);
    });

    it('tells for what a work was sold, and whether the buyer has paid', async () => {
        const sold = (id: number, price_cents: number | null, progress: NonNullable<LotForSale['sale']>['progress']): LotForSale => ({ ...LOT, id, status: 'sold', sale: { price_cents, progress } });
        lots = [sold(1, 40000, 'unpaid'), sold(2, 40000, 'paid'), sold(3, 40000, 'shipped'), sold(4, 40000, 'delivered'), sold(5, null, null), sold(6, 40000, 'disputed')];
        show();
        expect(await screen.findByText('Sold for €400.00. The buyer has not paid yet.')).toBeInTheDocument();
        for (const text of ['Sold for €400.00. The buyer has paid.', 'Sold for €400.00. The work is on its way to the buyer.', 'Sold for €400.00. The buyer has the work.', 'Sold.', 'Sold for €400.00. There is a problem with the payment.']) expect(screen.getByText(text)).toBeInTheDocument();
    });

    it('submits a draft only after a question, and shows what happens next', async () => {
        show();
        expect(await screen.findByText('Starting bid €100.00, Reserve price €250.50')).toBeInTheDocument();
        press('Submit: Forest');
        expect(mockPost).not.toHaveBeenCalled();
        lots = [{ ...LOT, status: 'submitted' }];
        press('Submit', within(screen.getByRole('form', { name: 'Submit: Forest' })));
        expect(await screen.findByText('We are checking it.')).toBeInTheDocument();
        expect(mockPost.mock.calls).toEqual([['/art-lots/7/transitions/submit']]);
        expect(screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual(['Take back: Forest']);
    });

    it('takes a lot back, unless somebody may still win it', async () => {
        const named = (id: number, title: string, more: Partial<LotForSale>) => ({ ...LOT, id, artwork: { ...LOT.artwork, title }, ...more });
        lots = [
            named(7, 'Forest', { status: 'active', sale_mode: 'sell_now', open_offers: 2 }), named(8, 'Sea', { status: 'catalogued', auction: { ...AUCTION, item_status: 'pending' } }),
            named(9, 'Hill', { status: 'active', auction: { ...AUCTION, item_status: 'open' } }), named(10, 'Lake', { status: 'sold' }), named(11, 'Sky', { status: 'catalogued', auction: { ...AUCTION, item_status: 'passed' } }),
        ];
        show();
        fireEvent.click(await screen.findByRole('button', { name: 'Take back: Forest' }));
        expect(screen.getAllByRole('button', { name: /^Take back/ }).map((button) => button.getAttribute('aria-label') ?? button.textContent)).toEqual(['Take back', 'Take back: Sky']);
        const question = screen.getByRole('form', { name: 'Take back: Forest' });
        expect(question).toHaveTextContent('This ends the sale and refuses the offers that wait.');
        lots = [{ ...LOT, status: 'archived' }];
        fireEvent.click(within(question).getByRole('button', { name: 'Take back' }));
        expect(await screen.findByText('This sale has ended.')).toBeInTheDocument();
        expect(mockPost.mock.calls).toEqual([['/art-lots/7/transitions/withdraw']]);
    });

    it('changes a draft in place', async () => {
        show();
        fireEvent.click(await screen.findByRole('button', { name: 'Change: Forest' }));
        expect(screen.getByLabelText(/Reserve price/)).toHaveValue('250.50');
        write(/Reserve price/, '300');
        press('Save');
        await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument());
        expect(mockPatch.mock.calls).toEqual([['/art-lots/7', { sale_mode: 'auction', starting_bid_cents: 10_000, reserve_price_cents: 30_000, buy_now_price_cents: null }]]);
    });

    it.each([['Sell at this price', 'waive', /Sell for €200\.00\?/], ['Decline the bid', 'decline', /You keep the work/]])('a bid below the reserve: %s', async (label, step, question) => {
        lots = [{ ...LOT, status: 'active', auction: { ...AUCTION, item_status: 'reserve_not_met' }, waiting_bid: { reserve_id: 9, amount_cents: 20_000, counter_offer_cents: null } }];
        show();
        expect(await screen.findByText(/The highest bid was €200\.00, below your reserve price/)).toBeInTheDocument();
        press(`${label}: Forest`);
        expect(screen.getByText(question)).toBeInTheDocument();
        press(label, within(screen.getByRole('form', { name: `${label}: Forest` })));
        await waitFor(() => expect(mockPost.mock.calls).toEqual([[`/reserves/9/${step}`]]));
    });

    it('a bid can only be declined after a counter-offer', async () => {
        lots = [{ ...LOT, status: 'active', auction: { ...AUCTION, item_status: 'reserve_not_met' }, waiting_bid: { reserve_id: 9, amount_cents: 20_000, counter_offer_cents: 22_000 } }];
        show();
        expect(await screen.findByText(/below your reserve price\. The bidder was asked for €220\.00\./)).toBeInTheDocument();
        expect(screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual(['Decline the bid: Forest']);
    });

    it('says where a lot is', async () => {
        const row = (id: number, more: Partial<LotForSale>) => ({ ...LOT, id, ...more });
        lots = [
            row(1, { status: 'catalogued' }), row(2, { status: 'active', auction: { ...AUCTION, item_status: 'open' } }), row(3, { status: 'catalogued', auction: { ...AUCTION, item_status: 'pending' } }),
            row(4, { status: 'active', sale_mode: 'sell_now', open_offers: 2 }), row(5, { status: 'sold', auction: { ...AUCTION, item_status: 'canceled' } }),
            row(6, { status: 'catalogued', auction: { ...AUCTION, item_status: 'passed' } }), row(7, { status: 'active', sale_mode: 'hybrid', auction: { ...AUCTION, item_status: 'reserve_not_met' } }),
        ];
        show();
        const text = (await screen.findAllByRole('listitem')).map((item) => item.textContent);
        expect(text).toEqual([
            expect.stringContaining('It is waiting for an auction.'), expect.stringMatching(/The bidding ends on 9 Jan 2027/), expect.stringMatching(/The bidding starts on 5 Jan 2027/),
            expect.stringContaining('2 offers wait for your answer'), expect.stringContaining('Sold.'),
            expect.stringContaining('It was not sold in the auction “Winter”. It can join another one.'), expect.stringContaining('It was not sold in the auction “Winter”. Buyers can make an offer now.'),
        ]);
        // An auction that ended without a sale is not named as the one it is in.
        expect(text.map((row) => row!.includes('Auction: Winter'))).toEqual([false, true, true, false, false, false, false]);
    });

    it('needs somebody who is signed in, and has a hint when there is nothing', async () => {
        lots = [];
        show();
        expect(await screen.findByText('Nothing for sale yet')).toBeInTheDocument();
        mockGet.mockClear();
        show('/dashboard/sales', null);
        expect(screen.getByRole('link', { name: 'Sign in' })).toBeInTheDocument();
        expect(mockGet).not.toHaveBeenCalled();
    });
});

describe('putting a work up for sale', () => {
    it('makes a draft with whole cents, and opens my sales', async () => {
        show('/dashboard/artworks/forest/sell');
        await screen.findByRole('heading', { name: 'Sell “Forest”' });
        expect(screen.queryByLabelText(/Fixed price/)).not.toBeInTheDocument();
        write(/Starting bid/, '100'); write(/Reserve price/, '250,5');
        press('Save');
        await waitFor(() => expect(screen.getByTestId('address')).toHaveTextContent('/dashboard/sales'));
        expect(mockPost.mock.calls).toEqual([['/art-lots', { artwork_id: 3, sale_mode: 'auction', starting_bid_cents: 10_000, reserve_price_cents: 25_050, buy_now_price_cents: null }]]);
    });

    it('sends no price of a way of selling that was not chosen', async () => {
        show('/dashboard/artworks/forest/sell');
        await screen.findByRole('heading', { name: 'Sell “Forest”' });
        write(/Reserve price/, '250');
        fireEvent.click(screen.getByLabelText(/^Directly/));
        write(/Fixed price/, '900');
        press('Save');
        await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/art-lots', { artwork_id: 3, sale_mode: 'sell_now', starting_bid_cents: null, reserve_price_cents: null, buy_now_price_cents: 90_000 }));
    });

    it('refuses prices that make no sense', async () => {
        show('/dashboard/artworks/forest/sell');
        await screen.findByRole('heading', { name: 'Sell “Forest”' });
        const refused = async (message: RegExp) => { press('Save'); expect(await screen.findByRole('alert')).toHaveTextContent(message); };
        write(/Starting bid/, '1e3');
        await refused(/Starting bid: please write an amount/);
        write(/Starting bid/, '100'); write(/Reserve price/, '50');
        await refused(/below the starting bid/);
        fireEvent.click(screen.getByLabelText(/^Both/));
        write(/Reserve price/, '500'); write(/Fixed price/, '400');
        await refused(/The fixed price is below/);
        expect(mockPost).not.toHaveBeenCalled();
    });

    it('keeps the form when the server refuses', async () => {
        mockPost.mockRejectedValue(Object.assign(new Error('x'), { isAxiosError: true, response: { status: 422, data: { message: 'This artwork is already for sale.' } } }));
        show('/dashboard/artworks/forest/sell');
        await screen.findByRole('heading', { name: 'Sell “Forest”' });
        write(/Starting bid/, '100');
        press('Save');
        expect(await screen.findByText('This artwork is already for sale.')).toBeInTheDocument();
        expect(screen.getByLabelText(/Starting bid/)).toHaveValue('100');
    });
});
