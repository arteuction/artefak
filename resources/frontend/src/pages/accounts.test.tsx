/** Accounts: the form for a new one, the link in the e-mail and the reminder until it is opened, and a forgotten password. */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AxiosError, type AxiosResponse } from 'axios';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext } from '@/context/AuthContext';
import type { AuthUser } from '@/lib/auth';
import Layout from '@/components/Layout';
import ForgotPasswordPage from './ForgotPasswordPage';
import RegisterPage from './RegisterPage';
import ResetPasswordPage from './ResetPasswordPage';
import VerifyEmailPage from './VerifyEmailPage';

const { post, register, navigate, requestPasswordReset, resetPassword } = vi.hoisted(() => ({
    post: vi.fn(), register: vi.fn(), navigate: vi.fn(), requestPasswordReset: vi.fn(), resetPassword: vi.fn(),
}));
vi.mock('@/lib/api', () => ({ api: { post } }));
vi.mock('@/lib/auth', () => ({ register, logout: vi.fn(), requestPasswordReset, resetPassword }));
vi.mock('react-router-dom', async (original) => ({ ...(await original<typeof import('react-router-dom')>()), useNavigate: () => navigate }));

const refresh = vi.fn(async () => {});
let queryClient: QueryClient;
const show = (page: ReactNode, { user = null as AuthUser | null, url = '/' } = {}) => render(
    <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={{ user, loading: false, refresh }}>
            <MemoryRouter initialEntries={[url]}>{page}</MemoryRouter>
        </AuthContext.Provider>
    </QueryClientProvider>,
);
const refused = (status: number, message: string) => new AxiosError('x', undefined, undefined, null, { status, data: { message } } as AxiosResponse);
const ana = (email_verified_at: string | null): AuthUser => ({ id: 1, name: 'Ana', email: 'ana@test.com', role: 'buyer', email_verified_at });

beforeEach(() => { vi.clearAllMocks(); queryClient = new QueryClient(); });

describe('RegisterPage', () => {
    const submit = () => {
        show(<RegisterPage />);
        fireEvent.change(screen.getByLabelText(/^name/i), { target: { value: 'Ana' } });
        fireEvent.change(screen.getByLabelText(/^email/i), { target: { value: 'ana@test.com' } });
        fireEvent.change(screen.getByLabelText(/^password/i), { target: { value: 'password123' } });
        fireEvent.click(screen.getByRole('button', { name: /create account/i }));
    };

    it('creates the account and continues signed in', async () => {
        register.mockResolvedValue(undefined);
        queryClient.setQueryData(['won-lots', 1], 'of somebody else');
        submit();
        await waitFor(() => expect(navigate).toHaveBeenCalledWith('/'));
        expect(queryClient.getQueryData(['won-lots', 1])).toBeUndefined();
        expect(register).toHaveBeenCalledWith('Ana', 'ana@test.com', 'password123');
        expect(refresh).toHaveBeenCalled();
    });

    it('says why the account was refused', async () => {
        register.mockRejectedValue(refused(409, 'Email already registered'));
        submit();
        expect(await screen.findByRole('alert')).toHaveTextContent('Email already registered');
        expect(navigate).not.toHaveBeenCalled();
    });
});

describe('VerifyEmailPage', () => {
    it('confirms the address from the link and reads the user again', async () => {
        post.mockResolvedValue({ data: { verified: true } });
        show(<VerifyEmailPage />, { url: '/verify-email?token=abc' });
        expect(await screen.findByText(/your address is confirmed/i)).toBeInTheDocument();
        expect(post).toHaveBeenCalledWith('/auth/verify-email', { token: 'abc' });
        expect(refresh).toHaveBeenCalled();
    });

    it('says when the link is too old', async () => {
        post.mockRejectedValue(refused(400, 'Invalid or expired verification link'));
        show(<VerifyEmailPage />, { url: '/verify-email?token=old' });
        expect(await screen.findByRole('alert')).toHaveTextContent('Invalid or expired verification link');
    });

    it('does not blame the link when the server is away', async () => {
        post.mockRejectedValue(refused(502, ''));
        show(<VerifyEmailPage />, { url: '/verify-email?token=good' });
        expect(await screen.findByRole('alert')).toHaveTextContent('could not be confirmed right now');
        expect(screen.getByRole('alert')).not.toHaveTextContent('ask for a new one');
    });

    it('asks nothing without a code', () => {
        show(<VerifyEmailPage />, { url: '/verify-email' });
        expect(screen.getByRole('alert')).toBeInTheDocument();
        expect(post).not.toHaveBeenCalled();
    });
});

