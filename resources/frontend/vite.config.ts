import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';

export default defineConfig(({ mode }) => {
    // Everybody can read what is built in. A secret key must never get there.
    const { VITE_STRIPE_KEY: key = '' } = loadEnv(mode, fileURLToPath(new URL('.', import.meta.url)));
    if (key && !key.startsWith('pk_')) throw new Error('VITE_STRIPE_KEY must be a publishable key (pk_...)');

    return {
        plugins: [
            react(),
            tailwindcss(),
        ],
        resolve: {
            alias: {
                '@': fileURLToPath(new URL('./src', import.meta.url)),
            },
        },
        server: {
            port: 5174,
            proxy: {
                // NestJS: the API and the live bids
                '/api': { target: 'http://localhost:3000', changeOrigin: true },
                '/socket.io': { target: 'http://localhost:3000', ws: true },
            },
        },
        build: {
            outDir: 'dist',
            emptyOutDir: true,
        },
        test: {
            environment: 'jsdom',
            globals: true,
            setupFiles: ['src/test/setup.ts'],
            include: ['src/**/*.test.{ts,tsx}'],
            coverage: {
                provider: 'v8',
                include: ['src/**'],
            },
            env: {
                VITE_STORAGE_URL: 'https://test-cdn.example',
                VITE_API_BASE_URL: '/api/v1',
            },
        },
    };
});
