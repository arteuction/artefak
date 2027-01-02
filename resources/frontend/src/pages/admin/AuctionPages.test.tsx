import { AxiosError, type AxiosResponse } from 'axios';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@/context/AuthContext';
import { time } from '@/lib/format';
import AdminArea from './AdminArea';

const { mockGet, mockPost, mockPatch, mockDelete } = vi.hoisted(() => ({ mockGet: vi.fn(), mockPost: vi.fn(), mockPatch: vi.fn(), mockDelete: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/api')>(), api: { get: mockGet, post: mockPost, patch: mockPatch, delete: mockDelete } }));

// Not UTC, or a wrong conversion would give the right times. Winter is two hours ahead.
vi.hoisted(() => { vi.stubEnv('TZ', 'Europe/Sofia'); });

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const RULES = { id: 3, name: 'House rules', reserve_enabled: true, default_bid_increment_cents: 1000, proxy_bid_enabled: false, max_bid_policy: 'disabled', tie_policy: 'first_wins' };
const work = (id: number, title: string) => ({ id, title, slug: `work-${id}`, artist: { id: 9, name: 'Ana' } });
const ITEM = { id: 11, lot_number: 1, status: 'pending', bid_increment_cents: null, bids: 0, highest_bid_cents: null, artwork: work(1, 'Sea'), lot: { id: 21, status: 'active', starting_bid_cents: 5000, reserve_price_cents: 20000 } };
const AUCTION = { id: 4, title: 'Winter', description: null as string | null, status: 'draft', currency: 'EUR', starts_at: inDays(1), ends_at: inDays(2), ruleset_id: 3, ruleset: RULES, items: [ITEM] as object[] };
const FREE = { id: 22, status: 'active', starting_bid_cents: null, reserve_price_cents: null, artwork: work(2, 'Forest'), undecided: null as object | null };

/** What the server answers now. A test changes it after each step. */
let auction: typeof AUCTION; let free: typeof FREE[]; let rules: typeof RULES[];
const Address = () => <output data-testid="address">{useLocation().pathname}</output>;

function show(path: string) {
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AuthContext.Provider value={{ user: { id: 1, name: 'Boss', email: 'b@test.com', role: 'admin' }, loading: false, refresh: async () => {} }}>
                <MemoryRouter initialEntries={[path]}>
                    <Routes><Route path="admin/*" element={<AdminArea />} /></Routes>
                    <Address />
                </MemoryRouter>
            </AuthContext.Provider>
        </QueryClientProvider>,
    );
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const confirm = (name: string, label: string) => fireEvent.click(within(screen.getByRole('form', { name })).getByRole('button', { name: label }));
const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
    vi.resetAllMocks();
    auction = AUCTION; free = [FREE]; rules = [RULES];
    mockGet.mockImplementation(async (url: string) => {
        if (url === '/admin/rulesets') return { data: { data: rules } };
        if (url === '/admin/auctions/4') return { data: { data: auction } };
        if (url === '/admin/auctions/4/available-lots') return { data: { data: free, meta: { total: free.length } } };
        return { data: { data: [], meta: { current_page: 1, last_page: 1, per_page: 25, total: 0 } } };
    });
    for (const mock of [mockPost, mockPatch, mockDelete]) mock.mockResolvedValue({ data: { data: { id: 4 } } });
});

describe('a new auction', () => {
    it('is created with the times of this computer, and opens', async () => {
        show('/admin/auctions');
        fireEvent.click(await screen.findByRole('link', { name: 'New auction' }));
        fireEvent.change(await screen.findByLabelText('Title'), { target: { value: ' Winter ' } });
        fill('Start', '2027-02-02T18:00'); fill('End', '2027-02-01T18:00'); fill('Rules', '3');
        press('Create');
        expect(screen.getByRole('alert')).toHaveTextContent('The end must be after the start.');
        expect(mockPost).not.toHaveBeenCalled();
        fill('End', '');
        fireEvent.submit(screen.getByLabelText('End').closest('form')!); // as for a date that the browser takes and JavaScript does not
        expect(screen.getByRole('alert')).toHaveTextContent('Please look at the dates again.');
        fill('End', '2027-02-03T18:00');
        press('Create');
        expect(await screen.findByRole('heading', { level: 1, name: 'Winter' })).toBeInTheDocument();
        expect(screen.getByTestId('address')).toHaveTextContent('/admin/auctions/4');
        expect(mockPost.mock.calls).toEqual([['/admin/auctions', {
            title: 'Winter', description: null, starts_at: '2027-02-02T16:00:00.000Z', ends_at: '2027-02-03T16:00:00.000Z', ruleset_id: 3,
        }]]);
    });
});

describe('an auction', () => {
    it('goes from the draft to the end, one confirmed step after the other', async () => {
        show('/admin/auctions/4');
        const next = async (button: string, about: string, body: object | undefined, name: string, status: string, change: object = {}) => {
            fireEvent.click(await screen.findByRole('button', { name: `${button}: Winter` }));
            expect(screen.getByRole('form', { name: `${button}: Winter` })).toHaveAccessibleDescription(expect.stringContaining(about));
            expect(mockPost).not.toHaveBeenCalled();
            auction = { ...auction, status, ...change };
            confirm(`${button}: Winter`, button);
            await waitFor(() => expect(mockPost.mock.calls).toEqual([[`/admin/auctions/4/${name}`, body]]));
            mockPost.mockClear();
        };
        await next('Publish', 'Nobody can bid yet.', undefined, 'publish', 'published');
        await next('Start the bidding', `It was announced for ${time(AUCTION.starts_at)}, which is still to come.`, undefined, 'open', 'live', { items: [{ ...ITEM, status: 'open', bids: 2, highest_bid_cents: 7000 }] });
        expect(await screen.findByText(/70\.00.*\(2 bids\)/)).toBeInTheDocument();
        // Nothing can be changed while people bid.
        for (const name of [/Remove/, /^Add/, /Change title/]) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
        await next('Close the auction', '1 lot is still open', undefined, 'close', 'closed', { items: [{ ...ITEM, status: 'sold', bids: 2, highest_bid_cents: 7000 }] });
        await waitFor(() => expect(screen.queryByRole('button', { name: /Winter/ })).not.toBeInTheDocument());
    });

    it('takes a published auction back, and changes only what was changed', async () => {
        auction = { ...AUCTION, status: 'published', description: 'Old', starts_at: '2027-02-02T16:00:30.000Z', ends_at: '2027-07-02T16:00:00.000Z' };
        rules = []; // an older list, without the rules that a colleague has just chosen
        show('/admin/auctions/4');
        fireEvent.click(await screen.findByRole('button', { name: 'Change title, times or rules' }));
        expect(await screen.findByLabelText('Start')).toHaveValue('2027-02-02T18:00');
        expect(screen.getByLabelText('End')).toHaveValue('2027-07-02T19:00'); // summer
        expect(screen.getByLabelText('Rules')).toHaveValue('3');
        fill('Title', 'Late winter');
        press('Save');
        await waitFor(() => expect(mockPatch.mock.calls).toEqual([['/admin/auctions/4', { title: 'Late winter' }]]));
        fireEvent.click(await screen.findByRole('button', { name: 'Change title, times or rules' }));
        fill('Rules', ''); fill('End', '2027-07-03T19:00');
        press('Save');
        await waitFor(() => expect(mockPatch).toHaveBeenLastCalledWith('/admin/auctions/4', { ruleset_id: null, ends_at: '2027-07-03T16:00:00.000Z' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Take back: Winter' }));
        confirm('Take back: Winter', 'Take back');
        await waitFor(() => expect(mockPatch).toHaveBeenLastCalledWith('/admin/auctions/4', { status: 'draft' }));
    });

    it('says before the end who gets what', async () => {
        const open = (lot_number: number, highest_bid_cents: number | null, reserve_price_cents: number | null) =>
            ({ ...ITEM, id: 10 + lot_number, lot_number, status: 'open', highest_bid_cents, lot: { ...ITEM.lot, reserve_price_cents } });
        auction = { ...AUCTION, status: 'live', items: [open(1, 7000, 20000), open(2, 20000, 20000), open(3, 500, null), open(4, null, null), { ...open(5, 900, null), status: 'sold' }] };
        show('/admin/auctions/4');
        fireEvent.click(await screen.findByRole('button', { name: 'Close the auction: Winter' }));
        const question = () => screen.getByRole('form', { name: 'Close the auction: Winter' });
        expect(question()).toHaveAccessibleDescription(`4 lots are still open, and the end was announced for ${time(auction.ends_at)}. 2 lots go to the highest bidder now. 1 lot has a bid below the reserve price: the seller decides. 1 lot has no bid and will not be sold. This cannot be taken back.`);
    });

    it('an open question does not turn into the question of another step', async () => {
        const changed = [{ ...FREE, id: 23, artwork: work(3, 'Hill') }];
        show('/admin/auctions/4');
        fireEvent.click(await screen.findByRole('button', { name: 'Publish: Winter' }));
        const add = await screen.findByRole('button', { name: 'Add: Forest' });
        auction = { ...AUCTION, status: 'live', items: [{ ...ITEM, status: 'open' }] }; free = changed; // a colleague was faster
        fireEvent.click(add); // reads everything again
        expect(await screen.findByRole('button', { name: 'Close the auction: Winter' })).toBeInTheDocument();
        expect(screen.queryByRole('form', { name: /Winter/ })).not.toBeInTheDocument();
    });

    it('cannot be published without a lot, and says when reserve prices do not count', async () => {
        auction = { ...AUCTION, items: [] };
        show('/admin/auctions/4');
        expect(await screen.findByText(/Add at least one lot/)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Publish/ })).not.toBeInTheDocument();
        expect(screen.queryByText(/reserve price, but/)).not.toBeInTheDocument();
        auction = { ...AUCTION, ruleset_id: null as any, ruleset: null as any };
        fireEvent.click(await screen.findByRole('button', { name: 'Add: Forest' }));
        expect(await screen.findByText(/Lot 1 has a reserve price, but the rules of this auction ignore them\. .* or remove the lot\. Until then the auction cannot be published\./)).toBeInTheDocument();
    });

    it('adds and removes lots, and asks before it declines a bid', async () => {
        const waiting = { ...FREE, id: 23, artwork: work(3, 'Hill'), undecided: { auction: { id: 2, title: 'Autumn' }, highest_bid_cents: 9000 } };
        free = [FREE, waiting];
        show('/admin/auctions/4');
        const step = await screen.findByLabelText('Smallest step between bids, for the next lot (EUR)');
        fireEvent.change(step, { target: { value: '0.5' } });
        expect(screen.getByRole('alert')).toHaveTextContent('at least 1.00');
        expect(await screen.findByRole('button', { name: 'Add: Forest' })).toBeDisabled();
        fireEvent.change(step, { target: { value: '2.50' } });
        press('Add: Forest');
        await waitFor(() => expect(mockPost).toHaveBeenLastCalledWith('/admin/auctions/4/items', { art_lot_id: 22, bid_increment_cents: 250 }));
        await waitFor(() => expect(step).toHaveValue('')); // the step was for that lot only
        press('Add: Hill');
        expect(screen.getByRole('form', { name: 'Add: Hill' })).toHaveAccessibleDescription(/has not decided about the bid of .*90\.00.* in "Autumn"/);
        expect(mockPost).toHaveBeenCalledTimes(1);
        fireEvent.change(step, { target: { value: '1.000' } });
        expect(within(screen.getByRole('form', { name: 'Add: Hill' })).getByRole('button', { name: 'Add' })).toBeDisabled();
        fireEvent.change(step, { target: { value: '' } });
        confirm('Add: Hill', 'Add');
        await waitFor(() => expect(mockPost).toHaveBeenLastCalledWith('/admin/auctions/4/items', { art_lot_id: 23, decline_bid: true }));
        press('Remove: Sea');
        await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('/admin/auctions/4/items/11'));
    });

    it('says that there is no such auction', async () => {
        mockGet.mockRejectedValue(new AxiosError('refused', undefined, undefined, null, { status: 404, data: { message: 'Auction 5 not found' } } as AxiosResponse));
        show('/admin/auctions/5');
        expect(await screen.findByRole('alert')).toHaveTextContent('Auction 5 not found');
    });
});

describe('lots', () => {
    it.each([['submitted', 'Start the check', 'verify'], ['verification', 'Approve', 'approve'], ['approved', 'Put in the catalogue', 'catalogue'], ['catalogued', 'Put on sale', 'activate']])('a lot that is %s has the next step', async (status, label, step) => {
        const lot = { id: 21, status, sale_mode: 'hybrid', currency: 'EUR', artwork: work(1, 'Sea'), auction: { id: 4, title: 'Winter' }, starting_bid_cents: 5000 };
        mockGet.mockResolvedValue({ data: { data: [lot, { ...lot, id: 22, status: 'draft', artwork: work(2, 'Forest') }], meta: { current_page: 1, last_page: 1, per_page: 25, total: 2 } } });
        show('/admin/lots');
        fireEvent.click(await screen.findByRole('button', { name: `${label}: Sea` }));
        expect(screen.queryByRole('button', { name: `${label}: Forest` })).not.toBeInTheDocument();
        confirm(`${label}: Sea`, label);
        await waitFor(() => expect(mockPost.mock.calls).toEqual([[`/art-lots/21/transitions/${step}`]]));
    });
});

it('a catalogued lot that is only for an auction needs no further step', async () => {
    mockGet.mockResolvedValue({ data: { data: [{ id: 21, status: 'catalogued', sale_mode: 'auction', currency: 'EUR', artwork: work(1, 'Sea'), auction: null }], meta: { current_page: 1, last_page: 1, per_page: 25, total: 1 } } });
    show('/admin/lots');
    expect(await screen.findByText('Sea')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /: Sea/ })).not.toBeInTheDocument();
});

