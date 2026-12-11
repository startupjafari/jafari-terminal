/**
 * Route paths of API v1. Mirrors `routes` in crates/jafari-team-proto/src/lib.rs,
 * `server_ext::routes`, `phase2::routes`, `webauthn::routes` and `phase3_client::routes` (ts-rs exports the types but not the constants);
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

  // Phase 2 (`phase2::routes`).
  ACCESS_REQUESTS: '/api/v1/access/requests',
  ACCESS_REQUEST_DECIDE: '/api/v1/access/requests/{id}/decide',
  ADMIN_ACCESS_REQUESTS: '/api/v1/admin/access-requests',
  ADMIN_ACCESS_REQUEST_REVOKE: '/api/v1/admin/access-requests/{id}/revoke',
  ADMIN_PENDING_CHANGES: '/api/v1/admin/pending-changes',
  ADMIN_PENDING_CHANGE_APPROVE: '/api/v1/admin/pending-changes/{id}/approve',
  ADMIN_PENDING_CHANGE_REJECT: '/api/v1/admin/pending-changes/{id}/reject',
  ADMIN_PENDING_CHANGE_CANCEL: '/api/v1/admin/pending-changes/{id}/cancel',
  ADMIN_SECURITY_SETTINGS: '/api/v1/admin/settings/security',
  ADMIN_DIAGNOSTICS: '/api/v1/admin/diagnostics',
  ADMIN_CA_ROTATE: '/api/v1/admin/cas/rotate',
  ADMIN_CA_RETIRE: '/api/v1/admin/cas/{id}/retire',
  ADMIN_CA_EMERGENCY_RETIRE: '/api/v1/admin/cas/{id}/emergency-retire',
  ADMIN_NOTIFICATIONS: '/api/v1/admin/notifications',
  ADMIN_NOTIFICATION_READ: '/api/v1/admin/notifications/{id}/read',
  ADMIN_NOTIFICATIONS_READ_ALL: '/api/v1/admin/notifications/read-all',
  ADMIN_BREAK_GLASS: '/api/v1/admin/break-glass',
  ADMIN_BREAK_GLASS_REVOKE: '/api/v1/admin/break-glass/{id}/revoke',
  ADMIN_SCIM: '/api/v1/admin/scim',
  ADMIN_SCIM_TOKEN: '/api/v1/admin/scim/token',

  // Phase 3 (`webauthn::routes`).
  LOGIN_WEBAUTHN: '/api/v1/auth/local/webauthn',
  MY_WEBAUTHN_KEYS: '/api/v1/me/webauthn',
  MY_WEBAUTHN_REGISTER_START: '/api/v1/me/webauthn/register/start',
  MY_WEBAUTHN_REGISTER_FINISH: '/api/v1/me/webauthn/register/finish',
  MY_WEBAUTHN_KEY: '/api/v1/me/webauthn/{id}',

  // Phase 3, client side (`phase3_client::routes`): additive, `404` on an older server.
  ACCESS_CAPABILITIES: '/api/v1/access/capabilities',
  ACCESS_REQUEST_END: '/api/v1/access/requests/{id}/end',
  ADMIN_COUNTS: '/api/v1/admin/counts',
  ADMIN_SERVER_PREPARE: '/api/v1/admin/servers/{id}/prepare',
} as const;

/** Fills the `{id}` segment of a route. */
export function withId(route: string, id: string): string {
  return route.replace('{id}', encodeURIComponent(id));
}

/** Header of the CSRF token (`server_ext::CSRF_HEADER`). */
export const CSRF_HEADER = 'x-csrf-token';

/** The console's own sign-in route (not `/login`: the server owns that path). */
export const SIGNIN_PATH = '/signin';
