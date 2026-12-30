/**
 * Login with the NestJS API. The access token lives 15 minutes and only in memory. The refresh token is in an
 * HTTP-only cookie, which scripts cannot read, and each use replaces it.
 */
import axios, { type AxiosInstance, type InternalAxiosRequestConfig } from 'axios';

export const API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined) || '/api/v1';

/** Not a secret: it only spares guests a refresh that cannot succeed. */
const SIGNED_IN = 'signed_in';
const RENEW_BEFORE_MS = 30_000;

let accessToken: string | null = null;
let expiresAt = 0;
let refreshing: Promise<void> | null = null;

export function setAccessToken(token: string | null): void {
    accessToken = token;
    expiresAt = token ? expiryOf(token) : 0;
    if (token) localStorage.setItem(SIGNED_IN, '1');
    else localStorage.removeItem(SIGNED_IN);
}

function expiryOf(token: string): number {
    try {
        const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
        return (JSON.parse(atob(payload)) as { exp: number }).exp * 1000;
    } catch {
        return Infinity; // the server decides, and a 401 renews it
    }
}

export const isStatus = (error: unknown, ...statuses: number[]): boolean =>
    axios.isAxiosError(error) && error.response !== undefined && statuses.includes(error.response.status);

/**
 * The API ends every session when a refresh token is used twice. So one tab sends one refresh at a time, and
 * tabs wait for each other: the next one then sends the cookie that the previous one received.
 */
function refresh(): Promise<void> {
    refreshing ??= oneTabAtATime(async () => {
        try {
            const { data } = await axios.post<{ access_token: string }>(`${API_BASE}/auth/refresh`, null, { withCredentials: true });
            setAccessToken(data.access_token);
        } catch (error) {
            if (isStatus(error, 401, 403)) setAccessToken(null);
            else accessToken = null; // offline or a busy server: the cookie may still be good, so try again later
        }
    }).finally(() => { refreshing = null; });
    return refreshing;
}

const oneTabAtATime = (work: () => Promise<void>): Promise<void> =>
    navigator.locks ? navigator.locks.request('session-refresh', work) : work();

/** The token to send, renewed when it is about to expire. Null for guests. */
export async function currentToken(): Promise<string | null> {
    const missing = accessToken === null && localStorage.getItem(SIGNED_IN) !== null;
    const expiring = accessToken !== null && Date.now() > expiresAt - RENEW_BEFORE_MS;
    if (missing || expiring) await refresh();
    return accessToken;
}

/** Adds the token to each request, and repeats a request once when the API no longer accepts the token. */
export function attachSession(client: AxiosInstance): void {
    client.interceptors.request.use(async (config) => {
        const token = await currentToken();
        if (token) config.headers.Authorization = `Bearer ${token}`;
        return config;
    });
    client.interceptors.response.use(undefined, async (error: unknown) => {
        if (!axios.isAxiosError(error) || error.response?.status !== 401 || !error.config) throw error;
        const config = error.config as InternalAxiosRequestConfig & { repeated?: boolean };
        const sent = config.headers.Authorization;
        if (config.repeated || !sent) throw error;
        // Another request may have renewed the token meanwhile.
        if (sent === `Bearer ${accessToken}`) await refresh();
        if (!accessToken) throw error;
        return client.request({ ...config, repeated: true } as InternalAxiosRequestConfig);
    });
}
