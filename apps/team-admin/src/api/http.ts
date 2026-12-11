import type {
  CsrfToken,
  LocalLoginResponse,
  Paged,
  PendingChange,
} from '@jafari-terminal/shared-types/team';

import { auditQueryString } from './audit-query';
import { createGatewayHttp, RECORDING_CONTENT_TYPE, type CastDownload } from './gateway';
import { errorFromResponse, TeamApiError } from './errors';
import { CSRF_HEADER, routes, withId } from './routes';
import type { Outcome, TeamApi } from './types';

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

  /** The parsed body and the HTTP status (a gated call tells `200` from `202` by it). */
  interface Answer<T> {
    status: number;
    body: T;
  }

  async function send<T>(method: string, path: string, opts: RequestOptions): Promise<Answer<T>> {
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
    if (!text) return { status: response.status, body: undefined as T };
    try {
      return { status: response.status, body: JSON.parse(text) as T };
    } catch {
      throw new TeamApiError(response.status, 'unknown', 'The server answered with invalid JSON');
    }
  }

  async function loadCsrf(): Promise<void> {
    csrfToken = (await send<CsrfToken>('GET', routes.CSRF, {})).body.csrfToken;
  }

  async function answer<T>(
    method: string,
    path: string,
    opts: RequestOptions = {},
  ): Promise<Answer<T>> {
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

  const request = async <T>(method: string, path: string, opts: RequestOptions = {}) =>
    (await answer<T>(method, path, opts)).body;

  /**
   * A call the four-eyes rule may hold back: `202 Accepted` carries a
   * `PendingChange` instead of the usual body (phase2.rs, «Changes of phase 1
   * routes»). Any other 2xx is the change applied.
   */
  async function gated<T>(method: string, path: string, body: unknown): Promise<Outcome<T>> {
    const res = await answer<T | PendingChange>(method, path, { body });
    return res.status === 202
      ? { status: 'pending', change: res.body as PendingChange }
      : { status: 'applied', value: res.body as T };
  }

  const get = <T>(path: string) => request<T>('GET', path);

  /**
   * A GET whose body is streamed to the caller (a recording): errors are
   * mapped like any other call, the body is not read here.
   */
  async function stream(path: string, signal?: AbortSignal): Promise<CastDownload> {
    let response: Response;
    try {
      response = await doFetch(baseUrl + path, {
        method: 'GET',
        headers: { Accept: `${RECORDING_CONTENT_TYPE}, application/json` },
        credentials: baseUrl ? 'include' : 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        signal,
      });
    } catch (e) {
      throw new TeamApiError(0, 'network', e instanceof Error ? e.message : 'network error');
    }
    if (!response.ok) {
      const error = errorFromResponse(response.status, await response.text());
      if (response.status === 401) {
        csrfToken = null;
        options.onUnauthorized?.();
      }
      throw error;
    }
    if (!response.body) throw new TeamApiError(response.status, 'unknown', 'empty answer');
    const length = Number(response.headers.get('content-length'));
    return {
      stream: response.body,
      size: Number.isFinite(length) && length > 0 ? length : null,
    };
  }

  /** `a=1&b=x`, leaving out empty values. */
  const withQuery = (path: string, query: Record<string, unknown> = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== null && value !== undefined && value !== '') params.set(key, String(value));
    }
    const qs = params.toString();
    return qs ? `${path}?${qs}` : path;
  };

  /** List endpoints answer a bare JSON array (only the audit log is a `Page`). */
  const list = <T>(path: string) => get<T[]>(path);
  /** The same list route with `?page=`: one `Paged` page cut by the server. */
  const paged = <T>(path: string, query: object) =>
    get<Paged<T>>(withQuery(path, query as Record<string, unknown>));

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
    pageMyDevices: (query) => paged(routes.DEVICES, query),

    loginWebauthn: async (req) => {
      const answer = await request<LocalLoginResponse>('POST', routes.LOGIN_WEBAUTHN, {
        body: req,
        quiet401: true,
        noSession: true,
      });
      if (answer.status === 'ok') csrfToken = answer.csrfToken;
      return answer;
    },
    myWebauthnKeys: () => list(routes.MY_WEBAUTHN_KEYS),
    pageMyWebauthnKeys: (query) => paged(routes.MY_WEBAUTHN_KEYS, query),
    startWebauthnRegistration: (totp) =>
      request('POST', routes.MY_WEBAUTHN_REGISTER_START, { body: { totp } }),
    finishWebauthnRegistration: (req) =>
      request('POST', routes.MY_WEBAUTHN_REGISTER_FINISH, { body: req }),
    removeWebauthnKey: (id) => request('DELETE', withId(routes.MY_WEBAUTHN_KEY, id)),

    listMembers: () => list(routes.ADMIN_MEMBERS),
    pageMembers: (query) => paged(routes.ADMIN_MEMBERS, query),
    createMember: (input) => request('POST', routes.ADMIN_MEMBERS, { body: input }),
    patchMember: (id, patch) => gated('PATCH', withId(routes.ADMIN_MEMBER, id), patch),
    resetMemberCredentials: (id, req) => gated('POST', withId(routes.ADMIN_MEMBER_RESET, id), req),

    listDevices: () => list(routes.ADMIN_DEVICES),
    pageDevices: (query) => paged(routes.ADMIN_DEVICES, query),
    approveDevice: (id) => request('POST', withId(routes.ADMIN_DEVICE_APPROVE, id)),
    disableDevice: (id) => request('POST', withId(routes.ADMIN_DEVICE_DISABLE, id)),

    listGroups: () => list(routes.ADMIN_GROUPS),
    pageGroups: (query) => paged(routes.ADMIN_GROUPS, query),
    createGroup: (input) => request('POST', routes.ADMIN_GROUPS, { body: input }),
    updateGroup: (id, input) => request('PUT', withId(routes.ADMIN_GROUP, id), { body: input }),
    deleteGroup: (id) => request('DELETE', withId(routes.ADMIN_GROUP, id)),

    listServers: () => list(routes.ADMIN_SERVERS),
    pageServers: (query) => paged(routes.ADMIN_SERVERS, query),
    createServer: (input) => request('POST', routes.ADMIN_SERVERS, { body: input }),
    updateServer: (id, input) => gated('PUT', withId(routes.ADMIN_SERVER, id), input),
    deleteServer: (id) => request('DELETE', withId(routes.ADMIN_SERVER, id)),
    enrollServer: (id) => request('POST', withId(routes.ADMIN_SERVER_ENROLL, id)),

    listPolicies: () => list(routes.ADMIN_POLICIES),
    pagePolicies: (query) => paged(routes.ADMIN_POLICIES, query),
    createPolicy: (input) => gated('POST', routes.ADMIN_POLICIES, input),
    updatePolicy: (id, input) => gated('PUT', withId(routes.ADMIN_POLICY, id), input),
    deletePolicy: (id) => request('DELETE', withId(routes.ADMIN_POLICY, id)),

    listRevocations: () => list(routes.ADMIN_REVOCATIONS),
    pageRevocations: (query) => paged(routes.ADMIN_REVOCATIONS, query),
    revoke: (req) => request('POST', routes.ADMIN_REVOCATIONS, { body: req }),

    audit: (query) => {
      const qs = auditQueryString(query);
      return get(qs ? `${routes.ADMIN_AUDIT}?${qs}` : routes.ADMIN_AUDIT);
    },
    verifyAudit: () => get(routes.ADMIN_AUDIT_VERIFY),
    pageAudit: (query) => paged(routes.ADMIN_AUDIT, query),
    presence: () => list(routes.ADMIN_PRESENCE),
    pagePresence: (query) => paged(routes.ADMIN_PRESENCE, query),
    cas: () => list(routes.ADMIN_CAS),
    pageCas: (query) => paged(routes.ADMIN_CAS, query),

    getSettings: () => get(routes.ADMIN_SETTINGS),
    saveSettings: (settings) => request('PUT', routes.ADMIN_SETTINGS, { body: settings }),

    accessRequestsToDecide: () => list(withQuery(routes.ACCESS_REQUESTS, { scope: 'approve' })),
    pageAccessRequestsToDecide: (query) =>
      paged(routes.ACCESS_REQUESTS, { ...query, scope: 'approve' }),
    listAccessRequests: (query) => list(withQuery(routes.ADMIN_ACCESS_REQUESTS, query)),
    pageAccessRequests: (query) => paged(routes.ADMIN_ACCESS_REQUESTS, query),
    decideAccessRequest: (id, decision) =>
      request('POST', withId(routes.ACCESS_REQUEST_DECIDE, id), { body: decision }),
    revokeAccessGrant: (id, comment) =>
      request('POST', withId(routes.ADMIN_ACCESS_REQUEST_REVOKE, id), { body: { comment } }),

    accessCapabilities: () => get(routes.ACCESS_CAPABILITIES),
    accessGrantsToEnd: () => list(withQuery(routes.ACCESS_REQUESTS, { scope: 'granted' })),
    pageAccessGrantsToEnd: (query) => paged(routes.ACCESS_REQUESTS, { ...query, scope: 'granted' }),
    endAccessGrant: (id, comment) =>
      request('POST', withId(routes.ACCESS_REQUEST_END, id), { body: { comment } }),
    adminCounts: () => get(routes.ADMIN_COUNTS),

    listPendingChanges: (status) => list(withQuery(routes.ADMIN_PENDING_CHANGES, { status })),
    approvePendingChange: (id, comment) =>
      request('POST', withId(routes.ADMIN_PENDING_CHANGE_APPROVE, id), { body: { comment } }),
    rejectPendingChange: (id, comment) =>
      request('POST', withId(routes.ADMIN_PENDING_CHANGE_REJECT, id), { body: { comment } }),
    cancelPendingChange: (id) => request('POST', withId(routes.ADMIN_PENDING_CHANGE_CANCEL, id)),

    getSecuritySettings: () => get(routes.ADMIN_SECURITY_SETTINGS),
    saveSecuritySettings: (settings) => gated('PUT', routes.ADMIN_SECURITY_SETTINGS, settings),
    diagnostics: () => get(routes.ADMIN_DIAGNOSTICS),

    rotateCa: (kind) => request('POST', routes.ADMIN_CA_ROTATE, { body: { kind } }),
    retireCa: (id) => request('POST', withId(routes.ADMIN_CA_RETIRE, id)),
    emergencyRetireCa: (id, req) =>
      gated('POST', withId(routes.ADMIN_CA_EMERGENCY_RETIRE, id), req),

    listNotifications: (query) => list(withQuery(routes.ADMIN_NOTIFICATIONS, query)),
    readNotification: (id) => request('POST', withId(routes.ADMIN_NOTIFICATION_READ, id)),
    readAllNotifications: () => request('POST', routes.ADMIN_NOTIFICATIONS_READ_ALL),

    listBreakGlass: () => list(routes.ADMIN_BREAK_GLASS),
    pageBreakGlass: (query) => paged(routes.ADMIN_BREAK_GLASS, query),
    issueBreakGlass: (input) => request('POST', routes.ADMIN_BREAK_GLASS, { body: input }),
    revokeBreakGlass: (id, comment) =>
      request('POST', withId(routes.ADMIN_BREAK_GLASS_REVOKE, id), { body: { comment } }),

    scimStatus: () => get(routes.ADMIN_SCIM),
    createScimToken: () => request('POST', routes.ADMIN_SCIM_TOKEN),
    deleteScimToken: () => request('DELETE', routes.ADMIN_SCIM_TOKEN),

    ...createGatewayHttp({
      baseUrl,
      get,
      request: (method, path, opts) => request(method, path, opts),
      stream,
    }),
  };
}
