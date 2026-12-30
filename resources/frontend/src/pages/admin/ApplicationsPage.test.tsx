import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import ApplicationsPage from './ApplicationsPage';

const { mockGet, mockPost } = vi.hoisted(() => ({ mockGet: vi.fn(), mockPost: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/api')>(), api: { get: mockGet, post: mockPost } }));

const ROW = {
    id: 4, status: 'submitted', version: 1, portfolio_url: 'https://ana.test/works', motivation: 'I paint.', review_note: null, reviewed_at: null, created_at: '2026-12-30T10:00:00Z',
    artist_profile: {
        display_name: 'Ana Art', slug: 'ana-5', status: 'under_review', bio: 'Painter', website: 'javascript:alert(1)', instagram_handle: 'ana.art',
        user: { id: 5, name: 'Ana Petrova', email: 'a@test.com', role: 'buyer', email_verified_at: null },
    },
};
const press = (name: string, from: Pick<typeof screen, 'getByRole'> = screen) => fireEvent.click(from.getByRole('button', { name }));

beforeEach(() => {
    vi.resetAllMocks();
    const rows = [ROW, { ...ROW, id: 3, status: 'approved', artist_profile: { ...ROW.artist_profile, display_name: 'Boris', slug: 'борис-6', status: 'approved' } }];
    mockGet.mockResolvedValue({ data: { data: rows, meta: { current_page: 1, last_page: 1, per_page: 25, total: 2 } } });
    mockPost.mockResolvedValue({ data: {} });
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <MemoryRouter><ApplicationsPage /></MemoryRouter>
        </QueryClientProvider>,
    );
});

it('shows what the artist wrote, and links only web pages', async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Details of number 4' }));
    expect(screen.getByText('a@test.com (not confirmed)')).toBeInTheDocument();
    expect(screen.queryByText('Attempt')).not.toBeInTheDocument(); // the first one
    expect(screen.getByRole('link', { name: 'https://ana.test/works' })).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByText('javascript:alert(1)').closest('a')).toBeNull();
    expect(screen.getByRole('link', { name: 'Boris' })).toHaveAttribute('href', `/artists/${encodeURIComponent('борис-6')}`);
    expect(screen.queryByRole('link', { name: 'Ana Art' })).not.toBeInTheDocument(); // nobody can see that profile yet
    expect(screen.queryByRole('button', { name: 'Approve: Boris' })).not.toBeInTheDocument();
});

it('approves after a question, and rejects only with a reason', async () => {
    await screen.findByText('Ana Art');
    press('Approve: Ana Art');
    let form = screen.getByRole('form', { name: 'Approve: Ana Art' });
    expect(form).toHaveTextContent('Ana Petrova becomes an artist');
    press('Approve', within(form));
    await waitFor(() => expect(mockPost.mock.calls).toEqual([['/artist-applications/4/approve', {}]]));

    press('Reject: Ana Art');
    form = await screen.findByRole('form', { name: 'Reject: Ana Art' });
    expect(within(form).getByRole('button', { name: 'Reject' })).toBeDisabled();
    fireEvent.change(within(form).getByLabelText('The reason, which the artist will read'), { target: { value: ' Please add pictures. ' } });
    press('Reject', within(form));
    await waitFor(() => expect(mockPost).toHaveBeenLastCalledWith('/artist-applications/4/reject', { note: 'Please add pictures.' }));
});
