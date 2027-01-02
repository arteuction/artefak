/** The own account: what each form sends, what it says afterwards, and who is signed in then. */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AxiosError, type AxiosResponse } from 'axios';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@/context/AuthContext';
import type { AuthUser } from '@/lib/auth';
import AccountPage from './AccountPage';
import ConfirmEmailPage from './ConfirmEmailPage';

const { get, post, remove, patch, auth, navigate, saveFile } = vi.hoisted(() => ({
    get: vi.fn(), post: vi.fn(), remove: vi.fn(), patch: vi.fn(), navigate: vi.fn(), saveFile: vi.fn(),
    auth: { changePassword: vi.fn(), requestEmailChange: vi.fn(), confirmEmailChange: vi.fn(), logoutEverywhere: vi.fn(), eraseAccount: vi.fn() },
}));
vi.mock('@/lib/api', () => ({ api: { get, post, patch, delete: remove } }));
vi.mock('@/lib/auth', () => auth);
vi.mock('@/lib/save-file', () => ({ saveFile }));
vi.mock('react-router-dom', async (original) => ({ ...(await original<typeof import('react-router-dom')>()), useNavigate: () => navigate }));

const ANA: AuthUser = { id: 1, name: 'Ana', email: 'ana@test.com', role: 'buyer' };
const refresh = vi.fn(async () => {});
let queryClient: QueryClient;
const show = (page = <AccountPage />, user: AuthUser | null = ANA, url = '/account') => render(
    <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={{ user, loading: false, refresh }}>
            <MemoryRouter initialEntries={[url]}>{page}</MemoryRouter>
        </AuthContext.Provider>
    </QueryClientProvider>,
);
const refused = (status: number, message: string) => new AxiosError('x', undefined, undefined, null, { status, data: { message } } as AxiosResponse);
const part = (name: string) => within(screen.getByRole('region', { name }));
const type = (where: ReturnType<typeof part>, label: RegExp, value: string) => fireEvent.change(where.getByLabelText(label), { target: { value } });
const press = (where: ReturnType<typeof part>, name: string) => fireEvent.click(where.getByRole('button', { name }));

beforeEach(() => {
    vi.resetAllMocks();
    get.mockResolvedValue({ data: { data: [] } });
    queryClient = new QueryClient();
    queryClient.setQueryData(['my-offers'], 'private');
});

