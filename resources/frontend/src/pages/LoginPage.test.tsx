/**
 * Integration tests for LoginPage.
 *
 * login is mocked. AuthContext.refresh and react-router navigate
 * are observed to verify the post-login redirect flow.
 */

import { AxiosError, type AxiosResponse } from 'axios';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthContext } from '@/context/AuthContext';
import LoginPage from './LoginPage';

// ── Mocks ─────────────────────────────────────────────────────────────────────

const { mockLogin } = vi.hoisted(() => ({
    mockLogin: vi.fn(),
}));

vi.mock('@/lib/auth', async (importOriginal) => {
    const mod = await importOriginal<typeof import('@/lib/auth')>();
    return { ...mod, login: mockLogin };
});

// Capture navigate calls via react-router mock
const mockNavigate = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => {
    const mod = await importOriginal<typeof import('react-router-dom')>();
    return { ...mod, useNavigate: () => mockNavigate };
});

// ── Wrapper ───────────────────────────────────────────────────────────────────

const mockRefresh = vi.fn();
const queryClient = new QueryClient();

function Wrapper({ children }: { children: React.ReactNode }) {
    return (
        <QueryClientProvider client={queryClient}>
            <AuthContext.Provider value={{ user: null, loading: false, refresh: mockRefresh }}>
                <MemoryRouter initialEntries={['/login']}>
                    {children}
                </MemoryRouter>
            </AuthContext.Provider>
        </QueryClientProvider>
    );
}

// ── Tests ─────────────────────────────────────────────────────────────────────

beforeEach(() => {
    vi.clearAllMocks();
});

// ── 1. Rendering ──────────────────────────────────────────────────────────────

describe('LoginPage — rendering', () => {
    it('renders Sign in heading', () => {
        render(<Wrapper><LoginPage /></Wrapper>);
        expect(screen.getByRole('heading', { name: /sign in/i })).toBeInTheDocument();
    });

    it('renders email and password inputs', () => {
        render(<Wrapper><LoginPage /></Wrapper>);
        expect(screen.getByLabelText('Email', { exact: false })).toBeInTheDocument();
        expect(screen.getByLabelText('Password', { exact: false })).toBeInTheDocument();
    });

    it('renders submit button', () => {
        render(<Wrapper><LoginPage /></Wrapper>);
        expect(screen.getByRole('button', { name: /sign in/i })).toBeInTheDocument();
    });

    it('renders a Register link', () => {
        render(<Wrapper><LoginPage /></Wrapper>);
        expect(screen.getByRole('link', { name: /register/i })).toBeInTheDocument();
    });
});

// ── 2. Successful login flow ──────────────────────────────────────────────────

describe('LoginPage — successful login', () => {
    it('calls login with entered credentials', async () => {
        mockLogin.mockResolvedValue(undefined);
        mockRefresh.mockResolvedValue(undefined);

        render(<Wrapper><LoginPage /></Wrapper>);
        fireEvent.change(screen.getByLabelText('Email', { exact: false }), { target: { value: 'buyer@test.com' } });
        fireEvent.change(screen.getByLabelText('Password', { exact: false }), { target: { value: 'secret123' } });
        fireEvent.click(screen.getByRole('button', { name: /sign in/i }));

        await waitFor(() => expect(mockLogin).toHaveBeenCalledWith('buyer@test.com', 'secret123'));
    });

    it('calls refresh after successful login', async () => {
        mockLogin.mockResolvedValue(undefined);
        mockRefresh.mockResolvedValue(undefined);

        render(<Wrapper><LoginPage /></Wrapper>);
        fireEvent.change(screen.getByLabelText('Email', { exact: false }), { target: { value: 'buyer@test.com' } });
        fireEvent.change(screen.getByLabelText('Password', { exact: false }), { target: { value: 'secret123' } });
        fireEvent.click(screen.getByRole('button', { name: /sign in/i }));

        await waitFor(() => expect(mockRefresh).toHaveBeenCalled());
    });

    it('navigates to / after successful login', async () => {
        mockLogin.mockResolvedValue(undefined);
        mockRefresh.mockResolvedValue(undefined);
        queryClient.setQueryData(['won-lots', 1], 'of somebody else');

        render(<Wrapper><LoginPage /></Wrapper>);
        fireEvent.change(screen.getByLabelText('Email', { exact: false }), { target: { value: 'buyer@test.com' } });
        fireEvent.change(screen.getByLabelText('Password', { exact: false }), { target: { value: 'secret123' } });
        fireEvent.click(screen.getByRole('button', { name: /sign in/i }));

        await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/'));
        expect(queryClient.getQueryData(['won-lots', 1])).toBeUndefined();
    });
});

