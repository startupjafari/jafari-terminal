import type { TeamServer } from '@jafari-terminal/shared-types/team';

import { t, type MessageKey } from '../i18n';
import { enforcementState, type EnforcementKind } from '../lib/enforcement';
import { formatAgo, formatTime } from '../lib/format';
import { agentHealth, isConfigBehind } from '../lib/health';
import { cn, titleIfTruncated } from '../lib/utils';
import { AgentHealthBadge } from './badges';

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

export interface AgentProblem {
  id: 'error' | 'sshd' | 'lag' | 'config' | 'enforcement';
  tone: 'destructive' | 'warning';
  text: string;
  /** The agent's own words (an error message): shown in the mono font. */
  raw?: boolean;
}

/**
 * Everything that is wrong with a server's agent, the most specific first: its last
 * error, a failed `sshd -t`, the server's lag verdict, an older configuration, and
 * the agent's explanation of certificates-only when it adds something.
 */
export function agentProblems(server: TeamServer): AgentProblem[] {
  const a = server.agent;
  const problems: AgentProblem[] = [];
  if (a.lastError) {
    problems.push({
      id: 'error',
      tone: 'destructive',
      text: t('servers.lastError', { error: a.lastError }),
      raw: true,
    });
  }
  if (a.sshdOk === false) {
    problems.push({ id: 'sshd', tone: 'destructive', text: t('servers.sshdFailed') });
  }
  const lag = lagReasonText(server);
  if (lag) problems.push({ id: 'lag', tone: 'destructive', text: lag });
  if (isConfigBehind(server)) {
    problems.push({
      id: 'config',
      tone: 'warning',
      text: t('servers.configBehind', {
        applied: a.appliedConfigVersion ?? '—',
        expected: a.expectedConfigVersion ?? '—',
      }),
    });
  }
  const detail = enforcementState(server).detail;
  if (detail && !a.lastError?.includes(detail)) {
    problems.push({ id: 'enforcement', tone: 'warning', text: detail });
  }
  return problems;
}

/** «seen 5 min ago · KRL 14/14 · agent 1.0.0 · no host certificate». */
export function agentLine(server: TeamServer, now: number): string {
  const a = server.agent;
  return [
    t('servers.agentLine', {
      seen: formatAgo(a.lastSeenAt, now),
      krl: a.expectedKrlVersion
        ? `${a.krlVersion ?? '—'}/${a.expectedKrlVersion}`
        : (a.krlVersion ?? '—'),
    }),
    a.agentVersion ? t('servers.agentVersion', { v: a.agentVersion }) : '',
    a.hostCertificate ? '' : t('servers.noHostCert'),
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Colour of the certificates-only line: the same verdicts as `EnforcementBadge`. */
export const ENFORCEMENT_TEXT: Record<EnforcementKind, string> = {
  off: 'text-muted-foreground',
  on: 'text-success',
  exceptions: 'text-warning',
  pending: 'text-warning',
  notInEffect: 'text-destructive',
  unreported: 'text-warning',
  turningOff: 'text-warning',
};

const PROBLEM_TEXT = { destructive: 'text-destructive', warning: 'text-warning' } as const;

/**
 * The agent column of the server catalog: at most three one-line rows in a box of a
 * fixed minimum height (three lines), so every row of the table is equally tall
 * whatever its agent reports. The server's own verdict with the last contact and
 * versions; certificates-only (wanted against in effect); the first problem and how
 * many more there are. Long lines are cut (the full text is in the tooltip and in the
 * server's details).
 */
export function AgentCell({ server, now }: { server: TeamServer; now: number }) {
  const a = server.agent;
  const enforcement = enforcementState(server);
  const problems = agentProblems(server);
  const first = problems[0];
  return (
    <div className="flex min-h-15 min-w-0 flex-col justify-center gap-0.5">
      <div className="flex min-w-0 items-center gap-2">
        <AgentHealthBadge health={agentHealth(server)} />
        {a.enrolled && (
          <span
            className="min-w-0 truncate text-xs text-muted-foreground"
            title={`${formatTime(a.lastSeenAt)} · ${agentLine(server, now)}`}
          >
            {agentLine(server, now)}
          </span>
        )}
      </div>
      {(enforcement.wanted || enforcement.kind === 'turningOff') && (
        <span
          className={cn('truncate text-xs leading-4', ENFORCEMENT_TEXT[enforcement.kind])}
          onMouseEnter={titleIfTruncated}
        >
          {t(`enforcement.${enforcement.kind}` as MessageKey)}
        </span>
      )}
      {first && (
        <span className="flex min-w-0 items-baseline gap-1.5 text-xs leading-4">
          <span
            className={cn('min-w-0 truncate', PROBLEM_TEXT[first.tone], first.raw && 'font-mono')}
            title={first.text}
          >
            {first.text}
          </span>
          {problems.length > 1 && (
            <span className="shrink-0 text-muted-foreground tabular-nums">
              {t('servers.moreProblems', { n: problems.length - 1 })}
            </span>
          )}
        </span>
      )}
    </div>
  );
}

/** Every problem of the agent, in full (the server's details). */
export function AgentProblemList({ server }: { server: TeamServer }) {
  const problems = agentProblems(server);
  if (problems.length === 0) return null;
  return (
    <ul aria-label={t('servers.details.problems')} className="flex flex-col gap-2">
      {problems.map((p) => (
        <li
          key={p.id}
          className={cn(
            'rounded-xl border px-3 py-2 text-xs leading-4 break-words',
            p.tone === 'destructive'
              ? 'border-destructive/30 bg-destructive/10 text-destructive'
              : 'border-warning/30 bg-warning/10 text-warning',
            p.raw && 'font-mono',
          )}
        >
          {p.text}
        </li>
      ))}
    </ul>
  );
}
