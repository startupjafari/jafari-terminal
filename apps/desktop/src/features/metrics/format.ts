/**
 * How metric values read: levels by threshold and short Russian units.
 * One place for the status bar chips, their tooltips, the metric popover,
 * the Домой cards and the servers inspector — the same number is rounded,
 * coloured and labelled the same way everywhere.
 */

/** < 70 % — ok, 70–90 % — warn, > 90 % — critical. */
export type Level = 'ok' | 'warn' | 'crit' | 'none';

/** Where the levels change, percent: also the dashed lines of the charts. */
export const WARN_PCT = 70;
export const CRIT_PCT = 90;

const finite = (n: number | null | undefined): n is number =>
  n !== null && n !== undefined && Number.isFinite(n);

/**
 * The level of a percentage, judged on the value as shown (`pct` rounds):
 * a chip reading «70%» is never green, one reading «90%» never red. The
 * status bar passes the user's thresholds (`thresholds.ts`); elsewhere 70 / 90.
 */
export function level(
  value: number | null | undefined,
  { warn, crit }: { warn: number; crit: number } = { warn: WARN_PCT, crit: CRIT_PCT },
): Level {
  if (!finite(value)) return 'none';
  const shown = Math.round(value);
  if (shown > crit) return 'crit';
  if (shown >= warn) return 'warn';
  return 'ok';
}

/** Load 1m as a share of the CPUs (1.0 per CPU = 100 %); unknown CPU count — 1. */
export function loadPct(load1: number | null, cpus: number | null): number | null {
  if (!finite(load1)) return null;
  return (load1 / Math.max(1, cpus ?? 1)) * 100;
}

export const DASH = '—';

/** «23%»: whole percent, no space (compact chips; the same in every place). */
export function pct(n: number | null | undefined): string {
  return finite(n) ? `${Math.round(n)}%` : DASH;
}

const UNITS = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];

/** Binary units, one decimal below 10: «512 Б», «1.5 КБ», «12 ГБ». */
export function bytes(n: number | null | undefined): string {
  if (!finite(n) || n < 0) return DASH;
  let v = n;
  let u = 0;
  while (v >= 1024 && u < UNITS.length - 1) {
    v /= 1024;
    u += 1;
  }
  // 9.96 would read «10.0»: past the one-decimal range, whole numbers.
  const text = u === 0 || v >= 9.95 ? String(Math.round(v)) : v.toFixed(1);
  return `${text} ${UNITS[u]}`;
}

/** Bytes per second, compact: «1.2 МБ/с». */
export function rate(n: number | null | undefined): string {
  return finite(n) && n >= 0 ? `${bytes(n)}/с` : DASH;
}

/** Seconds as «12 д 3 ч», «3 ч 5 мин», «5 мин». */
export function duration(secs: number | null | undefined): string {
  if (!finite(secs)) return DASH;
  const s = Math.max(0, Math.floor(secs));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d} д ${h} ч`;
  if (h > 0) return `${h} ч ${m} мин`;
  return `${m} мин`;
}

/** Session clock: «00:42», «1:05:09». */
export function clock(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Load average, two decimals as `uptime` prints it. */
export function load(n: number | null | undefined): string {
  return finite(n) ? n.toFixed(2) : DASH;
}

/** «1 сессия», «3 сессии», «5 сессий». */
export function plural(n: number, one: string, few: string, many: string): string {
  const abs = Math.abs(Math.trunc(n));
  const m10 = abs % 10;
  const m100 = abs % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

/** «только что», «12 с назад», «5 мин назад», «3 ч назад», «2 д назад»; unknown — «—». */
export function ago(at: number | null | undefined, now = Date.now()): string {
  if (!finite(at) || !Number.isFinite(now)) return DASH;
  const s = Math.max(0, (now - at) / 1000);
  if (s < 5) return 'только что';
  if (s < 60) return `${Math.floor(s)} с назад`;
  if (s < 3600) return `${Math.floor(s / 60)} мин назад`;
  if (s < 86400) return `${Math.floor(s / 3600)} ч назад`;
  return `${Math.floor(s / 86400)} д назад`;
}

/**
 * A sample older than this is no longer «now»: the probe stopped (another
 * view, a hidden window, a host that stopped answering) — values are shown
 * dimmed with their age, never as live.
 */
export const STALE_MS = 12_000; // 3 × POLL_MS (store.ts): two probes missed.

export function isStale(at: number | null | undefined, now = Date.now()): boolean {
  return !finite(at) || now - at > STALE_MS;
}

/** How old the numbers on screen are: «Обновлено 12 с назад» or, stale, «Данные 3 ч назад». */
export interface Freshness {
  text: string;
  stale: boolean;
}

/** Null when the sample time is unknown (nothing was ever measured). */
export function freshness(at: number | null | undefined, now = Date.now()): Freshness | null {
  if (!finite(at)) return null;
  const stale = isStale(at, now);
  return { text: `${stale ? 'Данные' : 'Обновлено'} ${ago(at, now)}`, stale };
}

/** Uptime past which a host «needs attention» (kernel updates wait for a reboot). */
export const LONG_UPTIME_SECS = 90 * 86400;
/** Root file system use past which a host «needs attention»: the critical level. */
export const DISK_ALERT_PCT = CRIT_PCT;

/** Pending package updates, as update-notifier counts them. */
export interface Updates {
  total: number;
  security: number;
}

/**
 * update-notifier's counts made safe to show: null when unknown (no file —
 * not Debian/Ubuntu — or nothing pending), the security count never above the
 * total (ESM lines count updates that are not in the total).
 */
export function pendingUpdates(u: Updates | null | undefined): Updates | null {
  if (!u || !finite(u.total) || u.total <= 0) return null;
  const total = Math.round(u.total);
  const security = finite(u.security) ? Math.min(total, Math.max(0, Math.round(u.security))) : 0;
  return { total, security };
}

/** «12 обновлений, из них 3 — безопасности», «1 обновление». */
export function updatesText(u: Updates): string {
  const head = `${u.total} ${plural(u.total, 'обновление', 'обновления', 'обновлений')}`;
  return u.security > 0 ? `${head}, из них ${u.security} — безопасности` : head;
}
