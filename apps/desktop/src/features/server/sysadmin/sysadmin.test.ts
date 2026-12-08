import { describe, expect, it } from 'vitest';
import type {
  CronTable,
  SchedulerOverview,
  TimerUnit,
  UserAccount,
} from '@jafari-terminal/shared-types';

import { adminGroupsOf } from './common';
import { describeCron, describeTimerRule, presetExpression } from './cronText';
import { octal, parseOctal } from './PermissionsView';
import { jobRows, weekCells } from './SchedulerSection';
import { userStatus } from './UsersSection';

const HOUR = 3_600_000;
const NOW = 1_765_180_800_000; // 2025-12-08 08:00 UTC, on an hour

function overview(over: Partial<SchedulerOverview> = {}): SchedulerOverview {
  const table: CronTable = {
    source: { kind: 'user', owner: 'deploy' },
    editable: true,
    checksum: 'abc',
    error: null,
    entries: [
      {
        line: 1,
        schedule: '30 2 * * *',
        user: 'deploy',
        command: '/usr/local/bin/backup.sh --full',
        comment: null,
        enabled: true,
        nextRuns: [NOW + 18 * HOUR + 30 * 60_000],
        weekHours: [18, 42],
        atBoot: false,
      },
      {
        line: 3,
        schedule: '@reboot',
        user: 'deploy',
        command: 'echo up',
        comment: 'boot note',
        enabled: false,
        nextRuns: [],
        weekHours: [],
        atBoot: true,
      },
    ],
  };
  const timer: TimerUnit = {
    name: 'apt-daily.timer',
    description: 'Daily apt download activities',
    service: 'apt-daily.service',
    command: '/usr/lib/apt/apt.systemd.daily update',
    user: '',
    schedule: ['*-*-* 06,18:00:00'],
    activeState: 'active',
    unitFileState: 'enabled',
    nextRun: NOW + 10 * HOUR,
    lastRun: NOW - 2 * HOUR,
    lastResult: 'success',
  };
  return {
    serverNow: NOW,
    utcOffsetMinutes: 0,
    user: 'deploy',
    cronAvailable: true,
    tables: [table],
    timersAvailable: true,
    timers: [timer],
    truncated: false,
    ...over,
  };
}

describe('cron in words', () => {
  it('describes common schedules in Russian', () => {
    expect(describeCron('30 2 * * *')).toBe('Каждый день, в 02:30');
    expect(describeCron('*/15 * * * *')).toBe('Каждый день, каждые 15 мин');
    expect(describeCron('0 9 * * 1-5')).toBe('По дням недели: пн–пт, в 09:00');
    expect(describeCron('0 0 1 jan,jul *')).toBe('По числам: 1, в 00:00, в месяцы: янв, июл');
    expect(describeCron('@reboot')).toBe('При загрузке системы');
    expect(describeCron('@daily')).toBe('Каждый день, в 00:00');
    expect(describeCron('0 */4 * * sun')).toBe('По дням недели: вс, каждые 4 ч в :00');
  });

  it('gives nothing for a malformed expression (the core says why)', () => {
    expect(describeCron('* * *')).toBe('');
  });

  it('builds expressions from presets', () => {
    const o = { every: 1, hour: 3, minute: 5, weekday: 1, day: 15 };
    expect(presetExpression('minute', { ...o, every: 10 })).toBe('*/10 * * * *');
    expect(presetExpression('minute', o)).toBe('* * * * *');
    expect(presetExpression('hourly', { ...o, every: 6 })).toBe('5 */6 * * *');
    expect(presetExpression('daily', o)).toBe('5 3 * * *');
    expect(presetExpression('weekly', o)).toBe('5 3 * * 1');
    expect(presetExpression('monthly', o)).toBe('5 3 15 * *');
    expect(presetExpression('custom', o)).toBeNull();
  });
});

describe('permission bits', () => {
  it('round-trips octal modes with the special bits', () => {
    expect(octal(0o100755)).toBe('0755');
    expect(octal(0o2775)).toBe('2775');
    expect(parseOctal('644')).toBe(0o644);
    expect(parseOctal('4755')).toBe(0o4755);
    expect(parseOctal('9')).toBeNull();
    expect(parseOctal('07777')).toBeNull();
  });
});

