import type { CsrfToken, LocalLoginResponse } from '@jafari-terminal/shared-types/team';

import { auditQueryString } from './audit-query';
import { errorFromResponse, TeamApiError } from './errors';
import { CSRF_HEADER, routes, withId } from './routes';
import type { TeamApi } from './types';

/**
 * CSRF (crates/jafari-team-server/src/http/mod.rs): the session is an HttpOnly
 * `SameSite=Strict` cookie, and every non-GET request authenticated by it must
 * also carry the session's CSRF token in `x-csrf-token`. The token comes with
 * a successful local sign-in (`LocalLoginResponse.csrfToken`) or, for a
 * session that already exists (page reload, sign-in through SSO), from
 * `GET /api/v1/auth/csrf`. It is kept in memory only.
 */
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
  /** Sent before a session exists (sign-in steps): no CSRF token is needed or fetched. */
  noSession?: boolean;
}

function isCsrfRejection(e: TeamApiError): boolean {
  return e.status === 403 && e.code === 'forbidden' && /csrf/i.test(e.message);
}

export function createHttpApi(options: HttpOptions = {}): TeamApi {
  const baseUrl = options.baseUrl ?? '';
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));
  let csrfToken: string | null = null;

  async function send<T>(method: string, path: string, opts: RequestOptions): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (method !== 'GET' && csrfToken) headers[CSRF_HEADER] = csrfToken;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

    let response: Response;
    try {
      response = await doFetch(baseUrl + path, {
        method,
        headers,
        // Same origin is how the Team Server serves the console; a separate
        // `baseUrl` (development) needs the cookie sent across origins.
        credentials: baseUrl ? 'include' : 'same-origin',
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
      if (response.status === 401) {
        csrfToken = null;
        if (!opts.quiet401) options.onUnauthorized?.();
      }
      throw error;
    }
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new TeamApiError(response.status, 'unknown', 'The server answered with invalid JSON');
    }
  }

  async function loadCsrf(): Promise<void> {
    csrfToken = (await send<CsrfToken>('GET', routes.CSRF, {})).csrfToken;
  }

  async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const needsCsrf = method !== 'GET' && !opts.noSession;
    if (needsCsrf && !csrfToken) await loadCsrf();
    try {
      return await send<T>(method, path, opts);
    } catch (e) {
      // The token is bound to the session: after a sign-in in another tab the
      // one in memory is stale. Fetch the current one and repeat once.
      if (needsCsrf && e instanceof TeamApiError && isCsrfRejection(e)) {
        await loadCsrf();
        return send<T>(method, path, opts);
      }
      throw e;
    }
  }

  const get = <T>(path: string) => request<T>('GET', path);

  /** List endpoints answer a bare JSON array (only the audit log is a `Page`). */
  const list = <T>(path: string) => get<T[]>(path);

  return {
    meta: () => get(routes.META),
    me: () => get(routes.ME),
    loginLocal: async (req) => {
      const answer = await request<LocalLoginResponse>('POST', routes.LOGIN_LOCAL, {
        body: req,
        quiet401: true,
        noSession: true,
      });
      if (answer.status === 'ok') csrfToken = answer.csrfToken;
      return answer;
    },
    changeLocalPassword: (req) =>
      request('POST', routes.LOCAL_PASSWORD, { body: req, quiet401: true, noSession: true }),
    logout: async () => {
      try {
        await request<void>('POST', routes.LOGOUT);
      } finally {
        csrfToken = null;
      }
    },
    trust: () => get(routes.TRUST),
    myDevices: () => list(routes.DEVICES),

    listMembers: () => list(routes.ADMIN_MEMBERS),
    createMember: (input) => request('POST', routes.ADMIN_MEMBERS, { body: input }),
    patchMember: (id, patch) => request('PATCH', withId(routes.ADMIN_MEMBER, id), { body: patch }),
    resetMemberCredentials: (id, req) =>
      request('POST', withId(routes.ADMIN_MEMBER_RESET, id), { body: req }),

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
