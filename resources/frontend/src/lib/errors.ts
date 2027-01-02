import axios from 'axios';

/** The server has answered that there is no such thing. Anything else can be there after another try. */
export const isMissing = (error: unknown): boolean => axios.isAxiosError(error) && error.response?.status === 404;

/** The reason that the API gives, or `fallback` when there is none (offline, server error). */
export function errorMessage(error: unknown, fallback: string): string {
    if (!axios.isAxiosError(error) || !error.response || error.response.status >= 500 && error.response.status !== 503) return fallback;
    const message = (error.response.data as { message?: unknown } | undefined)?.message;
    return typeof message === 'string' && message !== '' ? message : fallback;
}
