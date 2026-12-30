/** The page behind the link in the e-mail, with the real router: what it does depends on the address and the history. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter } from 'react-router-dom';
import { AxiosError, type AxiosResponse } from 'axios';
import { AuthContext } from '@/context/AuthContext';
import ResetPasswordPage from './ResetPasswordPage';

const { resetPassword } = vi.hoisted(() => ({ resetPassword: vi.fn() }));
vi.mock('@/lib/auth', () => ({ resetPassword, logout: vi.fn() }));

const refresh = vi.fn(async () => {});
let queryClient: QueryClient;
const open = () => render(
    <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={{ user: null, loading: false, refresh }}>
            <BrowserRouter><ResetPasswordPage /></BrowserRouter>
        </AuthContext.Provider>
    </QueryClientProvider>,
);
const show = (url: string) => { window.history.replaceState(null, '', url); return open(); };
const goTo = (url: string) => act(() => { // also what a browser does when only the part behind the # changes
    window.history.pushState(null, '', url);
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
});
const change = () => {
    fireEvent.change(screen.getByLabelText(/^new password/i), { target: { value: 'new-password' } });
    fireEvent.click(screen.getByRole('button', { name: /change the password/i }));
};

beforeEach(() => { vi.clearAllMocks(); resetPassword.mockResolvedValue(undefined); queryClient = new QueryClient(); });

describe('ResetPasswordPage', () => {
    it('changes the password with the code of the link, and forgets who was signed in', async () => {
        queryClient.setQueryData(['won-lots', 1], 'of somebody else');
        show('/reset-password#token=a.b_c-d.e');
        change();
        expect(await screen.findByRole('link', { name: /sign in with the new password/i })).toHaveAttribute('href', '/login');
        expect(resetPassword).toHaveBeenCalledWith('a.b_c-d.e', 'new-password');
        await waitFor(() => expect(refresh).toHaveBeenCalled());
        expect(queryClient.getQueryData(['won-lots', 1])).toBeUndefined();
    });

    it('still says so after a reload, without the used code', async () => {
        const { unmount } = show('/reset-password#token=used');
        change();
        await screen.findByText(/your password is changed/i);
        expect(window.location.hash).toBe('');
        unmount();
        open();
        expect(screen.getByText(/your password is changed/i)).toBeInTheDocument();
    });

    it('asks again for the next link that is opened in the same tab', async () => {
        show('/reset-password#token=first');
        change();
        await screen.findByText(/your password is changed/i);
        goTo('/reset-password#token=second');
        expect(screen.getByLabelText(/^new password/i)).toHaveValue('');
        change();
        await waitFor(() => expect(resetPassword).toHaveBeenLastCalledWith('second', 'new-password'));
    });

    it('does not blame the next link for the last one', async () => {
        resetPassword.mockRejectedValue(new Error('refused'));
        show('/reset-password#token=old');
        change();
        await screen.findByRole('alert');
        goTo('/reset-password#token=new');
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(screen.getByLabelText(/^new password/i)).toHaveValue('');
    });

    it('does not bring back whoever went to another page meanwhile', async () => {
        let answer = () => {};
        resetPassword.mockReturnValue(new Promise<void>((resolve) => { answer = resolve; }));
        show('/reset-password#token=slow');
        change();
        goTo('/artworks');
        await act(async () => answer());
        await waitFor(() => expect(refresh).toHaveBeenCalled()); // still signed out here
        expect(window.location.pathname).toBe('/artworks');
    });

    it('says when the link does not work any more, and offers a new one', async () => {
        resetPassword.mockRejectedValue(new AxiosError('x', undefined, undefined, null, {
            status: 400, data: { message: 'This link is wrong or too old, or it was used already.' },
        } as AxiosResponse));
        show('/reset-password#token=old');
        change();
        expect(await screen.findByRole('alert')).toHaveTextContent('it was used already');
        expect(screen.getByRole('link', { name: /ask for a new link/i })).toHaveAttribute('href', '/forgot-password');
        expect(refresh).not.toHaveBeenCalled();
    });

    it.each(['/reset-password', '/reset-password?token=abc', '/reset-password#token='])('asks for no password without a code (%s)', (url) => {
        show(url);
        expect(screen.getByRole('alert')).toHaveTextContent('This link is not complete');
        expect(screen.queryByLabelText(/^new password/i)).not.toBeInTheDocument();
    });
});
