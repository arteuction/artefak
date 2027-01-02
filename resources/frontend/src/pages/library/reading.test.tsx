import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AxiosError } from 'axios';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@/context/AuthContext';
import type { AuthUser } from '@/lib/auth';
import LibraryHomePage from './LibraryHomePage';
import MyBooksPage from './MyBooksPage';

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/api')>(), api: { get: mockGet } }));

const ANA: AuthUser = { id: 1, name: 'Ana', email: 'a@test.com', role: 'buyer' };
const show = (page: ReactNode, user: AuthUser | null = ANA) => render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AuthContext.Provider value={{ user, loading: false, refresh: async () => {} }}><MemoryRouter>{page}</MemoryRouter></AuthContext.Provider>
    </QueryClientProvider>,
);
const list = (data: object[], last = 1) => ({ data: { data, meta: { current_page: 1, last_page: last, per_page: 20, total: data.length } } });
const ENTRY = { id: 8, source: 'paid', granted_at: '2026-05-04T10:00:00Z', books: { id: 7, title: 'Nature', slug: 'nature', language: 'bg', page_count: 90, has_page: true } };

beforeEach(() => vi.resetAllMocks());

describe('MyBooksPage', () => {
    it('lists the books, also one that has no page any more', async () => {
        mockGet.mockResolvedValue(list([ENTRY, { ...ENTRY, id: 9, source: 'admin', books: { ...ENTRY.books, id: 10, title: 'Old', has_page: false } }]));
        show(<MyBooksPage />);
        expect(await screen.findByRole('link', { name: 'Nature' })).toHaveAttribute('href', '/library/nature');
        expect(mockGet).toHaveBeenCalledWith('/my-books', { params: { page: 1 } });
        expect(screen.getByText(/^Bought on 4 May 2026/)).toBeInTheDocument();
        expect(screen.getByText('Old')).toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'Old' })).not.toBeInTheDocument();
    });

    it('downloads a book, or shows why not', async () => {
        const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        mockGet.mockResolvedValueOnce(list([ENTRY])).mockResolvedValueOnce({ data: { url: 'https://files.test/a' } })
            .mockRejectedValueOnce(new AxiosError('x', undefined, undefined, undefined, { status: 404, data: { message: 'No file yet.' } } as never));
        show(<MyBooksPage />);
        const button = await screen.findByRole('button', { name: 'Download: Nature' });
        fireEvent.click(button);
        await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
        expect(mockGet).toHaveBeenLastCalledWith('/my-books/7/download-url');
        await waitFor(() => expect(button).toBeEnabled());
        fireEvent.click(button);
        expect(await screen.findByRole('alert')).toHaveTextContent('No file yet.');
        click.mockRestore();
    });

    it('asks a visitor to sign in, and says when there is nothing or no answer', async () => {
        show(<MyBooksPage />, null);
        expect(screen.getByRole('link', { name: 'Sign in' })).toBeInTheDocument();
        expect(mockGet).not.toHaveBeenCalled();
        cleanup();
        mockGet.mockResolvedValue(list([]));
        show(<MyBooksPage />);
        expect(await screen.findByText('No books yet')).toBeInTheDocument();
        cleanup();
        mockGet.mockRejectedValue(new Error('offline'));
        show(<MyBooksPage />);
        expect(await screen.findByRole('alert')).toHaveTextContent('Your books could not be loaded.');
    });
});

describe('LibraryHomePage', () => {
    it('has pages, and a new search starts with the first', async () => {
        mockGet.mockImplementation(async (url: string) => (url.includes('featured') ? list([]) : list([{ id: 7, title: 'Nature', slug: 'nature', price_cents: 1200, currency: 'EUR', is_free: false }], 3)));
        show(<LibraryHomePage />);
        fireEvent.click(await screen.findByRole('button', { name: 'Next' }));
        await waitFor(() => expect(mockGet).toHaveBeenLastCalledWith('/books?per_page=24&page=2'));
        fireEvent.change(screen.getByRole('searchbox'), { target: { value: ' sea ' } });
        fireEvent.click(screen.getByRole('button', { name: 'Search' }));
        await waitFor(() => expect(mockGet).toHaveBeenLastCalledWith('/books?per_page=24&page=1&q=sea'));
        expect(screen.getByRole('link', { name: 'My books' })).toHaveAttribute('href', '/library/mine');
    });

    it('says when the books could not be loaded', async () => {
        mockGet.mockRejectedValue(new Error('offline'));
        show(<LibraryHomePage />, null);
        expect(await screen.findByText('The books could not be loaded. Please try again.')).toBeInTheDocument();
        expect(screen.queryByText('No featured publications yet.')).not.toBeInTheDocument();
        expect(screen.queryByRole('link', { name: 'My books' })).not.toBeInTheDocument();
    });
});