// ── 3. Failed login flow ──────────────────────────────────────────────────────

const unauthorized = () => new AxiosError('Unauthorized', undefined, undefined, null, { status: 401, data: {} } as AxiosResponse);

describe('LoginPage — failed login', () => {
    it('does not blame the password when the API is down', async () => {
        mockLogin.mockRejectedValue(new Error('Network Error'));

        render(<Wrapper><LoginPage /></Wrapper>);
        fireEvent.change(screen.getByLabelText('Email', { exact: false }), { target: { value: 'me@test.com' } });
        fireEvent.change(screen.getByLabelText('Password', { exact: false }), { target: { value: 'right' } });
        fireEvent.click(screen.getByRole('button', { name: /sign in/i }));

        await waitFor(() => expect(screen.getByText(/could not sign in/i)).toBeInTheDocument());
    });

    it('shows error message on invalid credentials', async () => {
        mockLogin.mockRejectedValue(unauthorized());

        render(<Wrapper><LoginPage /></Wrapper>);
        fireEvent.change(screen.getByLabelText('Email', { exact: false }), { target: { value: 'wrong@test.com' } });
        fireEvent.change(screen.getByLabelText('Password', { exact: false }), { target: { value: 'wrongpass' } });
        fireEvent.click(screen.getByRole('button', { name: /sign in/i }));

        await waitFor(() => expect(screen.getByText(/invalid credentials/i)).toBeInTheDocument());
    });

    it('does not redirect on failed login', async () => {
        mockLogin.mockRejectedValue(unauthorized());

        render(<Wrapper><LoginPage /></Wrapper>);
        fireEvent.change(screen.getByLabelText('Email', { exact: false }), { target: { value: 'wrong@test.com' } });
        fireEvent.change(screen.getByLabelText('Password', { exact: false }), { target: { value: 'wrongpass' } });
        fireEvent.click(screen.getByRole('button', { name: /sign in/i }));

        await waitFor(() => screen.getByText(/invalid credentials/i));
        expect(mockNavigate).not.toHaveBeenCalled();
    });

    it('clears error when user starts a new submission', async () => {
        mockLogin
            .mockRejectedValueOnce(unauthorized())
            .mockResolvedValue(undefined);
        mockRefresh.mockResolvedValue(undefined);

        render(<Wrapper><LoginPage /></Wrapper>);
        fireEvent.change(screen.getByLabelText('Email', { exact: false }), { target: { value: 'wrong@test.com' } });
        fireEvent.change(screen.getByLabelText('Password', { exact: false }), { target: { value: 'wrongpass' } });
        fireEvent.click(screen.getByRole('button', { name: /sign in/i }));
        await waitFor(() => screen.getByText(/invalid credentials/i));

        // Submit again with correct password
        fireEvent.change(screen.getByLabelText('Password', { exact: false }), { target: { value: 'correct' } });
        fireEvent.click(screen.getByRole('button', { name: /sign in/i }));

        await waitFor(() => expect(screen.queryByText(/invalid credentials/i)).not.toBeInTheDocument());
    });
});

// ── 4. Loading state ──────────────────────────────────────────────────────────

describe('LoginPage — loading state', () => {
    it('submit button is disabled while login is in-flight', async () => {
        let resolve!: (value?: unknown) => void;
        mockLogin.mockReturnValue(new Promise(r => { resolve = r; }));

        render(<Wrapper><LoginPage /></Wrapper>);
        fireEvent.change(screen.getByLabelText('Email', { exact: false }), { target: { value: 'b@test.com' } });
        fireEvent.change(screen.getByLabelText('Password', { exact: false }), { target: { value: 'pw' } });
        fireEvent.click(screen.getByRole('button', { name: /sign in/i }));

        await waitFor(() => expect(screen.getByRole('button', { name: /sign in/i })).toBeDisabled());

        // Resolve to clean up
        resolve();
    });
});
