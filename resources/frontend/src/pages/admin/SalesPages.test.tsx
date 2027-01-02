import { AxiosError, type AxiosResponse } from 'axios';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@/context/AuthContext';
import type { AuthUser } from '@/lib/auth';
import AdminArea from './AdminArea';

const { mockGet, mockPost, mockPatch } = vi.hoisted(() => ({ mockGet: vi.fn(), mockPost: vi.fn(), mockPatch: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/api')>(), api: { get: mockGet, post: mockPost, patch: mockPatch } }));

const DATE = '2026-12-30T10:00:00Z';
const refused = (status: number, data: object) => new AxiosError('refused', undefined, undefined, null, { status, data } as AxiosResponse);
const list = (rows: unknown[], meta = {}) => ({ data: { data: rows, meta: { current_page: 1, last_page: 1, per_page: 25, total: rows.length, ...meta } } });
const Address = () => <output data-testid="address">{useLocation().pathname + useLocation().search}</output>;

function show(path: string, role: AuthUser['role'] | null = 'admin') {
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AuthContext.Provider value={{ user: role && { id: 1, name: 'Boss', email: 'b@test.com', role }, loading: false, refresh: async () => {} }}>
                <MemoryRouter initialEntries={[path]}>
                    <Routes><Route path="admin/*" element={<AdminArea />} /></Routes>
                    <Address />
                </MemoryRouter>
            </AuthContext.Provider>
        </QueryClientProvider>,
    );
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
/** The question or the text field that a button opened. */
const form = (name: string) => within(screen.getByRole('form', { name }));

beforeEach(() => { vi.resetAllMocks(); mockGet.mockResolvedValue({ data: { ...list([]).data, balances: [] } }); mockPost.mockResolvedValue({ data: {} }); mockPatch.mockResolvedValue({ data: {} }); });

const SALE = {
    id: 5, currency: 'EUR', price_cents: 7000, updated_at: DATE, artwork: { id: 1, title: 'Sea', slug: 'sea' }, seller: { id: 7, name: 'Ana', email: 'ana@test.com' }, gallery: null,
    buyer: { id: 9, name: 'Bo', email: 'bo@test.com' },
};
const LOT = {
    ...SALE, lot_number: 4, fulfillment_status: 'preparing', payment_deadline: null, auction: { id: 3, title: 'Winter' },
    delivery: { shipping_name: 'Bo B', shipping_line1: 'Street 1', shipping_line2: null, shipping_city: 'Sofia', shipping_postal_code: '1000', shipping_country: 'BG', carrier: null, tracking_number: null, shipped_at: null, delivered_at: null, notes: null },
};

describe('deliveries', () => {
    it('shows the address, and records who carries the work', async () => {
        mockGet.mockResolvedValue(list([LOT]));
        show('/admin/deliveries?fulfillment_status=preparing');
        fireEvent.click(await screen.findByRole('button', { name: 'Details of number 5' }));
        expect(screen.getByText(/Street 1/)).toHaveTextContent('Bo B Street 1 1000 Sofia Bulgaria');
        expect(screen.getByRole('link', { name: 'bo@test.com' })).toHaveAttribute('href', 'mailto:bo@test.com');
        expect(screen.getByRole('link', { name: 'ana@test.com' })).toBeInTheDocument();
        press('Record the shipment: Sea');
        const shipment = form('Record the shipment: Sea');
        fireEvent.change(shipment.getByLabelText('Carrier'), { target: { value: ' DHL ' } });
        fireEvent.change(shipment.getByLabelText('Tracking number'), { target: { value: 'X1' } });
        mockPost.mockRejectedValueOnce(refused(422, { message: 'The buyer disputes this payment.' }));
        fireEvent.click(shipment.getByRole('button', { name: 'It was shipped' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('The buyer disputes this payment.');
        mockGet.mockResolvedValue(list([{ ...LOT, fulfillment_status: 'shipped' }]));
        fireEvent.click(shipment.getByRole('button', { name: 'It was shipped' }));
        press(await screen.findByRole('button', { name: 'Delivered: Sea' }).then(() => 'Delivered: Sea'));
        expect(mockPost).toHaveBeenLastCalledWith('/auction-items/5/ship', { carrier: 'DHL', tracking_number: 'X1' });
        fireEvent.click(form('Delivered: Sea').getByRole('button', { name: 'Delivered' }));
        await waitFor(() => expect(mockPost).toHaveBeenLastCalledWith('/auction-items/5/confirm-delivery'));
    });

    it('nothing can be sent before the buyer has paid and given an address', async () => {
        mockGet.mockResolvedValue(list([{ ...LOT, fulfillment_status: 'paid', delivery: null }, { ...LOT, id: 6, fulfillment_status: 'awaiting_payment', delivery: null }]));
        show('/admin/deliveries');
        fireEvent.click(await screen.findByRole('button', { name: 'Details of number 5' }));
        expect(screen.getByText('The buyer has not given it yet.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Record the shipment|Delivered/ })).not.toBeInTheDocument();
    });

    it.each(['/admin/deliveries', '/admin/direct-sales'])('%s: nothing is sent when the payment was given back', async (page) => {
        mockGet.mockResolvedValue(list([{ ...LOT, fulfillment_status: 'preparing', status: 'paid', notes: null, created_at: DATE, stopped: 'refunded' }]));
        show(page);
        fireEvent.click(await screen.findByRole('button', { name: 'Details of number 5' }));
        expect(screen.getByText('The payment was given back. Do not send the work.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Record the shipment|Delivered/ })).not.toBeInTheDocument();
    });

    it('a direct sale is sent to the address of the buyer, or fetched without a shipment', async () => {
        const sale = { ...SALE, status: 'paid', notes: null, created_at: DATE };
        mockGet.mockResolvedValue(list([{ ...sale, delivery: null }]));
        show('/admin/direct-sales');
        fireEvent.click(await screen.findByRole('button', { name: 'Details of number 5' }));
        expect(screen.getByText('The buyer has not given it yet.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Record the shipment/ })).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Delivered: Sea' }));
        expect(screen.getByText(/no shipment was recorded/)).toBeInTheDocument();
        cleanup();

        mockGet.mockResolvedValue(list([{ ...sale, delivery: LOT.delivery }]));
        show('/admin/direct-sales');
        fireEvent.click(await screen.findByRole('button', { name: 'Record the shipment: Sea' }));
        const shipment = form('Record the shipment: Sea');
        fireEvent.change(shipment.getByLabelText('Carrier'), { target: { value: ' DHL ' } });
        fireEvent.change(shipment.getByLabelText('Tracking number'), { target: { value: 'X1' } });
        fireEvent.click(shipment.getByRole('button', { name: 'It was shipped' }));
        await waitFor(() => expect(mockPost).toHaveBeenLastCalledWith('/sell-now-offers/5/ship', { carrier: 'DHL', tracking_number: 'X1' }));
    });

    it.each([['paid', 'Delivered', 'confirm-delivery'], ['delivered', 'Close the sale', 'close']])('a direct sale that is %s: %s', async (status, label, path) => {
        mockGet.mockResolvedValue(list([{ ...SALE, status, notes: null, created_at: DATE }]));
        show('/admin/direct-sales');
        fireEvent.click(await screen.findByRole('button', { name: `${label}: Sea` }));
        expect(mockPost).not.toHaveBeenCalled();
        fireEvent.click(form(`${label}: Sea`).getByRole('button', { name: label }));
        await waitFor(() => expect(mockPost).toHaveBeenCalledWith(`/sell-now-offers/5/${path}`));
    });
});
