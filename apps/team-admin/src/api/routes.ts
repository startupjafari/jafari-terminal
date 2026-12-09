/**
 * Route paths of API v1. Mirrors `routes` in crates/jafari-team-proto/src/lib.rs
 * (ts-rs exports the types but not the constants); keep the two in step.
 */
export const routes = {
  META: '/api/v1/meta',
  LOGIN_PAGE: '/login',
  LOGIN_LOCAL: '/api/v1/auth/local',
  OIDC_START: '/auth/oidc/start',
  LOGOUT: '/api/v1/auth/logout',
  ME: '/api/v1/me',
  DEVICES: '/api/v1/devices',
  TRUST: '/api/v1/trust',
  ADMIN_MEMBERS: '/api/v1/admin/members',
  ADMIN_MEMBER: '/api/v1/admin/members/{id}',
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

/** URL that starts SSO; `login` carries the pending Terminal/CLI login to approve. */
export function oidcStartUrl(login?: string | null): string {
  return login ? `${routes.OIDC_START}?login=${encodeURIComponent(login)}` : routes.OIDC_START;
}
