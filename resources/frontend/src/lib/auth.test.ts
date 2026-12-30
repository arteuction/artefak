/** What the pages get from auth.ts. The token handling itself is tested in session.test.ts. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getAuthUser, logout } from './auth';
import { currentToken } from './session';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('./api', () => ({ api: { get, post } }));
vi.mock('./session', async (original) => ({ ...(await original<typeof import('./session')>()), currentToken: vi.fn() }));

beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(currentToken).mockResolvedValue('token');
});

describe('getAuthUser', () => {
    it('returns the user of /me', async () => {
        const user = { id: 1, name: 'Иван', email: 'ivan@example.com', role: 'artist' };
        get.mockResolvedValue({ data: user });
        expect(await getAuthUser()).toEqual(user);
        expect(get).toHaveBeenCalledWith('/me');
    });

    it('returns null when /me fails', async () => {
        get.mockRejectedValue(new Error('Network Error'));
        expect(await getAuthUser()).toBeNull();
    });

    it('returns null for a guest without asking', async () => {
        vi.mocked(currentToken).mockResolvedValue(null);
        expect(await getAuthUser()).toBeNull();
        expect(get).not.toHaveBeenCalled();
    });
});

describe('logout', () => {
    it('ends the session on the server, with its cookie', async () => {
        post.mockResolvedValue({});
        await logout();
        expect(post).toHaveBeenCalledWith('/auth/logout', null, { withCredentials: true });
    });

    it('passes on a failure, so the user is not told that they are signed out', async () => {
        post.mockRejectedValue(new Error('Network Error'));
        await expect(logout()).rejects.toThrow('Network Error');
    });
});
