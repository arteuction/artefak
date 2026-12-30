/**
 * Login with the NestJS API. The access token lives 15 minutes and only in memory. The refresh token is in an
 * HTTP-only cookie, which scripts cannot read, and each use replaces it.
 */
import axios, { type AxiosInstance, type InternalAxiosRequestConfig } from 'axios';

export const API_BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined) || '/api/v1';

/** Who is signed in here. Not a secret: it spares guests a refresh, and tells the other tabs when somebody else signs in or out. */
const SIGNED_IN = 'signed_in';
export const hasSession = (): boolean => localStorage.getItem(SIGNED_IN) !== null;

const RENEW_BEFORE_MS = 30_000;

let accessToken: string | null = null;
let expiresAt = 0;
let refreshing: Promise<void> | null = null;

export function setAccessToken(token: string | null): void {
    const claims = token ? read(token) : null;
    accessToken = token;
    // The clock of this computer may be wrong, so count from now and not from the time of the server.
    expiresAt = claims ? Date.now() + (claims.exp - claims.iat) * 1000 : Infinity;
    if (token) localStorage.setItem(SIGNED_IN, String(claims?.sub ?? ''));
    else localStorage.removeItem(SIGNED_IN);
}

/** Null when it cannot be read. Then the server decides, and a 401 renews the token. */
function read(token: string): { sub: number; iat: number; exp: number } | null {
    try {
        return JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    } catch {
        return null;
    }
}

/** Calls back when somebody signs in or out in another tab (`refused` is false), or when the API refuses to renew this session. */
export function onSessionChange(callback: (refused: boolean) => void): () => void {
    const elsewhere = (e: StorageEvent) => { if (e.key === SIGNED_IN && e.newValue !== e.oldValue) callback(false); };
    const here = () => callback(true);
    window.addEventListener('storage', elsewhere);
    window.addEventListener('session-refused', here);
    return () => {
        window.removeEventListener('storage', elsewhere);
        window.removeEventListener('session-refused', here);
    };
}

export const isStatus = (error: unknown, ...statuses: number[]): boolean =>
    axios.isAxiosError(error) && error.response !== undefined && statuses.includes(error.response.status);

/**
 * The API ends every session when an old refresh token is used again. So one tab sends one refresh at a time, and
 * tabs wait for each other: the next one then sends the cookie that the previous one received.
 */
function refresh(): Promise<void> {
    refreshing ??= oneTabAtATime(async () => {
        try {
            const { data } = await axios.post<{ access_token: string }>(`${API_BASE}/auth/refresh`, null, { withCredentials: true });
            setAccessToken(data.access_token);
        } catch (error) {
            if (isStatus(error, 401, 403)) {
                setAccessToken(null);
                window.dispatchEvent(new Event('session-refused'));
            } else accessToken = null; // offline or a busy server: the cookie may still be good, so try again later
        }
    }).finally(() => { refreshing = null; });
    return refreshing;
}

const oneTabAtATime = (work: () => Promise<void>): Promise<void> =>
    navigator.locks ? navigator.locks.request('session-refresh', work) : work();

/**
 * Sends a request that ends every session and answers with a new one. While it runs, no tab may renew its token:
 * the API no longer knows the old cookie, so that tab would sign everybody out here.
 */
export async function replaceSession(path: string, body: object): Promise<void> {
    const token = await currentToken();
    try {
        await oneTabAtATime(async () => {
            const { data } = await axios.post<{ access_token: string }>(`${API_BASE}${path}`, body, { withCredentials: true, headers: token ? { Authorization: `Bearer ${token}` } : {} });
            setAccessToken(data.access_token);
        });
    } catch (error) {
        if (isStatus(error, 401)) await refresh(); // the session has ended somewhere else: the page starts over
        throw error;
    }
}

/** The token to send, renewed when it is about to expire. Null for guests. */
export async function currentToken(): Promise<string | null> {
    const missing = accessToken === null && hasSession();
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
