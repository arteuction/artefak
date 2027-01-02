import { defineConfig, devices } from '@playwright/test';

/** See e2e/README.md. One test after the other: they are one story, and the next step needs the one before. */
export default defineConfig({
    testDir: './e2e',
    workers: 1,
    timeout: 120_000,
    expect: { timeout: 15_000 },
    forbidOnly: !!process.env.CI,
    reporter: [['list'], ['html', { open: 'never' }]],
    use: {
        ...devices['Desktop Chrome'],
        channel: process.env.BROWSER_CHANNEL, // for example msedge, to use the browser of this computer
        baseURL: process.env.SITE ?? 'http://localhost:8080',
        locale: 'en-GB',
        actionTimeout: 15_000,
        trace: 'retain-on-failure',
        screenshot: 'only-on-failure',
    },
});
