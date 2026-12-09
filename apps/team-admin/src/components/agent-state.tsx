import type { TeamServer } from '@jafari-terminal/shared-types/team';

import { t } from '../i18n';
import { enforcementState } from '../lib/enforcement';
import { formatAgo, formatTime } from '../lib/format';
import { agentHealth, isConfigBehind } from '../lib/health';
import { AgentHealthBadge, EnforcementBadge } from './badges';

/** Why the server says an agent lags: its own words for `lagReason`. */
export function lagReasonText(server: TeamServer): string | undefined {
  const a = server.agent;
  if (!a.lagging) return undefined;
  if (a.lagReason === 'krl') {
    return t('agent.lag.krl', {
      applied: a.krlVersion ?? '—',
      expected: a.expectedKrlVersion ?? '—',
    });
  }
  return t('agent.lag.silent');
}

/**
 * The agent column of the server catalog: the server's own lag verdict, the
 * last error, versions, and certificates-only (wanted vs. in effect).
 */
export function AgentCell({ server, now }: { server: TeamServer; now: number }) {
  const a = server.agent;
  const health = agentHealth(server);
  const lag = lagReasonText(server);
  const enforcement = enforcementState(server);
  return (
    <div className="flex max-w-80 min-w-0 flex-col items-start gap-1">
      <div className="flex flex-wrap items-center gap-1">
        <AgentHealthBadge health={health} />
        {(enforcement.wanted || enforcement.kind === 'turningOff') && (
          <EnforcementBadge kind={enforcement.kind} />
        )}
      </div>
      {a.enrolled && (
        <span className="text-caption text-muted-foreground" title={formatTime(a.lastSeenAt)}>
          {t('servers.agentLine', {
            seen: formatAgo(a.lastSeenAt, now),
            krl: a.expectedKrlVersion
              ? `${a.krlVersion ?? '—'}/${a.expectedKrlVersion}`
              : (a.krlVersion ?? '—'),
          })}
          {a.agentVersion ? ` · ${t('servers.agentVersion', { v: a.agentVersion })}` : ''}
          {!a.hostCertificate && ` · ${t('servers.noHostCert')}`}
        </span>
      )}
      {lag && <span className="text-caption text-destructive">{lag}</span>}
      {isConfigBehind(server) && (
        <span className="text-caption text-warning">
          {t('servers.configBehind', {
            applied: a.appliedConfigVersion ?? '—',
            expected: a.expectedConfigVersion ?? '—',
          })}
        </span>
      )}
      {a.sshdOk === false && (
        <span className="text-caption text-destructive">{t('servers.sshdFailed')}</span>
      )}
      {a.lastError && (
        <span
          className="line-clamp-2 font-mono text-caption break-all text-destructive"
          title={a.lastError}
        >
          {t('servers.lastError', { error: a.lastError })}
        </span>
      )}
      {enforcement.detail && !a.lastError?.includes(enforcement.detail) && (
        <span
          className="line-clamp-2 text-caption break-words text-warning"
          title={enforcement.detail}
        >
          {enforcement.detail}
        </span>
      )}
    </div>
  );
}
