/** The session with the NestJS API, against a small fake server that behaves like its auth routes. */
import axios, { AxiosError, type AxiosAdapter, type AxiosInstance, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';

let clockError = 0; // how many seconds the server is ahead of this computer
const serverTime = () => Date.now() / 1000 + clockError;
const token = (id: number, minutes: number) => `h.${btoa(JSON.stringify({ sub: id, iat: serverTime(), exp: serverTime() + minutes * 60 }))}.s`;

let api: AxiosInstance;
let session: typeof import('./session');
let auth: typeof import('./auth');
let seen: string[];            // what reached the server
let accepted: string | null;   // the only token that the server accepts
let refreshStatus: number;
let logoutStatus: number;
let loginStatus: number;
let issued: number;

const server: AxiosAdapter = async (config: InternalAxiosRequestConfig) => {
    const sent = config.headers.Authorization as string | undefined;
    seen.push(`${config.method} ${config.url}${sent ? ' +token' : ''}`);
    const answer = (status: number, data: unknown = {}): AxiosResponse => {
        const response = { status, data, statusText: '', headers: {}, config } as AxiosResponse;
        if (status >= 400) throw new AxiosError('refused', undefined, config, null, response);
        return response;
    };
    if (config.url?.endsWith('/auth/login') || config.url?.endsWith('/auth/refresh') || (config.url?.endsWith('/auth/change-password') && sent === `Bearer ${accepted}`)) {
        if (config.url.endsWith('login') && loginStatus !== 200) return answer(loginStatus);
        if (config.url.endsWith('refresh') && refreshStatus !== 200) return answer(refreshStatus);
        accepted = token(++issued, 15);
        return answer(200, { access_token: accepted });
    }
    if (config.url === '/auth/logout' && logoutStatus !== 204) return answer(logoutStatus);
    if (config.url === '/auth/logout' && !sent) return answer(401);
    if (sent && sent !== `Bearer ${accepted}`) return answer(401);
    if (config.url === '/me' && !sent) return answer(401);
    return answer(200, { id: 1, data: config.data });
};

beforeEach(async () => {
    vi.resetModules();
    localStorage.clear();
    clockError = 0;
    [seen, accepted, refreshStatus, logoutStatus, loginStatus, issued] = [[], null, 200, 204, 200, 0];
    axios.defaults.adapter = server;
    ({ api } = await import('./api'));
    session = await import('./session');
    auth = await import('./auth');
});

describe('session with the NestJS API', () => {
    it('a guest never asks for a refresh', async () => {
        expect(await auth.getAuthUser()).toBeNull();
        await api.get('/artworks');
        expect(seen).toEqual(['get /artworks']);
    });

    it('signing in keeps the token out of storage and sends it', async () => {
        await auth.login('a@b.c', 'secret');
        expect(await auth.getAuthUser()).toMatchObject({ id: 1 });
        expect(seen).toEqual(['post /api/v1/auth/login', 'get /me +token']);
        expect(JSON.stringify({ ...localStorage })).not.toContain(accepted);
    });

    it('after a reload, simultaneous requests share one refresh and all are signed in', async () => {
        localStorage.setItem('signed_in', '1');
        await Promise.all([auth.getAuthUser(), api.get('/artworks/draft'), api.get('/my/artworks')]);
        expect(seen.filter((r) => r.includes('refresh'))).toHaveLength(1);
        expect(seen.slice(1)).toEqual(expect.arrayContaining(['get /me +token', 'get /artworks/draft +token', 'get /my/artworks +token']));
    });

    it('renews a token before it expires', async () => {
        accepted = token(9, 0.25);
        session.setAccessToken(accepted);
        await api.get('/artworks/draft');
        expect(seen).toEqual(['post /api/v1/auth/refresh', 'get /artworks/draft +token']);
    });

    it.each([-3600, 3600])('a wrong clock (%i s) does not change when a token is renewed', async (error) => {
        clockError = error;
        await auth.login('a@b.c', 'secret');
        await api.get('/artworks/draft');
        expect(seen).toEqual(['post /api/v1/auth/login', 'get /artworks/draft +token']);
    });

    it('tells the page when the session was refused, or when another tab changed the user', async () => {
        const changed = vi.fn();
        const stop = session.onSessionChange(changed);
        const elsewhere = (oldValue: string | null, newValue: string | null) =>
            window.dispatchEvent(new StorageEvent('storage', { key: 'signed_in', oldValue, newValue }));
        elsewhere('1', '1'); // only a renewal
        expect(changed).not.toHaveBeenCalled();
        elsewhere('1', '2');
        elsewhere('2', null);
        expect(changed.mock.calls).toEqual([[false], [false]]);

        localStorage.setItem('signed_in', '1');
        refreshStatus = 503;
        await session.currentToken();
        expect(changed).toHaveBeenCalledTimes(2);
        refreshStatus = 401;
        await session.currentToken();
        expect(changed).toHaveBeenLastCalledWith(true);
        stop();
    });

    it('does not say "signed out" when the server never heard of it', async () => {
        localStorage.setItem('signed_in', '1');
        refreshStatus = 503;
        await expect(auth.logout()).rejects.toThrow();
        expect(session.hasSession()).toBe(true);
    });

    it('repeats a refused request once with a new token and the same body', async () => {
        session.setAccessToken(token(8, 10)); // the server does not know it
        const { data } = await api.post('/offers', { price: 5 });
        expect(JSON.parse(data.data)).toEqual({ price: 5 });
        expect(seen).toEqual(['post /offers +token', 'post /api/v1/auth/refresh', 'post /offers +token']);
    });

    it('ends the session when the refresh is refused', async () => {
        session.setAccessToken(token(8, 10));
        refreshStatus = 403;
        await expect(api.get('/my/artworks')).rejects.toMatchObject({ response: { status: 401 } });
        expect(localStorage.getItem('signed_in')).toBeNull();
    });

    it('keeps the session when the server is only busy', async () => {
        localStorage.setItem('signed_in', '1');
        refreshStatus = 429;
        expect(await auth.getAuthUser()).toBeNull();
        refreshStatus = 200;
        expect(await auth.getAuthUser()).toMatchObject({ id: 1 });
    });

    it('signs out, also when the session had already ended, but not when the server fails', async () => {
        await auth.login('a@b.c', 'secret');
        logoutStatus = 500;
        await expect(auth.logout()).rejects.toThrow();
        expect(await session.currentToken()).not.toBeNull();
        logoutStatus = 204;
        await auth.logout();
        expect(await session.currentToken()).toBeNull();

        session.setAccessToken(token(8, 10));
        refreshStatus = 401;
        await auth.logout();
        expect(localStorage.getItem('signed_in')).toBeNull();
    });

    it('a new password brings a new session, and a refresh waits for it', async () => {
        await auth.login('a@b.c', 'secret');
        const locks: string[] = [];
        let last = Promise.resolve<unknown>(undefined);
        const request = (name: string, work: () => Promise<unknown>) => { locks.push(name); last = last.then(work, work); return last; };
        vi.stubGlobal('navigator', { locks: { request } });
        await auth.changePassword('secret', 'other');
        expect(await auth.getAuthUser()).toMatchObject({ id: 1 });
        expect(seen).toEqual(['post /api/v1/auth/login', 'post /api/v1/auth/change-password +token', 'get /me +token']);
        expect(locks).toEqual(['session-refresh']);

        session.setAccessToken(token(8, 10)); // the session was ended on another device
        refreshStatus = 401;
        await expect(auth.changePassword('secret', 'other')).rejects.toMatchObject({ response: { status: 401 } });
        expect(session.hasSession()).toBe(false);
        vi.unstubAllGlobals();
    });

    it('passes on why a login failed', async () => {
        loginStatus = 401;
        await expect(auth.login('a@b.c', 'wrong')).rejects.toMatchObject({ response: { status: 401 } });
        expect(localStorage.getItem('signed_in')).toBeNull();
    });
});
