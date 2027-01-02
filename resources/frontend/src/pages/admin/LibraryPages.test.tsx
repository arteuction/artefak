import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@/context/AuthContext';
import type { AuthUser } from '@/lib/auth';
import AdminArea from './AdminArea';

const { mockGet, mockPost, mockPatch, mockDelete } = vi.hoisted(() => ({ mockGet: vi.fn(), mockPost: vi.fn(), mockPatch: vi.fn(), mockDelete: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/api')>(), api: { get: mockGet, post: mockPost, patch: mockPatch, delete: mockDelete } }));

const DATE = '2026-12-30T10:00:00Z';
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

const ROW = { id: 5, title: 'Icons', slug: 'icons', status: 'draft', is_free: false, price_cents: 1250, currency: 'EUR', created_at: DATE };
const BOOK = {
    ...ROW, owner: { id: 7, name: 'Ana' }, description: 'Old', short_description: null, isbn: null, publisher: null, language: 'bg', edition: null, page_count: 90, publication_year: null,
    country_origin: null, is_featured: false, preview_pages: 0, review_note: null, category_ids: [2],
    authors: [{ id: 11, share_bps: 7000, author: { id: 7, name: 'Ana' } }], files: [{ id: 21, type: 'full', version: 1, filename: 'a.pdf', size_bytes: 2048, status: 'processing' }],
};
const CATEGORIES = [{ id: 2, name: 'Art', slug: 'art', parent_id: null, is_active: true, books: 1 }, { id: 3, name: 'Maps', slug: 'maps', parent_id: 2, is_active: false, books: 0 }];
/** The server with this book. */
const serve = (book: object = BOOK) => mockGet.mockImplementation(async (url: string) => {
    if (url === '/admin/book-categories') return { data: { data: CATEGORIES } };
    if (url === '/admin/users') return list([{ id: 8, email: 'other-bo@test.com' }, { id: 9, email: 'Bo@test.com' }]);
    return url === '/admin/books/5' ? { data: { data: book } } : list([]);
});
const fill = (within: ReturnType<typeof form>, label: string, value: string) => fireEvent.change(within.getByLabelText(label), { target: { value } });

describe('books', () => {
    it('lists them with a link, and says when the text is missing', async () => {
        mockGet.mockResolvedValue(list([{ ...ROW, authors: ['Ana', 'Bo'], files: 0, readers: 3 }]));
        show('/admin/books');
        expect(await screen.findByRole('link', { name: 'Icons' })).toHaveAttribute('href', '/admin/books/5');
        expect(screen.getByText('Ana, Bo')).toBeInTheDocument();
        expect(screen.getByText('€12.50')).toBeInTheDocument();
        expect(screen.getByText('Missing')).toBeInTheDocument();
    });

    it('creates a draft for the person with this e-mail', async () => {
        serve();
        mockPost.mockResolvedValue({ data: { data: { id: 5 } } });
        show('/admin/books/new');
        await screen.findByRole('form', { name: 'New book' });
        const book = form('New book');
        fill(book, 'Title', ' Icons '); fill(book, 'E-mail of the person who sells the book', 'bo@test.com'); fill(book, 'Price in euro', '12,5');
        fireEvent.click(book.getByRole('checkbox', { name: 'Art' }));
        fireEvent.click(book.getByRole('button', { name: 'Create as a draft' }));
        await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: 'Icons' })).toBeInTheDocument());
        expect(mockPost).toHaveBeenCalledWith('/admin/books', expect.objectContaining({ title: 'Icons', owner_id: 9, price_cents: 1250, category_ids: [2], is_free: false, page_count: null }));
    });

    it('sends only what was changed', async () => {
        serve();
        mockPatch.mockResolvedValue({ data: { data: { id: 5 } } });
        show('/admin/books/5');
        fireEvent.click(await screen.findByRole('button', { name: 'Change the description' }));
        await screen.findByRole('form', { name: 'Change the book' });
        fill(form('Change the book'), 'Description', 'New');
        fireEvent.click(form('Change the book').getByRole('button', { name: 'Save' }));
        await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/admin/books/5', { description: 'New' }));
        await waitFor(() => expect(screen.queryByRole('form', { name: 'Change the book' })).not.toBeInTheDocument());
    });

    it('asks for a new price in euro when the old one is in another currency, and keeps the old one without it', async () => {
        serve({ ...BOOK, currency: 'BGN', price_cents: 2000 });
        mockPatch.mockResolvedValue({ data: { data: { id: 5 } } });
        show('/admin/books/5');
        const save = async (fields: Record<string, string>) => {
            fireEvent.click(await screen.findByRole('button', { name: 'Change the description' }));
            await screen.findByRole('form', { name: 'Change the book' });
            for (const [label, value] of Object.entries(fields)) fireEvent.change(form('Change the book').getByLabelText(new RegExp(`^${label}`)), { target: { value } });
            fireEvent.click(form('Change the book').getByRole('button', { name: 'Save' }));
            await waitFor(() => expect(screen.queryByRole('form', { name: 'Change the book' })).not.toBeInTheDocument());
        };
        await save({ Publisher: 'Us' });
        expect(mockPatch).toHaveBeenLastCalledWith('/admin/books/5', { publisher: 'Us' });
        await save({ 'Price in euro': '20' });
        expect(mockPatch).toHaveBeenLastCalledWith('/admin/books/5', { price_cents: 2000, currency: 'EUR' });
    });

    it('says what is missing before the book can be sold, and publishes after a question', async () => {
        serve();
        show('/admin/books/5');
        expect(await screen.findByText(/It has no text yet/)).toBeInTheDocument();
        expect(screen.getByText(/shares of the authors are not 100%/)).toBeInTheDocument();
        press('Publish: Icons');
        fireEvent.click(form('Publish: Icons').getByRole('button', { name: 'Publish' }));
        await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/books/5/publish'));
    });

    it('adds an author with a share, and gives the book to a person', async () => {
        serve();
        show('/admin/books/5');
        await screen.findByRole('form', { name: 'Add an author' });
        const author = () => form('Add an author');
        fill(author(), 'E-mail', 'bo@test.com'); fill(author(), 'Share in %', '120');
        fireEvent.click(author().getByRole('button', { name: 'Add' }));
        expect(await author().findByRole('alert')).toHaveTextContent('percentage up to 100');
        fill(author(), 'Share in %', '12.5');
        fireEvent.click(author().getByRole('button', { name: 'Add' }));
        await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/books/5/authors', { author_id: 9, share_bps: 1250 }));

        const access = form('Give access');
        fill(access, 'E-mail', 'nobody@test.com');
        fireEvent.click(access.getByRole('button', { name: 'Give access' }));
        expect(await access.findByRole('alert')).toHaveTextContent('Nobody is registered with nobody@test.com.');
        fill(access, 'E-mail', 'bo@test.com');
        fireEvent.click(access.getByRole('button', { name: 'Give access' }));
        await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/books/5/grant', { user_id: 9 }));
    });

    it('sends a file to the storage and lets the server check it', async () => {
        serve({ ...BOOK, files: [] });
        const put = vi.fn().mockResolvedValue({ ok: true });
        vi.stubGlobal('fetch', put);
        mockPost.mockResolvedValue({ data: { data: { id: 31 }, upload_url: 'https://storage.test/x' } });
        show('/admin/books/5');
        await screen.findByRole('form', { name: 'Add a file' });
        const files = () => form('Add a file');
        const file = new File(['abc'], 'b.pdf', { type: 'application/pdf' });
        Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode('abc').buffer });
        // jsdom does not put a chosen file into FormData by itself
        const get = vi.spyOn(FormData.prototype, 'get').mockImplementation((name) => (name === 'file' ? file : 'full'));
        fireEvent.submit(screen.getByRole('form', { name: 'Add a file' }));
        await waitFor(() => expect(mockPost).toHaveBeenLastCalledWith('/book-files/31/complete'));
        expect(mockPost).toHaveBeenCalledWith('/books/5/files/upload-intent', {
            filename: 'b.pdf', type: 'full', mime: 'application/pdf', size_bytes: 3, sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
        });
        expect(put).toHaveBeenCalledWith('https://storage.test/x', { method: 'PUT', body: file, headers: { 'Content-Type': 'application/pdf' } });
        await waitFor(() => expect(files().getByRole('button', { name: 'Add' })).toBeEnabled());

        put.mockResolvedValue({ ok: false });
        mockPost.mockClear();
        fireEvent.submit(screen.getByRole('form', { name: 'Add a file' }));
        expect(await screen.findByText(/The storage did not take the file/)).toBeInTheDocument();
        expect(mockPost).toHaveBeenCalledTimes(1); // not completed
        get.mockRestore(); vi.unstubAllGlobals();
    });

    it('ends the access of one reader, and says that a buyer gets no money back', async () => {
        mockGet.mockResolvedValue(list([{ id: 41, source: 'paid', granted_at: DATE, revoked_at: null, book: { id: 5, title: 'Icons' }, user: { id: 9, name: 'Bo', email: 'bo@test.com' } }]));
        show('/admin/book-access?book_id=5');
        fireEvent.click(await screen.findByRole('button', { name: 'End the access: Icons for Bo' }));
        expect(screen.getByText(/gives no money back/)).toBeInTheDocument();
        expect(mockGet).toHaveBeenCalledWith('/admin/book-entitlements', { params: { book_id: '5' } });
        fireEvent.click(form('End the access: Icons for Bo').getByRole('button', { name: 'End the access' }));
        await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('/book-entitlements/41'));
    });

    it('shows a review to everybody, or removes it', async () => {
        mockGet.mockResolvedValue(list([{ id: 51, rating: 4, headline: 'Good', body: null, is_approved: false, created_at: DATE, book: { id: 5, title: 'Icons' }, user: { id: 9, name: 'Bo' } }]));
        show('/admin/book-reviews?state=waiting');
        fireEvent.click(await screen.findByRole('button', { name: 'Show to everybody: Review of Icons by Bo' }));
        await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/books/5/reviews/51/approve'));
        press('Remove: Review of Icons by Bo');
        fireEvent.click(form('Remove: Review of Icons by Bo').getByRole('button', { name: 'Remove' }));
        await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('/books/5/reviews/51'));
    });

    it('adds a category under another one, and shows a hidden one again', async () => {
        serve();
        show('/admin/book-categories');
        expect(await screen.findByText('Art / Maps, 0 books, hidden')).toBeInTheDocument();
        const category = form('New category');
        fill(category, 'Name', 'Icons'); fill(category, 'Part of', '2');
        fireEvent.click(category.getByRole('button', { name: 'Add' }));
        await waitFor(() => expect(mockPost).toHaveBeenCalledWith('/admin/book-categories', { name: 'Icons', parent_id: 2 }));
        press('Show: Maps');
        await waitFor(() => expect(mockPatch).toHaveBeenCalledWith('/admin/book-categories/3', { is_active: true }));
    });
});