describe('auction rules', () => {
    it('are created and changed with whole cents', async () => {
        show('/admin/rules');
        fireEvent.click(screen.getByRole('button', { name: 'New rules' }));
        fill('Name', 'Fast'); fill('Smallest step between bids', '0.99');
        press('Create');
        expect(screen.getByRole('alert')).toHaveTextContent('at least 1.00');
        fill('Smallest step between bids', '2.5'); fill('Automatic bids', 'enabled');
        fireEvent.click(screen.getByRole('checkbox', { name: /Reserve prices count/ }));
        press('Create');
        await waitFor(() => expect(mockPost.mock.calls).toEqual([['/admin/rulesets', { name: 'Fast', default_bid_increment_cents: 250, reserve_enabled: false, proxy_bid_enabled: true, max_bid_policy: 'enabled', tie_policy: 'first_wins' }]]));
        fireEvent.click(await screen.findByRole('button', { name: 'Change House rules' }));
        expect(screen.getByLabelText('Smallest step between bids')).toHaveValue('10.00');
        press('Save');
        await waitFor(() => expect(mockPatch.mock.calls).toEqual([['/admin/rulesets/3', { name: 'House rules', default_bid_increment_cents: 1000, reserve_enabled: true, proxy_bid_enabled: false, max_bid_policy: 'disabled' }]]));
    });

    it('that a started auction uses keep their form and say why', async () => {
        rules = [{ ...RULES, proxy_bid_enabled: true, max_bid_policy: 'required' }];
        mockPatch.mockRejectedValue(new AxiosError('refused', undefined, undefined, null, { status: 422, data: { message: 'Cannot update a ruleset attached to live or closed auctions.' } } as AxiosResponse));
        show('/admin/rules');
        fireEvent.click(await screen.findByRole('button', { name: 'Change House rules' }));
        expect(screen.getByLabelText('Automatic bids')).toHaveValue('required');
        press('Save');
        expect(await screen.findByRole('alert')).toHaveTextContent('attached to live or closed auctions');
        expect(screen.getByLabelText('Name')).toHaveValue('House rules');
    });
});
