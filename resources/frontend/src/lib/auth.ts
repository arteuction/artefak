import axios from 'axios';
import { api } from './api';
import { API_BASE, currentToken, hasSession, isStatus, setAccessToken } from './session';

export type AuthUser = {
    id: number;
    name: string;
    email: string;
    role: 'buyer' | 'artist' | 'admin' | 'operator' | 'curator' | null;
    /** Null until the user opens the link in the confirmation e-mail. */
    email_verified_at?: string | null;
};

/** The signed-in user, or null. Guests need no request. Null while `hasSession()` means: ask again later. */
export async function getAuthUser(): Promise<AuthUser | null> {
    try {
        if ((await currentToken()) === null) return null;
        const { data } = await api.get<AuthUser>('/me');
        return data;
    } catch {
        return null;
    }
}

export async function login(email: string, password: string): Promise<void> {
    const { data } = await axios.post<{ access_token: string }>(`${API_BASE}/auth/login`, { email, password }, { withCredentials: true });
    setAccessToken(data.access_token);
}

/** Creates a buyer account and signs in. */
export async function register(name: string, email: string, password: string): Promise<void> {
    const { data } = await axios.post<{ access_token: string }>(`${API_BASE}/auth/register`, { name, email, password }, { withCredentials: true });
    setAccessToken(data.access_token);
}

/** The answer is the same whether or not there is an account. */
export async function requestPasswordReset(email: string): Promise<void> {
    await axios.post(`${API_BASE}/auth/forgot-password`, { email });
}

/** Ends every session of the account, and the one of this browser. */
export async function resetPassword(token: string, password: string): Promise<void> {
    await axios.post(`${API_BASE}/auth/reset-password`, { token, password }, { withCredentials: true });
    setAccessToken(null);
}

export async function logout(): Promise<void> {
    try {
        await api.post('/auth/logout', null, { withCredentials: true }); // the cookie says which session to end
    } catch (error) {
        // 401 without a session: it had already ended. With one, the token could not be renewed, so nobody was signed out.
        if (!isStatus(error, 401) || hasSession()) throw error;
    }
    setAccessToken(null);
}
