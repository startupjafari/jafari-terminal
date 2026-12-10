import type { Role } from '@jafari-terminal/shared-types/team';

import type { MessageKey } from '../i18n';

export type ScreenId =
  | 'overview'
  | 'presence'
  | 'members'
  | 'devices'
  | 'servers'
  | 'groups'
  | 'policies'
  | 'revocations'
  | 'audit'
  | 'authorities'
  | 'settings'
  | 'myDevices'
  | 'myKeys'
  | 'access'
  | 'changes'
  | 'security'
  | 'breakGlass'
  | 'scim'
  | 'gateways'
  | 'sessions'
  | 'recordings';

export type NavSection = 'monitor' | 'access' | 'security' | 'space' | 'account';

export interface NavItem {
  id: ScreenId;
  path: string;
  label: MessageKey;
  section: NavSection;
  roles: readonly Role[];
}

const ADMINS: readonly Role[] = ['owner', 'admin'];
const READERS: readonly Role[] = ['owner', 'admin', 'auditor'];

/**
 * Every screen and who may open it. The server enforces the same rules; this
 * table only keeps people from seeing entries that would answer `forbidden`.
 * - owner, admin: everything (inside a screen some actions are the owner's
 *   only: security settings, CA rotation, break-glass, SCIM token);
 * - auditor: audit log, presence, notifications, access requests, pending
 *   changes, break-glass certificates and (phase 3) gateways, gateway
 *   sessions and recordings, read-only (`Auth::audit_reader`); terminating a
 *   session is the admins', the gateway settings of the space the owner's;
 * - member: their own devices, and access requests they were named to decide
 *   (`GET /access/requests?scope=approve` answers any member).
 *
 * No path here may be `/login`, `/login/…`, `/api/…` or `/auth/…`: the Team
 * Server answers those itself and never hands them to the SPA.
 */
export const NAV: readonly NavItem[] = [
  { id: 'overview', path: '/', label: 'nav.overview', section: 'monitor', roles: ADMINS },
  {
    id: 'presence',
    path: '/presence',
    label: 'nav.presence',
    section: 'monitor',
    roles: ['auditor'],
  },
  {
    id: 'sessions',
    path: '/sessions',
    label: 'nav.sessions',
    section: 'monitor',
    roles: READERS,
  },
  {
    id: 'recordings',
    path: '/recordings',
    label: 'nav.recordings',
    section: 'monitor',
    roles: READERS,
  },
  {
    id: 'audit',
    path: '/audit',
    label: 'nav.audit',
    section: 'monitor',
    roles: [...ADMINS, 'auditor'],
  },
  { id: 'members', path: '/members', label: 'nav.members', section: 'access', roles: ADMINS },
  { id: 'devices', path: '/devices', label: 'nav.devices', section: 'access', roles: ADMINS },
  { id: 'servers', path: '/servers', label: 'nav.servers', section: 'access', roles: ADMINS },
  { id: 'groups', path: '/groups', label: 'nav.groups', section: 'access', roles: ADMINS },
  {
    id: 'gateways',
    path: '/gateways',
    label: 'nav.gateways',
    section: 'access',
    roles: READERS,
  },
  { id: 'policies', path: '/policies', label: 'nav.policies', section: 'access', roles: ADMINS },
  {
    id: 'access',
    path: '/access',
    label: 'nav.access',
    section: 'access',
    roles: [...READERS, 'member'],
  },
  { id: 'changes', path: '/changes', label: 'nav.changes', section: 'access', roles: READERS },
  {
    id: 'revocations',
    path: '/revocations',
    label: 'nav.revocations',
    section: 'security',
    roles: ADMINS,
  },
  {
    id: 'authorities',
    path: '/authorities',
    label: 'nav.authorities',
    section: 'security',
    roles: ADMINS,
  },
  {
    id: 'breakGlass',
    path: '/break-glass',
    label: 'nav.breakGlass',
    section: 'security',
    roles: READERS,
  },
  { id: 'security', path: '/security', label: 'nav.security', section: 'security', roles: ADMINS },
  { id: 'settings', path: '/settings', label: 'nav.settings', section: 'space', roles: ADMINS },
  { id: 'scim', path: '/scim', label: 'nav.scim', section: 'space', roles: ADMINS },
  {
    id: 'myDevices',
    path: '/my/devices',
    label: 'nav.myDevices',
    section: 'account',
    roles: [...ADMINS, 'member'],
  },
  {
    // Every role signs in; a local account adds keys here (phase 3).
    id: 'myKeys',
    path: '/my/security-keys',
    label: 'nav.myKeys',
    section: 'account',
    roles: [...READERS, 'member'],
  },
];

export const NAV_SECTIONS: readonly NavSection[] = [
  'monitor',
  'access',
  'security',
  'space',
  'account',
];

export function navFor(role: Role): NavItem[] {
  return NAV.filter((item) => item.roles.includes(role));
}

export function canOpen(role: Role, id: ScreenId): boolean {
  return NAV.some((item) => item.id === id && item.roles.includes(role));
}

/**
 * Who sees the bell and its notifications panel (in the sidebar, as in StudentHub; there
 * is no notifications screen). The address of the old screen opens the panel.
 */
export function canReadNotifications(role: Role): boolean {
  return READERS.includes(role);
}

/** The address of the former notifications screen: kept so old links open the panel. */
export const NOTIFICATIONS_PATH = '/notifications';

/** Whether the role may change things at all (auditor and member only read). */
export function canManage(role: Role): boolean {
  return ADMINS.includes(role);
}

/** A member's console is first of all their devices; the others land on their first screen. */
const HOME: Partial<Record<Role, ScreenId>> = { member: 'myDevices' };

/** Where a role lands after sign-in. */
export function homePath(role: Role): string {
  const preferred = HOME[role];
  const items = navFor(role);
  return (items.find((item) => item.id === preferred) ?? items[0])?.path ?? '/';
}

export function screenForPath(pathname: string): NavItem | undefined {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  return NAV.find((item) => item.path === clean);
}
