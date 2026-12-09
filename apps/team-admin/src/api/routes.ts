/**
 * Route paths of API v1. Mirrors `routes` in crates/jafari-team-proto/src/lib.rs
 * and `server_ext::routes` (ts-rs exports the types but not the constants);
 * keep them in step.
 *
 * Paths the Team Server answers itself and the SPA must never use as its own
 * routes: `/login` (the server-rendered page a Terminal/CLI `verification_url`
 * opens, where a pending login is approved or denied), `/login/assets/*`,
 * `/api/*` and `/auth/*`. The console's own sign-in screen lives at `/signin`.
 */
export const routes = {
  META: '/api/v1/meta',
  LOGIN_LOCAL: '/api/v1/auth/local',
  LOCAL_PASSWORD: '/api/v1/auth/local/password',
  CSRF: '/api/v1/auth/csrf',
  OIDC_START: '/auth/oidc/start',
  LOGOUT: '/api/v1/auth/logout',
  ME: '/api/v1/me',
  DEVICES: '/api/v1/devices',
  TRUST: '/api/v1/trust',
  ADMIN_MEMBERS: '/api/v1/admin/members',
  ADMIN_MEMBER: '/api/v1/admin/members/{id}',
  ADMIN_MEMBER_RESET: '/api/v1/admin/members/{id}/reset-credentials',
  ADMIN_DEVICES: '/api/v1/admin/devices',
  ADMIN_DEVICE_APPROVE: '/api/v1/admin/devices/{id}/approve',
  ADMIN_DEVICE_DISABLE: '/api/v1/admin/devices/{id}/disable',
  ADMIN_GROUPS: '/api/v1/admin/groups',
  ADMIN_GROUP: '/api/v1/admin/groups/{id}',
  ADMIN_SERVERS: '/api/v1/admin/servers',
  ADMIN_SERVER: '/api/v1/admin/servers/{id}',
  ADMIN_SERVER_ENROLL: '/api/v1/admin/servers/{id}/enroll',
  ADMIN_POLICIES: '/api/v1/admin/policies',
  ADMIN_POLICY: '/api/v1/admin/policies/{id}',
  ADMIN_REVOCATIONS: '/api/v1/admin/revocations',
  ADMIN_AUDIT: '/api/v1/admin/audit',
  ADMIN_AUDIT_VERIFY: '/api/v1/admin/audit/verify',
  ADMIN_PRESENCE: '/api/v1/admin/presence',
  ADMIN_CAS: '/api/v1/admin/cas',
  ADMIN_SETTINGS: '/api/v1/admin/settings',
} as const;

/** Fills the `{id}` segment of a route. */
export function withId(route: string, id: string): string {
  return route.replace('{id}', encodeURIComponent(id));
}

/** Header of the CSRF token (`server_ext::CSRF_HEADER`). */
export const CSRF_HEADER = 'x-csrf-token';

/** The console's own sign-in route (not `/login`: the server owns that path). */
export const SIGNIN_PATH = '/signin';
