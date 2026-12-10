import { getLocale, t } from '../i18n';

/**
 * The date pattern of the current language. Kazakh uses the Russian one on purpose:
 * Kazakhstan writes dates as «10.12.2026, 15:10», while ICU's kk-KZ gives
 * «2026-12-10 15:10», which is wider and breaks the time columns at 1024 px. The
 * pattern is digits only, so no Russian words leak into the Kazakh interface.
 */
function tag(): string {
  return getLocale() === 'en' ? 'en-GB' : 'ru-RU';
}

/** Unix seconds → «8 декабря» / «8 желтоқсан» / «8 December»: a day heading in a list. */
export function formatDay(unix: number): string {
  const locale = { ru: 'ru-RU', kk: 'kk-KZ', en: 'en-GB' }[getLocale()];
  return new Date(unix * 1000).toLocaleDateString(locale, { day: 'numeric', month: 'long' });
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
