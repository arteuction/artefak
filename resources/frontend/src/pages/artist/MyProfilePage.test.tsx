import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@/context/AuthContext';
import MyProfilePage from './MyProfilePage';

const { mockGet, mockPost, mockPatch } = vi.hoisted(() => ({ mockGet: vi.fn(), mockPost: vi.fn(), mockPatch: vi.fn() }));
vi.mock('@/lib/api', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/api')>(), api: { get: mockGet, post: mockPost, patch: mockPatch } }));

const refusal = (status: number, message: string) => Object.assign(new Error(message), { isAxiosError: true, response: { status, data: { message } } });
const APPLICATION = { id: 4, status: 'submitted', portfolio_url: 'https://ana.test/works', motivation: 'I paint.', review_note: null as string | null, created_at: '2026-12-30T10:00:00Z' };
const PROFILE = { id: 2, display_name: 'Ана', slug: 'ана-5', bio: 'Painter', website: 'https://ana.test/', instagram_handle: 'ana.art', status: 'under_review', applications: [APPLICATION] };
let profile: typeof PROFILE | null;
const refresh = vi.fn();

function show(user: object | null = { id: 5, name: 'Ana Petrova', email: 'a@test.com', role: 'buyer' }) {
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AuthContext.Provider value={{ user: user as never, loading: false, refresh }}>
                <MemoryRouter><MyProfilePage /></MemoryRouter>
            </AuthContext.Provider>
        </QueryClientProvider>,
    );
}
const write = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => {
    vi.resetAllMocks();
    profile = PROFILE;
    mockGet.mockImplementation(async () => { if (!profile) throw refusal(404, 'Artist profile not found'); return { data: profile }; });
    mockPost.mockResolvedValue({ data: {} }); mockPatch.mockResolvedValue({ data: {} });
});

describe('becoming an artist', () => {
    it('asks a visitor to sign in', () => {
        show(null);
        expect(screen.getByRole('link', { name: 'create an account' })).toHaveAttribute('href', '/register');
        expect(mockGet).not.toHaveBeenCalled();
    });

    it('sends the profile and the application, and then says that it waits', async () => {
        profile = null;
        show();
        expect(await screen.findByLabelText('Your name as an artist')).toHaveValue('Ana Petrova');
        write('Your name as an artist', ' Ана ');
        write('Your website', 'ana.test');
        write('Tell us about your work', 'I paint.');
        write('Where we can see your work', 'http://ana.test/works');
        profile = PROFILE;
        fireEvent.click(screen.getByRole('button', { name: 'Send the application' }));
        expect(await screen.findByText(/We are reading your application of 30 Dec 2026\. We will write to a@test\.com/)).toBeInTheDocument();
        const about = { display_name: 'Ана', bio: '', website: 'https://ana.test', instagram_handle: '' };
        expect(mockPost.mock.calls).toEqual([['/artist-profile', about], ['/artist-applications', { portfolio_url: 'http://ana.test/works', motivation: 'I paint.' }]]);
        expect(mockPatch.mock.calls).toEqual([['/artist-profile', about]]);
        // Only the profile can still be changed.
        expect(screen.queryByLabelText('Tell us about your work')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        expect(await screen.findByText('Saved.')).toBeInTheDocument();
        expect(mockPost).toHaveBeenCalledTimes(2);
    });

    it('keeps what was written when the server refuses', async () => {
        profile = null;
        show();
        write((await screen.findByLabelText('Your name on Instagram')) && 'Your name on Instagram', 'a b');
        write('Tell us about your work', 'I paint.');
        mockPatch.mockRejectedValueOnce(refusal(422, 'instagram_handle must be the name of an Instagram account.'));
        fireEvent.click(screen.getByRole('button', { name: 'Send the application' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('“Your name on Instagram” must be the name of an Instagram account.');
        await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(2)); // a part of it can be saved, so it is read again
        expect(screen.getByLabelText('Tell us about your work')).toHaveValue('I paint.');
        expect(mockPost).toHaveBeenCalledTimes(1); // no application with a wrong profile
    });

    it('shows why an application was refused, and lets the artist try again', async () => {
        profile = { ...PROFILE, status: 'rejected', applications: [{ ...APPLICATION, status: 'rejected', review_note: 'Please add pictures.' }] };
        show();
        expect(await screen.findByRole('alert')).toHaveTextContent('We could not accept your application of 30 Dec 2026.Please add pictures.');
        expect(screen.getByLabelText('Tell us about your work')).toHaveValue('I paint.');
        expect(screen.getByRole('button', { name: 'Send the application' })).toBeInTheDocument();
    });

    it('after the approval it changes the public profile, and the menu follows', async () => {
        profile = { ...PROFILE, status: 'approved', applications: [{ ...APPLICATION, status: 'approved' }] };
        show();
        expect(await screen.findByRole('link', { name: 'See it as visitors do' })).toHaveAttribute('href', `/artists/${encodeURIComponent('ана-5')}`);
        await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
        write('About you', 'Painter and sculptor');
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        expect(await screen.findByText('Saved.')).toBeInTheDocument();
        expect(mockPatch.mock.calls[0][1]).toMatchObject({ bio: 'Painter and sculptor', instagram_handle: 'ana.art' });
        expect(mockPost).not.toHaveBeenCalled();
        write('About you', 'Painter');
        await waitFor(() => expect(screen.queryByText('Saved.')).not.toBeInTheDocument());
    });

    it('a suspended profile cannot be changed', async () => {
        profile = { ...PROFILE, status: 'suspended' };
        show();
        expect(await screen.findByRole('alert')).toHaveTextContent('Your profile is suspended');
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });

    it('says when it could not be loaded, and shows no empty form', async () => {
        mockGet.mockRejectedValue(new Error('offline'));
        show();
        expect(await screen.findByRole('alert')).toHaveTextContent('Your profile could not be loaded.');
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });
});
