import type { ErrorPayload, TeamHostReason } from '@jafari-terminal/shared-types';

import { t, type MessageKey } from '../../shared/i18n';

/** UI-only code: a personal server was asked for while the space forbids them. */
export const PERSONAL_FORBIDDEN = 'team.personal_servers_forbidden';

const HOST_REASONS: readonly TeamHostReason[] = [
  'noCertificate',
  'notHostCertificate',
  'unknownAuthority',
  'expired',
  'wrongHost',
  'badSignature',
];

/** Why a team server's host identity was refused, in words. */
export function teamHostReason(details: ErrorPayload['details'] | null | undefined): string {
  const reason = (details as { reason?: unknown } | null | undefined)?.reason;
  const known = HOST_REASONS.find((r) => r === reason);
  return t(`team.host.reason.${known ?? 'unknown'}` as MessageKey);
}

/**
 * Human text for a team-mode error code (`team.*` and the SSH codes only team
 * sessions get); null for any other code. `ssh.auth_failed` is a team error
 * only on a team session: pass `teamSession`.
 */
export function describeTeamError(
  error: Pick<ErrorPayload, 'code' | 'details'>,
  teamSession = false,
): string | null {
  const { code } = error;
  if (code === 'ssh.team_host_untrusted')
    return `${t('team.host.untrusted')} ${t('team.host.reason', { reason: teamHostReason(error.details) })}.`;
  if (code === 'ssh.team_credential_invalid') return t('team.error.credential_invalid');
  if (code === 'ssh.gateway_ticket_refused') return t('team.error.gateway_ticket_refused');
  if (code === 'ssh.auth_failed') return teamSession ? t('team.error.auth_failed') : null;
  if (code === PERSONAL_FORBIDDEN) return t('team.personal.forbiddenShort');
  if (!code.startsWith('team.')) return null;
  const key = `team.error.${code.slice('team.'.length)}`;
  return isMessageKey(key) ? t(key) : null;
}

function isMessageKey(key: string): key is MessageKey {
  // `t` falls back to the Russian catalog, so an unknown key yields undefined.
  return typeof (t as (k: string) => string | undefined)(key) === 'string';
}
