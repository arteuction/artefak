import { AxiosError, type AxiosResponse } from 'axios';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@/context/AuthContext';
import type { WonLot } from '@/lib/api';
import type { AuthUser } from '@/lib/auth';
import WonLotsPage from './WonLotsPage';

const { mockGet, mockPost } = vi.hoisted(() => ({ mockGet: vi.fn(), mockPost: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/api')>(), api: { get: mockGet, post: mockPost } }));

const st = vi.hoisted(() => ({ getStripe: vi.fn(), handleNextAction: vi.fn() }));
vi.mock('@/lib/stripe', () => ({ cardPayments: true, getStripe: st.getStripe }));

const LOT: WonLot = {
    id: 5, lot_number: 3, fulfillment_status: 'awaiting_payment', payment_status: 'authorized', payment_deadline: null, refunded: false,
    amount_cents: 123_450, currency: 'EUR', auction: { id: 7, title: 'Winter', slug: 'winter' },
    artwork: { id: 1, title: 'Sea', slug: 'sea', image_derivatives: { thumb: 'a/thumb.webp' } }, delivery: null,
};
const ADDRESS: NonNullable<WonLot['delivery']> = {
    shipping_name: 'Ana', shipping_line1: 'Main St 1', shipping_line2: null, shipping_city: 'Sofia', shipping_postal_code: '1000', shipping_country: 'BG',
    carrier: null, tracking_number: null, shipped_at: null, delivered_at: null,
};
const refused = (status: number, data: object) => new AxiosError('refused', undefined, undefined, null, { status, data } as AxiosResponse);

function show(lots: Partial<WonLot>[], user: AuthUser | null = { id: 1, name: 'Ana', email: 'a@test.com', role: 'buyer' }, last_page = 1) {
    mockGet.mockResolvedValue({ data: { data: lots.map((lot) => ({ ...LOT, ...lot })), meta: { current_page: 1, last_page, per_page: 20, total: lots.length } } });
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AuthContext.Provider value={{ user, loading: false, refresh: async () => {} }}>
                <MemoryRouter><WonLotsPage /></MemoryRouter>
            </AuthContext.Provider>
        </QueryClientProvider>,
    );
}

beforeEach(() => {
    vi.resetAllMocks();
    st.getStripe.mockResolvedValue({
        elements: () => ({ create: () => ({ on: () => {}, mount: () => {}, destroy: () => {}, focus: () => {} }) }),
        createPaymentMethod: async () => ({ paymentMethod: { id: 'pm_1' } }), handleNextAction: st.handleNextAction,
    });
});

describe('WonLotsPage', () => {
    it('asks a visitor to sign in', () => {
        show([], null);
        expect(screen.getByRole('link', { name: 'Sign in' })).toBeInTheDocument();
        expect(mockGet).not.toHaveBeenCalled();
    });

    it('shows the lot, its price and its picture, and asks for no card when nothing is open', async () => {
        show([{}]);
        expect(await screen.findByRole('link', { name: 'Sea' })).toHaveAttribute('href', '/artworks/sea');
        expect(screen.getByText('€1,234.50')).toBeInTheDocument();
        expect(screen.getByText('Winter, lot 3')).toBeInTheDocument();
        expect(document.querySelector('img')).toHaveAttribute('src', 'https://test-cdn.example/a/thumb.webp');
        expect(screen.getByText(/reserved on your card/)).toBeInTheDocument();
        expect(screen.queryByText('Your card')).not.toBeInTheDocument();
        expect(st.getStripe).not.toHaveBeenCalled();
    });

    it('says that there is nothing', async () => {
        show([]);
        expect(await screen.findByText('No won lots yet')).toBeInTheDocument();
    });

    it('confirms an expired payment again, also with the bank', async () => {
        show([{ payment_status: 'authorization_expired', payment_deadline: '2026-01-05T10:00:00Z' }]);
        expect(await screen.findByText('Your bank no longer reserves the amount. Please confirm the payment again.')).toBeInTheDocument(); // not the first deadline, which has passed
        await waitFor(() => expect(st.getStripe).toHaveBeenCalled());
        mockPost.mockRejectedValueOnce(refused(402, { code: 'confirmation_required', payment_intent_id: 'pi_1', client_secret: 's' }));
        mockPost.mockResolvedValueOnce({ data: {} });
        st.handleNextAction.mockResolvedValue({});
        fireEvent.click(screen.getByRole('button', { name: 'Confirm the payment' }));
        await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
        expect(mockPost.mock.calls).toEqual([
            ['/auction-items/5/re-authorize', { payment_method_id: 'pm_1' }], ['/auction-items/5/re-authorize', { payment_intent_id: 'pi_1' }],
        ]);
        await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(2));
    });

    it('says why the payment was refused, next to its lot', async () => {
        show([{ payment_status: 'authorization_expired' }, { id: 6, payment_status: 'authorization_expired' }]);
        await waitFor(() => expect(st.getStripe).toHaveBeenCalled());
        mockPost.mockRejectedValue(refused(402, { message: 'Card declined: Insufficient funds' }));
        fireEvent.click(screen.getAllByRole('button', { name: 'Confirm the payment' })[1]);
        const [first, second] = screen.getAllByRole('listitem');
        expect(await within(second).findByText('Card declined: Insufficient funds')).toBeInTheDocument();
        expect(within(first).queryByRole('alert')).not.toBeInTheDocument();
    });

    it('takes the address of a paid work', async () => {
        show([{ fulfillment_status: 'paid', payment_status: 'captured' }]);
        const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
        await screen.findByText(/Where should we send the work/);
        type(/^Name/, 'Ana'); type(/^Street/, 'Main St 1'); type(/^Postal/, '1000'); type(/^City/, 'Sofia'); type(/^Country/, 'BG');
        mockPost.mockResolvedValue({ data: {} });
        fireEvent.click(screen.getByRole('button', { name: 'Save address' }));
        await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/auction-items/5/shipping-address', {
            name: 'Ana', line1: 'Main St 1', line2: '', postal_code: '1000', city: 'Sofia', country: 'BG',
        }));
        await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(2));
    });

    it('asks for nothing more after a refund', async () => {
        show([{ fulfillment_status: 'paid', payment_status: 'captured', refunded: true }]);
        expect(await screen.findByText('Your payment was refunded.')).toBeInTheDocument();
        expect(screen.getByText('Refunded')).toBeInTheDocument();
        expect(screen.queryByRole('form')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^(?!Report a problem)/ })).not.toBeInTheDocument();
    });

    it('lets the winner correct the address until the work is sent', async () => {
        show([{ fulfillment_status: 'preparing', delivery: ADDRESS }]);
        expect(await screen.findByText('Bulgaria')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Change the address' }));
        expect(screen.getByLabelText(/^City/)).toHaveValue('Sofia');
        expect(screen.getByLabelText(/^Country/)).toHaveValue('BG');
    });

    it('shows where a sent work is', async () => {
        show([{ fulfillment_status: 'shipped', delivery: { ...ADDRESS, carrier: 'DHL', tracking_number: 'X1', shipped_at: '2027-01-02T00:00:00Z' } }]);
        expect(await screen.findByText('Sent with DHL. Tracking number: X1')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Change the address' })).not.toBeInTheDocument();
    });

    it('opens the next page', async () => {
        show([{}], undefined, 2);
        fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
        await waitFor(() => expect(mockGet).toHaveBeenLastCalledWith('/my/won-items', { params: { page: 2 } }));
    });
});
