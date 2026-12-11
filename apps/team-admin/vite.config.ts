/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/**
 * `--mode mocked` (scripts `dev:mocked`, `build:mocked`) swaps the HTTP client
 * for the in-memory fake. The flag is a compile-time constant, so in a normal
 * build the dynamic import of `src/mock` is dead code and the fake is not
 * emitted at all.
 *
 * `pnpm dev` (no mock) proxies the API to a local Team Server
 * (TEAM_SERVER_URL, default http://127.0.0.1:8080, the server's default listen address).
 */
export default defineConfig(({ mode }) => {
  const target = process.env.TEAM_SERVER_URL ?? 'http://127.0.0.1:8080';
  return {
    plugins: [react(), tailwindcss()],
    clearScreen: false,
    define: {
      __TEAM_ADMIN_MOCK__: JSON.stringify(mode === 'mocked'),
    },
    server: {
      port: 5181,
      strictPort: true,
      host: '127.0.0.1',
      proxy:
        mode === 'mocked'
          ? undefined
          : {
              // Anchored patterns: a plain '/auth' prefix would also swallow the
              // SPA route /authorities.
              '^/api/': { target, changeOrigin: false, secure: false },
              '^/auth/': { target, changeOrigin: false, secure: false },
              // The server-rendered sign-in/approval page and its assets.
              '^/login(/|\\?|$)': { target, changeOrigin: false, secure: false },
            },
    },
    build: {
      target: 'es2022',
      sourcemap: false,
      outDir: 'dist',
      emptyOutDir: true,
    },
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.ts'],
      include: ['src/**/*.test.{ts,tsx}'],
      restoreMocks: true,
    },
  };
});