describe('the reminder', () => {
    it('sends a new link, and says so only when it was sent', async () => {
        post.mockRejectedValueOnce(refused(503, 'E-mail cannot be sent right now.')).mockResolvedValueOnce({ data: { sent: true } });
        show(<Layout />, { user: ana(null) });
        fireEvent.click(screen.getByRole('button', { name: /send a new link/i }));
        expect(await screen.findByText('E-mail cannot be sent right now.')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /send a new link/i }));
        expect(await screen.findByText(/we sent a new link to ana@test.com/i)).toBeInTheDocument();
    });

    it('reads the user again when the address was confirmed in another tab', async () => {
        post.mockRejectedValueOnce(refused(400, 'Email already verified'));
        show(<Layout />, { user: ana(null) });
        fireEvent.click(screen.getByRole('button', { name: /send a new link/i }));
        await waitFor(() => expect(refresh).toHaveBeenCalled());
    });

    it('is not shown once the address is confirmed', () => {
        show(<Layout />, { user: ana('2026-12-30T00:00:00Z') });
        expect(screen.queryByText(/please confirm your address/i)).not.toBeInTheDocument();
    });
});

describe('ForgotPasswordPage', () => {
    const ask = () => {
        fireEvent.change(screen.getByLabelText(/^email/i), { target: { value: ' ana@test.com ' } });
        fireEvent.click(screen.getByRole('button', { name: /send the link/i }));
    };

    it('asks for a link and does not claim that there is an account', async () => {
        requestPasswordReset.mockResolvedValue(undefined);
        show(<ForgotPasswordPage />);
        ask();
        expect(await screen.findByRole('status')).toHaveTextContent('If there is an account for ana@test.com');
        expect(requestPasswordReset).toHaveBeenCalledWith('ana@test.com');
        fireEvent.click(screen.getByRole('button', { name: /ask again/i }));
        expect(screen.getByLabelText(/^email/i)).toBeInTheDocument();
    });

    it.each([
        [refused(503, 'E-mail cannot be sent right now.'), 'E-mail cannot be sent right now.'],
        [refused(429, 'ThrottlerException: Too Many Requests'), 'Too many attempts. Please wait a minute.'],
        [new Error('offline'), 'The link could not be sent. Please try again later.'],
    ])('says so when no link was sent (%s)', async (error, text) => {
        requestPasswordReset.mockRejectedValue(error);
        show(<ForgotPasswordPage />);
        ask();
        expect(await screen.findByRole('alert')).toHaveTextContent(text);
        expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });
});

describe('ResetPasswordPage', () => {
    const change = () => {
        fireEvent.change(screen.getByLabelText(/^new password/i), { target: { value: 'new-password' } });
        fireEvent.click(screen.getByRole('button', { name: /change the password/i }));
    };

    it('changes the password with the code of the link, and forgets who was signed in', async () => {
        resetPassword.mockResolvedValue(undefined);
        queryClient.setQueryData(['won-lots', 1], 'of somebody else');
        show(<ResetPasswordPage />, { url: '/reset-password#token=a.b_c-d.e' });
        change();
        expect(await screen.findByRole('link', { name: /sign in with the new password/i })).toHaveAttribute('href', '/login');
        expect(resetPassword).toHaveBeenCalledWith('a.b_c-d.e', 'new-password');
        await waitFor(() => expect(refresh).toHaveBeenCalled());
        expect(queryClient.getQueryData(['won-lots', 1])).toBeUndefined();
    });

    it('says when the link does not work any more, and offers a new one', async () => {
        resetPassword.mockRejectedValue(refused(400, 'This link is wrong or too old, or it was used already.'));
        show(<ResetPasswordPage />, { url: '/reset-password#token=old' });
        change();
        expect(await screen.findByRole('alert')).toHaveTextContent('it was used already');
        expect(screen.getByRole('link', { name: /ask for a new link/i })).toHaveAttribute('href', '/forgot-password');
        expect(refresh).not.toHaveBeenCalled();
    });

    it.each(['/reset-password', '/reset-password?token=abc', '/reset-password#token='])('asks for no password without a code (%s)', (url) => {
        show(<ResetPasswordPage />, { url });
        expect(screen.getByRole('alert')).toHaveTextContent('This link is not complete');
        expect(screen.queryByLabelText(/^new password/i)).not.toBeInTheDocument();
    });
});
