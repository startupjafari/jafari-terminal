import { t, type MessageKey } from '../../../shared/i18n';

/**
 * A cron expression in words (ТЗ §17 «понятное текстовое описание»): the
 * builder shows it under the fields, the table under each schedule. Only
 * describes — validity and next runs come from the core (`sched_cron_check`).
 */

const DOW_NAMES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};
const MON_NAMES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const SHORTCUTS: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

const isNum = (s: string) => /^\d+$/.test(s);
const pad = (n: number) => String(n).padStart(2, '0');

function named(part: string, names: Record<string, number>): string {
  return part.replace(/[a-z]{3}/gi, (m) => String(names[m.toLowerCase()] ?? m));
}

/** `1-5` → «пн–пт», `0,6` → «вс, сб» (7 is Sunday too). */
function listText(field: string, label: (n: number) => string): string {
  return field
    .split(',')
    .map((p) => {
      const [range, step] = p.split('/');
      const [a, b] = (range ?? '').split('-');
      const lab = (s: string | undefined) =>
        s !== undefined && isNum(s) ? label(Number(s)) : (s ?? '');
      const base =
        b !== undefined ? `${lab(a)}–${lab(b)}` : range === '*' ? t('sched.desc.any') : lab(a);
      return step ? t('sched.desc.stepOf', { base, step }) : base;
    })
    .join(', ');
}

function timeText(m: string, h: string): string {
  if (m === '*' && h === '*') return t('sched.desc.everyMinute');
  const mStep = /^\*\/(\d+)$/.exec(m);
  if (mStep && h === '*') return t('sched.desc.everyNMinutes', { n: mStep[1]! });
  if (isNum(m) && h === '*') return t('sched.desc.hourlyAt', { m: pad(Number(m)) });
  const hStep = /^\*\/(\d+)$/.exec(h);
  if (isNum(m) && hStep) return t('sched.desc.everyNHours', { n: hStep[1]!, m: pad(Number(m)) });
  const ms = m.split(',');
  const hs = h.split(',');
  if (ms.every(isNum) && hs.every(isNum) && ms.length * hs.length <= 6) {
    const times = hs.flatMap((hh) => ms.map((mm) => `${pad(Number(hh))}:${pad(Number(mm))}`));
    return t('sched.desc.at', { times: times.join(', ') });
  }
  return t('sched.desc.fields', { m, h });
}

function dayText(dom: string, dow: string): string {
  const dowText = () =>
    listText(named(dow, DOW_NAMES), (n) => t(`sched.dow.${n % 7}` as MessageKey));
  if (dom === '*' && dow === '*') return t('sched.desc.everyDay');
  if (dom === '*') return t('sched.desc.onWeekdays', { days: dowText() });
  if (dow === '*') return t('sched.desc.onDates', { dates: listText(dom, String) });
  return t('sched.desc.onDatesOr', { dates: listText(dom, String), days: dowText() });
}

export function describeCron(expression: string): string {
  const text = expression.trim().toLowerCase();
  if (text === '@reboot') return t('sched.desc.reboot');
  const expanded = SHORTCUTS[text] ?? text;
  const f = expanded.split(/\s+/);
  if (f.length !== 5) return '';
  const [m, h, dom, mon, dow] = f as [string, string, string, string, string];
  const month =
    mon === '*'
      ? ''
      : `, ${t('sched.desc.inMonths', {
          months: listText(named(mon, MON_NAMES), (n) => t(`sched.mon.${n}` as MessageKey)),
        })}`;
  return `${dayText(dom, dow)}, ${timeText(m, h)}${month}`;
}

/** The builder's presets: fields from simple choices. */
export type Preset = 'minute' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'custom';

export function presetExpression(
  preset: Preset,
  o: { every: number; hour: number; minute: number; weekday: number; day: number },
): string | null {
  switch (preset) {
    case 'minute':
      return o.every > 1 ? `*/${o.every} * * * *` : '* * * * *';
    case 'hourly':
      return o.every > 1 ? `${o.minute} */${o.every} * * *` : `${o.minute} * * * *`;
    case 'daily':
      return `${o.minute} ${o.hour} * * *`;
    case 'weekly':
      return `${o.minute} ${o.hour} * * ${o.weekday}`;
    case 'monthly':
      return `${o.minute} ${o.hour} ${o.day} * *`;
    case 'custom':
      return null;
  }
}

const CALENDAR_WORDS: Record<string, MessageKey> = {
  minutely: 'ui3.security.timer.minutely',
  hourly: 'ui3.security.timer.hourly',
  daily: 'ui3.security.timer.daily',
  weekly: 'ui3.security.timer.weekly',
  monthly: 'ui3.security.timer.monthly',
  quarterly: 'ui3.security.timer.quarterly',
  semiannually: 'ui3.security.timer.semiannually',
  yearly: 'ui3.security.timer.yearly',
  annually: 'ui3.security.timer.yearly',
};

const MONOTONIC: Record<string, MessageKey> = {
  OnBootSec: 'ui3.security.timer.onBoot',
  OnStartupSec: 'ui3.security.timer.onStartup',
  OnActiveSec: 'ui3.security.timer.onActive',
  OnUnitActiveSec: 'ui3.security.timer.onUnitActive',
  OnUnitInactiveSec: 'ui3.security.timer.onUnitInactive',
};

/**
 * One systemd timer rule in words (`daily`, `OnBootSec=15min`); '' when it is a
 * full calendar expression — then the raw text is shown as is (systemd computes
 * the runs, this never guesses them).
 */
export function describeTimerRule(rule: string): string {
  const text = rule.trim();
  const word = CALENDAR_WORDS[text.toLowerCase()];
  if (word) return t(word);
  const m = /^(On\w+Sec)=(.+)$/.exec(text);
  const key = m ? MONOTONIC[m[1]!] : undefined;
  return key ? t(key, { d: m![2]!.trim() }) : '';
}
