import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { AuthContext } from '@/context/AuthContext';
import type { AuthUser } from '@/lib/auth';
import AdminArea from './AdminArea';

const { mockGet, mockPost, mockPatch, mockDelete } = vi.hoisted(() => ({ mockGet: vi.fn(), mockPost: vi.fn(), mockPatch: vi.fn(), mockDelete: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/api')>(), api: { get: mockGet, post: mockPost, patch: mockPatch, delete: mockDelete } }));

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

beforeEach(() => { vi.resetAllMocks(); mockGet.mockResolvedValue({ data: { ...list([]).data, balances: [] } }); mockPost.mockResolvedValue({ data: {} }); mockPatch.mockResolvedValue({ data: {} }); mockDelete.mockResolvedValue({ data: {} }); });

const HALL = { id: 3, name: 'Old mill' };
const serve = (answers: Record<string, unknown>) => mockGet.mockImplementation(async (url: string) => (url in answers ? answers[url] : list([])));
const one = (data: unknown) => ({ data: { data } });
const fill = (inside: ReturnType<typeof form>, label: string, value: string) => fireEvent.change(inside.getByLabelText(label), { target: { value } });

it('makes a venue in a town that was searched by name', async () => {
    serve({ '/admin/localities': list([{ id: 40, name: 'Vidin (Vidin)' }]), '/admin/venues/9': one({ id: 9, name: 'Fort', slug: 'fort', type: 'state', is_active: true, address: null, locality: { id: 40, name: 'Vidin' } }) });
    mockPost.mockResolvedValue({ data: { id: 9 } });
    show('/admin/venues/new');
    const venue = form('New venue');
    fill(venue, 'Name', 'Fort'); fill(venue, 'Kind', 'state'); fill(venue, 'Latitude, for the map', '43.99'); fill(venue, 'Open on Monday, for example 10:00-18:00', '10-18');
    fill(venue, 'Search: town or village', 'vid');
    expect(fireEvent.keyDown(venue.getByLabelText('Search: town or village'), { key: 'Enter' })).toBe(false); // searches, and does not send the form
    await venue.findByRole('option', { name: 'Vidin (Vidin)' });
    expect(mockGet).toHaveBeenCalledWith('/admin/localities', { params: { q: 'vid', per_page: 50 } });
    fill(venue, 'Town or village', '40');
    press('Create');
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/venues', { name: 'Fort', type: 'state', geo_locality_id: 40, latitude: 43.99, opening_hours: { Mon: '10-18', Tue: null, Wed: null, Thu: null, Fri: null, Sat: null, Sun: null } }));
    expect(await screen.findByRole('heading', { name: 'Fort' })).toBeInTheDocument();
    expect(screen.getByTestId('address')).toHaveTextContent('/admin/venues/9');
});

const GALLERY = { id: 5, name: 'Studio', type: 'private', status: 'suspended', venue_id: 3, venue: HALL, website: 'https://a.example/', contact_email: null, legal_name: null, eik: '123', staff: [{ id: 21, user_id: 8, role: 'owner', name: 'Ana', email: 'ana@test.com' }] };

it('sends only what was changed in a gallery, and can empty a field', async () => {
    serve({ '/admin/galleries/5': one(GALLERY) });
    show('/admin/galleries/5');
    await screen.findByRole('heading', { name: 'Studio' });
    press('Change');
    const change = form('Change the gallery');
    expect(change.getByLabelText('Status')).toHaveValue('suspended');
    expect(change.getByLabelText('Venue')).toHaveValue('3');
    fill(change, 'Company number (EIK)', ''); fill(change, 'Venue', '');
    press('Save');
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/galleries/5', { venue_id: null, eik: null }));
    await waitFor(() => expect(screen.queryByRole('form', { name: 'Change the gallery' })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Change' })).toHaveFocus();
});

it('changes the staff of a gallery', async () => {
    serve({ '/admin/galleries/5': one(GALLERY), '/admin/users': list([{ id: 9, email: 'bo@test.com' }]) });
    show('/admin/galleries/5');
    await screen.findByText(/ana@test.com/);
    const add = form('Add a person');
    fill(add, 'E-mail', 'bo@test.com'); fill(add, 'Role', 'curator');
    fireEvent.click(add.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/galleries/5/staff', { user_id: 9, role: 'curator' }));
    const role = form('Role of Ana, now owner');
    fill(role, 'Role', 'finance');
    fireEvent.click(role.getByRole('button', { name: 'Change the role' }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/galleries/5/staff/21', { role: 'finance' }));
    press('Remove: Ana');
    fireEvent.click(form('Remove: Ana').getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('/galleries/5/staff/8'));
});

it('gives an exhibition labels with codes, and keeps its days when only the title changes', async () => {
    const label = { id: 31, title: 'The sea', description: null, sort_order: 1, is_active: true, address: 'https://x.example/metro/scan?token=a', artwork: { id: 2, title: 'Sea', slug: 'sea', status: 'draft', artist: { id: 1, name: 'Ana' } } };
    serve({
        '/admin/exhibitions/6': one({ id: 6, title: 'Spring', starts_at: '2027-03-01T09:00:00Z', ends_at: '2027-04-01T00:00:00Z', is_active: false, description: 'One\r\nTwo ', venue: HALL, labels: [label] }),
        '/admin/artworks': list([{ id: 2, title: 'Sea', artist: { id: 1, name: 'Ana' } }, { id: 3, title: 'Sea', artist: { id: 1, name: 'Ana' } }]), '/admin/labels/31/code': { data: { svg: '<svg/>' } },
    });
    URL.createObjectURL = vi.fn(() => 'blob:x'); URL.revokeObjectURL = vi.fn();
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    show('/admin/exhibitions/6');
    expect(await screen.findByText('The sea (Sea, Ana)')).toBeInTheDocument();
    expect(screen.getByText(/The code opens nothing/)).toBeInTheDocument();
    press('Save the QR code: The sea');
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    click.mockRestore();

    const add = form('Add a label');
    fill(add, 'Search: artwork', 'sea');
    await add.findByRole('option', { name: 'Sea, Ana, number 2' });
    fill(add, 'Artwork', '2');
    fireEvent.click(add.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/admin/exhibitions/6/labels', { artwork_id: 2, title: null }));

    press('Change');
    fill(form('Change the exhibition'), 'Title', 'Summer');
    press('Save');
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/exhibitions/6', { title: 'Summer' }));
});

it('publishes a route and puts a stop at its end', async () => {
    serve({
        '/admin/artmetro/routes/4': one({ id: 4, title: 'Centre', difficulty: 'easy', walking_distance_km: 2.5, accessible: false, description: null, is_published: false, stops: [{ id: 1, sort_order: 2, notes: 'Start', venue: HALL }] }),
        '/admin/venues': list([{ id: 7, name: 'Fort' }]),
    });
    show('/admin/routes/4');
    await screen.findByText(/Start/);
    press('Publish: Centre');
    fireEvent.click(form('Publish: Centre').getByRole('button', { name: 'Publish' }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/admin/artmetro/routes/4/publish', { is_published: true }));
    const add = form('Add a stop');
    expect(add.getByLabelText('Place in the order')).toHaveValue(3);
    fill(add, 'Search: venue', 'fort');
    await add.findByRole('option', { name: 'Fort' });
    fill(add, 'Venue', '7');
    fireEvent.click(add.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/admin/artmetro/routes/4/stops', { venue_id: 7, sort_order: 3, notes: null }));
});

it('lists them with links, and says why a page cannot be shown', async () => {
    mockGet.mockResolvedValue(list([{ id: 5, name: 'Studio', slug: 's', type: 'private', status: 'active', venue: HALL, staff: 2 }]));
    show('/admin/galleries');
    expect(await screen.findByRole('link', { name: 'Studio' })).toHaveAttribute('href', '/admin/galleries/5');
    expect(screen.getByRole('link', { name: 'Old mill' })).toHaveAttribute('href', '/admin/venues/3');
});

it('says so when the record cannot be loaded', async () => {
    mockGet.mockRejectedValue(new Error('down'));
    show('/admin/venues/9');
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
});