describe('scheduler rows and calendar', () => {
  it('lists cron entries and timers in one table', () => {
    const rows = jobRows(overview());
    expect(rows.map((r) => [r.kind, r.name, r.enabled])).toEqual([
      ['cron', 'backup.sh', true],
      ['cron', 'boot note', false],
      ['timer', 'apt-daily.timer', true],
    ]);
    expect(rows[0]!.description).toBe('Каждый день, в 02:30');
    expect(rows[2]!.user).toBe('root');
    expect(rows[2]!.state).toBe('active · enabled');
  });

  it('places runs into the hours of the coming week', () => {
    const ov = overview();
    const rows = jobRows(ov);
    const runs = [NOW + 10 * HOUR, NOW + 22 * HOUR, NOW + 400 * HOUR];
    const cells = weekCells(ov, rows, [{ expression: '*-*-* 06,18:00:00', runs }]);
    expect(cells.get(18)!.map((r) => r.name)).toEqual(['backup.sh']);
    expect(cells.get(42)!.map((r) => r.name)).toEqual(['backup.sh']);
    expect(cells.get(10)!.map((r) => r.name)).toEqual(['apt-daily.timer']);
    expect(cells.get(22)!.map((r) => r.name)).toEqual(['apt-daily.timer']);
    // beyond the week, and disabled jobs, are left out
    expect([...cells.keys()].every((h) => h < 168)).toBe(true);
    expect([...cells.values()].flat().some((r) => r.name === 'boot note')).toBe(false);
  });

  it('falls back to the next run when the calendar is unknown', () => {
    const ov = overview({ tables: [] });
    const cells = weekCells(ov, jobRows(ov), []);
    expect([...cells.keys()]).toEqual([10]);
  });
});

describe('ui3: scheduler next run and result', () => {
  it('shows the next run only when it is known for sure', () => {
    const rows = jobRows(overview());
    expect(rows[0]!.next).toBe(NOW + 18 * HOUR + 30 * 60_000);
    expect(rows[0]!.status).toBe('ok');
    // disabled @reboot: no next run, and it says why
    expect(rows[1]!.next).toBeNull();
    expect(rows[1]!.nextNote).toBe('Задача отключена — запусков не будет');
    expect(rows[1]!.status).toBe('stopped');
    // without a cron daemon the core's times are not trusted
    expect(jobRows(overview({ cronAvailable: false }))[0]!.next).toBeNull();
  });

  it('reports a timer’s last result and hides the next run of an inactive timer', () => {
    const ov = overview();
    expect(jobRows(ov)[2]!.result).toEqual({ status: 'ok', text: 'успешно' });
    const failed = overview({
      timers: [{ ...ov.timers[0]!, activeState: 'inactive', lastResult: 'exit-code' }],
    });
    const row = jobRows(failed)[2]!;
    expect(row.next).toBeNull();
    expect(row.result).toEqual({ status: 'error', text: 'exit-code' });
  });

  it('puts systemd timer rules into words', () => {
    expect(describeTimerRule('daily')).toBe('каждый день в 00:00');
    expect(describeTimerRule('OnBootSec=15min')).toBe('через 15min после загрузки');
    expect(describeTimerRule('OnUnitActiveSec=1h')).toBe('каждые 1h после последнего запуска');
    expect(describeTimerRule('*-*-* 06,18:00:00')).toBe('');
  });
});

describe('ui3: users', () => {
  const user = (over: Partial<UserAccount> = {}): UserAccount => ({
    name: 'deploy',
    uid: 1001,
    gid: 1001,
    group: 'deploy',
    gecos: '',
    home: '/home/deploy',
    shell: '/bin/bash',
    system: false,
    canLogin: true,
    groups: ['docker', 'sudo'],
    password: null,
    ...over,
  });

  it('states admin-group membership as a fact', () => {
    expect(adminGroupsOf(user())).toEqual(['sudo']);
    expect(adminGroupsOf(user({ group: 'wheel', groups: [] }))).toEqual(['wheel']);
    expect(adminGroupsOf(user({ groups: ['docker'] }))).toEqual([]);
  });

  it('turns the account state into a status with words', () => {
    expect(userStatus(user()).status).toBe('ok');
    expect(userStatus(user({ canLogin: false, shell: '/usr/sbin/nologin' })).status).toBe(
      'stopped',
    );
    expect(userStatus(user({ password: 'locked' }))).toEqual({
      status: 'warning',
      text: 'вход разрешён · заблокирован',
    });
  });
});
