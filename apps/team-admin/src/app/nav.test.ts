import { describe, expect, it } from 'vitest';

import {
  canManage,
  canOpen,
  canReadNotifications,
  homePath,
  NAV,
  navFor,
  screenForPath,
} from './nav';

const ids = (role: Parameters<typeof navFor>[0]) => navFor(role).map((item) => item.id);

const ADMIN_SCREENS = [
  'overview',
  'sessions',
  'recordings',
  'audit',
  'members',
  'devices',
  'servers',
  'groups',
  'gateways',
  'policies',
  'access',
  'changes',
  'revocations',
  'authorities',
  'breakGlass',
  'security',
  'settings',
  'scim',
  'myDevices',
  'myKeys',
];

describe('role-based navigation', () => {
  it('gives owner and admin every admin screen', () => {
    for (const role of ['owner', 'admin'] as const) {
      expect(ids(role)).toEqual(ADMIN_SCREENS);
      expect(canManage(role)).toBe(true);
      expect(homePath(role)).toBe('/');
    }
  });

  it('gives the auditor the read-only screens the server lets it read', () => {
    // Exactly the `audit_reader` gates: notifications (the bell), access history,
    // pending changes, the break-glass list and (phase 3) gateways, gateway
    // sessions and recordings — never settings or SCIM.
    expect(canReadNotifications('auditor')).toBe(true);
    expect(ids('auditor')).toEqual([
      'presence',
      'sessions',
      'recordings',
      'audit',
      'gateways',
      'access',
      'changes',
      'breakGlass',
      'myKeys',
    ]);
    expect(canOpen('auditor', 'security')).toBe(false);
    expect(canOpen('auditor', 'scim')).toBe(false);
    expect(canManage('auditor')).toBe(false);
    expect(canOpen('auditor', 'overview')).toBe(false);
    expect(canOpen('auditor', 'members')).toBe(false);
    expect(canOpen('auditor', 'settings')).toBe(false);
    expect(canOpen('auditor', 'myDevices')).toBe(false);
    expect(homePath('auditor')).toBe('/presence');
  });

  it('gives a member their own devices and the requests they may approve', () => {
    // `GET /access-requests?scope=approve` is open to every member: a
    // member named as approver in a policy decides there.
    expect(ids('member')).toEqual(['access', 'myDevices', 'myKeys']);
    expect(canOpen('member', 'changes')).toBe(false);
    expect(canReadNotifications('member')).toBe(false);
    expect(canOpen('member', 'breakGlass')).toBe(false);
    expect(canManage('member')).toBe(false);
    expect(canOpen('member', 'audit')).toBe(false);
    expect(canOpen('member', 'devices')).toBe(false);
    // Recordings hold secrets; gateway sessions are other people's.
    expect(canOpen('member', 'sessions')).toBe(false);
    expect(canOpen('member', 'recordings')).toBe(false);
    expect(canOpen('member', 'gateways')).toBe(false);
    expect(homePath('member')).toBe('/my/devices');
  });

  it('finds the screen of a path, ignoring a trailing slash', () => {
    expect(screenForPath('/')?.id).toBe('overview');
    expect(screenForPath('/audit/')?.id).toBe('audit');
    expect(screenForPath('/my/devices')?.id).toBe('myDevices');
    expect(screenForPath('/my/security-keys')?.id).toBe('myKeys');
    expect(screenForPath('/nope')).toBeUndefined();
  });

  it('never claims a path the Team Server answers itself', () => {
    for (const item of NAV) {
      expect(item.path).not.toMatch(/^\/(login|api|auth)(\/|$)/);
    }
    // `/authorities` only shares a prefix with `/auth/`.
    expect(screenForPath('/authorities')?.id).toBe('authorities');
    expect(screenForPath('/login')).toBeUndefined();
  });
});
