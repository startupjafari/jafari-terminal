import { describe, expect, it } from 'vitest';

import { canManage, canOpen, homePath, NAV, navFor, screenForPath } from './nav';

const ids = (role: Parameters<typeof navFor>[0]) => navFor(role).map((item) => item.id);

describe('role-based navigation', () => {
  it('gives owner and admin every admin screen', () => {
    for (const role of ['owner', 'admin'] as const) {
      expect(ids(role)).toEqual([
        'overview',
        'audit',
        'members',
        'devices',
        'servers',
        'groups',
        'policies',
        'revocations',
        'authorities',
        'settings',
        'myDevices',
      ]);
      expect(canManage(role)).toBe(true);
      expect(homePath(role)).toBe('/');
    }
  });

  it('gives the auditor only presence and audit, read-only', () => {
    expect(ids('auditor')).toEqual(['presence', 'audit']);
    expect(canManage('auditor')).toBe(false);
    expect(canOpen('auditor', 'overview')).toBe(false);
    expect(canOpen('auditor', 'members')).toBe(false);
    expect(canOpen('auditor', 'settings')).toBe(false);
    expect(canOpen('auditor', 'myDevices')).toBe(false);
    expect(homePath('auditor')).toBe('/presence');
  });

  it('gives a member only their own devices', () => {
    expect(ids('member')).toEqual(['myDevices']);
    expect(canManage('member')).toBe(false);
    expect(canOpen('member', 'audit')).toBe(false);
    expect(canOpen('member', 'devices')).toBe(false);
    expect(homePath('member')).toBe('/my/devices');
  });

  it('finds the screen of a path, ignoring a trailing slash', () => {
    expect(screenForPath('/')?.id).toBe('overview');
    expect(screenForPath('/audit/')?.id).toBe('audit');
    expect(screenForPath('/my/devices')?.id).toBe('myDevices');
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
