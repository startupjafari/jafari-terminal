import { createHttpApi, type HttpOptions } from './http';
import type { TeamApi } from './types';

/** Compile-time flag set by vite.config.ts: true only in `--mode mocked`. */
declare const __TEAM_ADMIN_MOCK__: boolean;

export const MOCK_MODE: boolean = typeof __TEAM_ADMIN_MOCK__ !== 'undefined' && __TEAM_ADMIN_MOCK__;

/**
 * The API the app talks to. In a normal build `__TEAM_ADMIN_MOCK__` is the
 * literal `false`, the branch below is removed and `src/mock` never reaches
 * the bundle.
 */
export async function createApi(options: HttpOptions): Promise<TeamApi> {
  if (typeof __TEAM_ADMIN_MOCK__ !== 'undefined' && __TEAM_ADMIN_MOCK__) {
    const { createFakeApi } = await import('../mock/fake-api');
    // Demo shortcut: `/?mockAs=aigerim` opens the console as that seeded member.
    const asLogin = new URLSearchParams(window.location.search).get('mockAs');
    return createFakeApi({ onUnauthorized: options.onUnauthorized, asLogin });
  }
  return createHttpApi(options);
}

export type { Outcome, TeamApi, ServerGroupInput } from './types';
export { TeamApiError, errorMessage, errorDetails, isApiError, serverReason } from './errors';
