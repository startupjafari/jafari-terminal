import { getLocale } from '../../shared/i18n';

/**
 * A team timestamp — Unix **seconds**, unlike the milliseconds of the rest of
 * the IPC (docs/teams/CLIENT_IPC.md) — as a short local date and time.
 */
export function formatTeamTime(secs: number): string {
  return new Date(secs * 1000).toLocaleString(getLocale() === 'ru' ? 'ru-RU' : 'en-GB', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}
