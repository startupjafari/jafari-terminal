import { getLocale, t } from '../i18n';

function tag(): string {
  const locale = getLocale();
  if (locale === 'ru') return 'ru-RU';
  if (locale === 'kk') return 'kk-KZ';
  return 'en-GB';
}

/** Unix seconds → «09.12.2026, 14:03:22» in the browser's time zone. */
export function formatTime(unix: number | null | undefined): string {
  if (unix === null || unix === undefined) return '—';
  return new Intl.DateTimeFormat(tag(), {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(new Date(unix * 1000));
}

/** Unix seconds → ISO 8601 UTC (for CSV and tooltips: unambiguous). */
export function isoTime(unix: number): string {
  return new Date(unix * 1000).toISOString();
}

/** «5 min ago» style distance; `now` in Unix seconds. */
export function formatAgo(unix: number | null | undefined, now: number): string {
  if (unix === null || unix === undefined) return t('time.never');
  const diff = Math.max(0, now - unix);
  if (diff < 60) return t('time.justNow');
  if (diff < 3600) return t('time.minutesAgo', { n: Math.floor(diff / 60) });
  if (diff < 86400) return t('time.hoursAgo', { n: Math.floor(diff / 3600) });
  return t('time.daysAgo', { n: Math.floor(diff / 86400) });
}

/** Seconds → «8 h», «30 min», «1 h 30 min», «7 d». */
export function formatDuration(secs: number): string {
  if (secs < 60) return t('duration.seconds', { n: secs });
  const days = Math.floor(secs / 86400);
  const hours = Math.floor((secs % 86400) / 3600);
  const minutes = Math.floor((secs % 3600) / 60);
  const parts: string[] = [];
  if (days) parts.push(t('duration.days', { n: days }));
  if (hours) parts.push(t('duration.hours', { n: hours }));
  if (minutes) parts.push(t('duration.minutes', { n: minutes }));
  return parts.join(' ');
}

export function nowUnix(): number {
  return Math.floor(Date.now() / 1000);
}
