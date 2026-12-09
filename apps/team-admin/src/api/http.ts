import type { Page } from '@jafari-terminal/shared-types/team';

import { auditQueryString } from './audit-query';
import { errorFromResponse, TeamApiError } from './errors';
import { routes, withId } from './routes';
import type { TeamApi } from './types';

/**
 * CSRF convention (an assumption of this client: the contract only says «the same session in an HttpOnly cookie»):
 * the session is an HttpOnly `SameSite=Strict` cookie, and every request that
 * changes state carries this custom header. A cross-site form cannot set it,
 * and a cross-site fetch with it needs a CORS preflight the server never grants.
 */
export const CSRF_HEADER = 'X-Requested-With';
export const CSRF_VALUE = 'jafari-team-admin';

/** Safety cap when following `next` cursors of a list endpoint. */
const MAX_LIST_PAGES = 200;

export interface HttpOptions {
  /** Prefix for every route; empty = same origin (how the Team Server serves the admin). */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Called on any 401 outside the sign-in call itself: the session is gone. */
  onUnauthorized?: () => void;
}

interface RequestOptions {
  body?: unknown;
  /** Do not report a 401 as «session ended» (wrong password on the sign-in form). */
  quiet401?: boolean;
}

function isPage<T>(body: unknown): body is Page<T> {
  return typeof body === 'object' && body !== null && Array.isArray((body as Page<T>).items);
}

export function createHttpApi(options: HttpOptions = {}): TeamApi {
  const baseUrl = options.baseUrl ?? '';
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));

  async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (method !== 'GET') headers[CSRF_HEADER] = CSRF_VALUE;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

    let response: Response;
    try {
      response = await doFetch(baseUrl + path, {
        method,
        headers,
        credentials: 'include',
        cache: 'no-store',
        redirect: 'error',
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      });
    } catch (e) {
      throw new TeamApiError(0, 'network', e instanceof Error ? e.message : 'network error');
    }

    const text = await response.text();
    if (!response.ok) {
      const error = errorFromResponse(response.status, text);
      if (response.status === 401 && !opts.quiet401) options.onUnauthorized?.();
      throw error;
    }
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new TeamApiError(response.status, 'unknown', 'The server answered with invalid JSON');
    }
  }

  const get = <T>(path: string) => request<T>('GET', path);

  /**
   * Reads a whole list. The contract does not say whether list endpoints
   * answer a bare array or a `Page<T>`, so both are accepted; pages are
   * followed through `?cursor=`.
   */
  async function list<T>(path: string): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < MAX_LIST_PAGES; i += 1) {
      const url: string = cursor ? `${path}?cursor=${encodeURIComponent(cursor)}` : path;
      const body: T[] | Page<T> = await get<T[] | Page<T>>(url);
      if (!isPage<T>(body)) return Array.isArray(body) ? body : items;
      items.push(...body.items);
      if (!body.next) break;
      cursor = body.next;
    }
    return items;
  }

  return {
    meta: () => get(routes.META),
    me: () => get(routes.ME),
    loginLocal: (req) => request('POST', routes.LOGIN_LOCAL, { body: req, quiet401: true }),
    logout: () => request('POST', routes.LOGOUT),
    trust: () => get(routes.TRUST),
    myDevices: () => list(routes.DEVICES),

    listMembers: () => list(routes.ADMIN_MEMBERS),
    createMember: (input) => request('POST', routes.ADMIN_MEMBERS, { body: input }),
    patchMember: (id, patch) => request('PATCH', withId(routes.ADMIN_MEMBER, id), { body: patch }),

    listDevices: () => list(routes.ADMIN_DEVICES),
    approveDevice: (id) => request('POST', withId(routes.ADMIN_DEVICE_APPROVE, id)),
    disableDevice: (id) => request('POST', withId(routes.ADMIN_DEVICE_DISABLE, id)),

    listGroups: () => list(routes.ADMIN_GROUPS),
    createGroup: (input) => request('POST', routes.ADMIN_GROUPS, { body: input }),
    updateGroup: (id, input) => request('PUT', withId(routes.ADMIN_GROUP, id), { body: input }),
    deleteGroup: (id) => request('DELETE', withId(routes.ADMIN_GROUP, id)),

    listServers: () => list(routes.ADMIN_SERVERS),
    createServer: (input) => request('POST', routes.ADMIN_SERVERS, { body: input }),
    updateServer: (id, input) => request('PUT', withId(routes.ADMIN_SERVER, id), { body: input }),
    deleteServer: (id) => request('DELETE', withId(routes.ADMIN_SERVER, id)),
    enrollServer: (id) => request('POST', withId(routes.ADMIN_SERVER_ENROLL, id)),

    listPolicies: () => list(routes.ADMIN_POLICIES),
    createPolicy: (input) => request('POST', routes.ADMIN_POLICIES, { body: input }),
    updatePolicy: (id, input) => request('PUT', withId(routes.ADMIN_POLICY, id), { body: input }),
    deletePolicy: (id) => request('DELETE', withId(routes.ADMIN_POLICY, id)),

    listRevocations: () => list(routes.ADMIN_REVOCATIONS),
    revoke: (req) => request('POST', routes.ADMIN_REVOCATIONS, { body: req }),

    audit: (query) => {
      const qs = auditQueryString(query);
      return get(qs ? `${routes.ADMIN_AUDIT}?${qs}` : routes.ADMIN_AUDIT);
    },
    verifyAudit: () => get(routes.ADMIN_AUDIT_VERIFY),
    presence: () => list(routes.ADMIN_PRESENCE),
    cas: () => list(routes.ADMIN_CAS),

    getSettings: () => get(routes.ADMIN_SETTINGS),
    saveSettings: (settings) => request('PUT', routes.ADMIN_SETTINGS, { body: settings }),
  };
}
