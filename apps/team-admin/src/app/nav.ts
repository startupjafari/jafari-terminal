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
  | 'myDevices';

export type NavSection = 'monitor' | 'access' | 'security' | 'space' | 'account';

export interface NavItem {
  id: ScreenId;
  path: string;
  label: MessageKey;
  section: NavSection;
  roles: readonly Role[];
}

const ADMINS: readonly Role[] = ['owner', 'admin'];

/**
 * Every screen and who may open it. The server enforces the same rules; this
 * table only keeps people from seeing entries that would answer `forbidden`.
 * - owner, admin: everything;
 * - auditor: audit log and presence, read-only (contract: `Role::Auditor`);
 * - member: only their own devices.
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
  { id: 'policies', path: '/policies', label: 'nav.policies', section: 'access', roles: ADMINS },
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
  { id: 'settings', path: '/settings', label: 'nav.settings', section: 'space', roles: ADMINS },
  {
    id: 'myDevices',
    path: '/my/devices',
    label: 'nav.myDevices',
    section: 'account',
    roles: [...ADMINS, 'member'],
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

/** Whether the role may change things at all (auditor and member only read). */
export function canManage(role: Role): boolean {
  return ADMINS.includes(role);
}

/** Where a role lands after sign-in. */
export function homePath(role: Role): string {
  return navFor(role)[0]?.path ?? '/';
}

export function screenForPath(pathname: string): NavItem | undefined {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  return NAV.find((item) => item.path === clean);
}
