/** Without a connection the request fails and the page says so. Otherwise it would wait and keep showing the old answer. */
export const LIVE = { networkMode: 'always', refetchOnReconnect: true } as const;