describe('AccountPage', () => {
    it('asks a guest to sign in', () => {
        show(undefined, null);
        expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
        expect(screen.queryByRole('region')).not.toBeInTheDocument();
    });

    it('shows the galleries of somebody who works for one, who can agree and leave', async () => {
        const gallery = { id: 5, name: 'House', slug: 'house', status: 'active' };
        get.mockResolvedValue({ data: { data: [{ id: 1, role: 'sales', accepted_at: null, gallery }, { id: 2, role: 'curator', accepted_at: '2027-01-01', gallery }] } });
        show();
        await screen.findByRole('region', { name: 'Galleries' });
        const mine = part('Galleries');
        expect(mine.getAllByRole('listitem')).toHaveLength(1);
        expect(mine.getByRole('listitem')).toHaveTextContent('House, sales, curator');
        press(mine, 'Agree to work for House');
        await waitFor(() => expect(post.mock.calls).toEqual([['/galleries/5/staff/accept']]));
        press(mine, 'Leave House…');
        expect(remove).not.toHaveBeenCalled();
        get.mockResolvedValue({ data: { data: [] } });
        press(mine, 'Leave House now');
        await waitFor(() => expect(screen.queryByRole('region', { name: 'Galleries' })).not.toBeInTheDocument());
        expect(remove.mock.calls).toEqual([['/galleries/5/staff/1']]);
    });

    it('changes the name', async () => {
        show();
        const name = part('Name');
        expect(name.getByLabelText(/Your name/)).toHaveValue('Ana');
        type(name, /Your name/, '  Ana Ivanova ');
        press(name, 'Save the name');
        expect(await name.findByRole('status')).toHaveTextContent('Saved.');
        expect(patch.mock.calls).toEqual([['/me', { name: 'Ana Ivanova' }]]);
        expect(refresh).toHaveBeenCalled();
    });

    it('changes the password, keeps this browser signed in and forgets what was typed', async () => {
        show();
        const password = part('Password');
        type(password, /current password/, 'old-password');
        type(password, /new password/, 'new-password');
        auth.changePassword.mockRejectedValueOnce(refused(422, 'Your current password is wrong.'));
        press(password, 'Change the password');
        expect(await password.findByRole('alert')).toHaveTextContent('Your current password is wrong.');
        expect(password.getByLabelText(/new password/)).toHaveValue('new-password');
        press(password, 'Change the password');
        expect(await password.findByRole('status')).toHaveTextContent('Your password is changed.');
        expect(auth.changePassword).toHaveBeenLastCalledWith('old-password', 'new-password');
        expect(password.getByLabelText(/new password/)).toHaveValue('');
        expect(password.getByLabelText(/current password/)).toHaveValue('');
        expect(queryClient.getQueryData(['my-offers'])).toBe('private');
    });

    it('sends a link to the new address, and says how long to wait after too many attempts', async () => {
        show();
        const email = part('E-mail address');
        type(email, /new e-mail/, 'new@test.com');
        type(email, /current password/, 'secret-1');
        auth.requestEmailChange.mockRejectedValueOnce(refused(429, 'ThrottlerException: Too Many Requests'));
        press(email, 'Send the link');
        expect(await email.findByRole('alert')).toHaveTextContent('Please wait a minute.');
        auth.requestEmailChange.mockRejectedValueOnce(refused(429, 'Too many attempts. Please try again in an hour.'));
        press(email, 'Send the link');
        await waitFor(() => expect(email.getByRole('alert')).toHaveTextContent('in an hour'));
        press(email, 'Send the link');
        expect(await email.findByRole('status')).toHaveTextContent('We have sent you a link.');
        expect(auth.requestEmailChange).toHaveBeenLastCalledWith('secret-1', 'new@test.com');
    });

    it('signs out everywhere, and shows nothing private afterwards', async () => {
        show();
        press(part('Other devices'), 'Sign out everywhere');
        await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
        expect(auth.logoutEverywhere).toHaveBeenCalled();
        expect(refresh).toHaveBeenCalled();
        expect(queryClient.getQueryData(['my-offers'])).toBeUndefined();
    });

    it('gives the data as a file', async () => {
        const file = new Blob(['{}']);
        get.mockResolvedValue({ data: file });
        show();
        press(part('Your data'), 'Download my data');
        await waitFor(() => expect(saveFile.mock.calls).toEqual([[file, 'arteuction-export.json']]));
        expect(get).toHaveBeenCalledWith('/me/export', { responseType: 'blob' });
    });

    it('deletes the account only after a question and the password', async () => {
        show();
        const erase = part('Delete the account');
        press(erase, 'Delete my account…');
        expect(erase.getByLabelText(/current password/)).toHaveFocus();
        press(erase, 'Keep my account');
        press(erase, 'Delete my account…');
        type(erase, /current password/, 'secret-1');
        auth.eraseAccount.mockRejectedValueOnce(refused(422, 'Your account cannot be erased yet. A work of yours is for sale.'));
        press(erase, 'Delete my account for ever');
        expect(await erase.findByRole('alert')).toHaveTextContent('A work of yours is for sale.');
        expect(navigate).not.toHaveBeenCalled();
        press(erase, 'Delete my account for ever');
        await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
        expect(auth.eraseAccount.mock.calls).toEqual([['secret-1'], ['secret-1']]);
        expect(queryClient.getQueryData(['my-offers'])).toBeUndefined();
    });

    it('does not offer that to an administrator', () => {
        show(undefined, { ...ANA, role: 'admin' });
        expect(part('Delete the account').queryByRole('button')).not.toBeInTheDocument();
    });
});

describe('ConfirmEmailPage', () => {
    it('changes the address only after a click', async () => {
        show(<ConfirmEmailPage />, ANA, '/confirm-email#token=abc.def');
        expect(screen.getByText(/account of Ana/)).toBeInTheDocument();
        expect(auth.confirmEmailChange).not.toHaveBeenCalled();
        auth.confirmEmailChange.mockRejectedValueOnce(refused(400, 'This link is wrong or too old, or it was used already.'));
        fireEvent.click(screen.getByRole('button', { name: 'Use this address' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('too old');
        fireEvent.click(screen.getByRole('button', { name: 'Use this address' }));
        expect(await screen.findByRole('status')).toHaveTextContent('Your new address is confirmed.');
        expect(auth.confirmEmailChange).toHaveBeenLastCalledWith('abc.def');
        expect(refresh).toHaveBeenCalled();
        expect(screen.getByRole('link', { name: 'My account' })).toHaveAttribute('href', '/account');
    });

    it('asks for the sign-in first', () => {
        show(<ConfirmEmailPage />, null, '/confirm-email#token=abc.def');
        expect(screen.getByText(/sign in with your old address first/)).toBeInTheDocument();
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
    });

    it('says when the link is not complete', () => {
        show(<ConfirmEmailPage />, null, '/confirm-email');
        expect(screen.getByRole('alert')).toHaveTextContent('not complete');
        expect(screen.queryByRole('button')).not.toBeInTheDocument();
    });
});
