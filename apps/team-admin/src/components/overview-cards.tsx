import {
  Ban,
  CircleCheck,
  FileKey,
  GitPullRequestArrow,
  KeyRound,
  Laptop,
  Router,
  Server,
  Settings,
  Siren,
  SquareTerminal,
  User,
  type LucideIcon,
} from 'lucide-react';
import type { AuditRecord, PresenceEntry, TeamServer } from '@jafari-terminal/shared-types/team';

import { Link } from '../app/router';
import { hasMessage, t, type MessageKey } from '../i18n';
import { detailsPreview, isBreakGlass, isBypassLogin } from '../lib/audit';
import { formatAgo, formatTime, isoTime } from '../lib/format';
import { agentHealth, type AgentHealth } from '../lib/health';
import { auditRecordPath } from '../lib/notifications';
import { cn, titleIfTruncated } from '../lib/utils';
import { lagReasonText } from './agent-state';
import { AgentHealthBadge, AuditSourceBadge, EnvBadge } from './badges';

/** A small rounded card of the Overview: a link when it leads somewhere. */
const CARD =
  'flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-background/40 p-3 outline-none transition-colors';
const CARD_LINK = 'hover:border-primary/40 hover:bg-muted/40 focus-visible:border-primary';

/* ---------------------------------------------------------------- servers */

/** The order of the bar and of its legend: healthy first, then by how bad. */
const HEALTH_ORDER: readonly AgentHealth[] = [
  'ok',
  'error',
  'stale',
  'krlBehind',
  'neverSeen',
  'notEnrolled',
];
const HEALTH_BAR: Record<AgentHealth, string> = {
  ok: 'bg-success',
  error: 'bg-destructive',
  stale: 'bg-destructive/60',
  krlBehind: 'bg-warning',
  neverSeen: 'bg-warning/50',
  notEnrolled: 'bg-muted-foreground/30',
};
/** Problem servers first by how serious the problem is. */
const PROBLEM_RANK: Partial<Record<AgentHealth, number>> = {
  stale: 0,
  error: 1,
  krlBehind: 2,
  neverSeen: 3,
};
const MAX_SERVER_CARDS = 4;

/**
 * «Server health»: the whole fleet as one bar (agents healthy, failing, behind,
 * never seen, not enrolled) with the figures under it, then a card for each
 * server that needs a look, worst first. Each card opens that server.
 */
export function ServerHealth({
  servers,
  krl,
  now,
}: {
  servers: readonly TeamServer[];
  krl: number;
  now: number;
}) {
  const health = servers.map((server) => ({ server, health: agentHealth(server) }));
  const counts = new Map<AgentHealth, number>();
  for (const { health: h } of health) counts.set(h, (counts.get(h) ?? 0) + 1);
  const ok = counts.get('ok') ?? 0;
  const problems = health
    .filter(({ health: h }) => PROBLEM_RANK[h] !== undefined)
    .sort((a, b) => PROBLEM_RANK[a.health]! - PROBLEM_RANK[b.health]!);

  if (servers.length === 0) {
    return <p className="p-4 text-sm text-muted-foreground">{t('overview.servers.none')}</p>;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 p-4">
      <div className="flex flex-col gap-2">
        <p className="flex items-baseline gap-2 text-sm leading-5">
          <span className="text-xl leading-7 font-semibold tabular-nums">
            {ok}
            <span className="text-base font-medium text-muted-foreground">/{servers.length}</span>
          </span>
          <span className="text-muted-foreground">{t('overview.servers.healthy')}</span>
        </p>
        <div
          role="img"
          aria-label={HEALTH_ORDER.filter((h) => counts.get(h))
            .map((h) => `${t(`agent.health.${h}` as MessageKey)}: ${counts.get(h)}`)
            .join(', ')}
          className="flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-muted"
        >
          {HEALTH_ORDER.map((h) =>
            counts.get(h) ? (
              <span
                key={h}
                className={cn('h-full', HEALTH_BAR[h])}
                style={{ flexGrow: counts.get(h) }}
              />
            ) : null,
          )}
        </div>
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs leading-4 text-muted-foreground">
          {HEALTH_ORDER.filter((h) => counts.get(h)).map((h) => (
            <li key={h} className="inline-flex items-center gap-1.5">
              <span aria-hidden className={cn('size-2 rounded-full', HEALTH_BAR[h])} />
              {t(`agent.health.${h}` as MessageKey)}
              <span className="font-medium text-foreground tabular-nums">{counts.get(h)}</span>
            </li>
          ))}
        </ul>
      </div>

      {problems.length === 0 ? (
        <div className="flex items-center gap-3 rounded-lg border border-success/30 bg-success/5 p-3 text-sm">
          <CircleCheck aria-hidden className="size-5 shrink-0 text-success" />
          <span>{t('overview.servers.allOk')}</span>
        </div>
      ) : (
        <ul className="grid gap-2 @lg/panel:grid-cols-2">
          {problems.slice(0, MAX_SERVER_CARDS).map(({ server, health: h }) => (
            <li key={server.id} className="min-w-0">
              <Link to={`/servers?id=${server.id}`} className={cn(CARD, CARD_LINK, 'h-full')}>
                <span className="flex min-w-0 items-center gap-2">
                  <EnvBadge env={server.environment} />
                  <span
                    className="min-w-0 flex-1 truncate text-sm font-medium"
                    onMouseEnter={titleIfTruncated}
                  >
                    {server.name}
                  </span>
                </span>
                <span>
                  <AgentHealthBadge health={h} />
                </span>
                {(lagReasonText(server) ?? server.agent.lastError) && (
                  <span className="line-clamp-2 text-xs leading-4 text-muted-foreground">
                    {lagReasonText(server) ?? server.agent.lastError}
                  </span>
                )}
                <span className="mt-auto flex flex-wrap gap-x-3 text-xs leading-4 text-subtle-foreground tabular-nums">
                  <span>
                    {t('overview.servers.krl', {
                      agent: server.agent.krlVersion ?? '—',
                      space: server.agent.expectedKrlVersion ?? krl,
                    })}
                  </span>
                  {server.agent.lastSeenAt !== null && (
                    <time title={formatTime(server.agent.lastSeenAt)}>
                      {t('overview.servers.seen', {
                        ago: formatAgo(server.agent.lastSeenAt, now),
                      })}
                    </time>
                  )}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      {problems.length > MAX_SERVER_CARDS && (
        <Link to="/servers" className="text-sm font-medium text-primary hover:underline">
          {t('overview.servers.more', { n: problems.length - MAX_SERVER_CARDS })}
        </Link>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- presence */

const MAX_MEMBER_CARDS = 6;
const MAX_SESSION_LINES = 3;

function initials(login: string): string {
  return login.slice(0, 2).toUpperCase();
}

/**
 * «Connected now» as a card per member: who, since when, and the servers of their
 * open sessions (environment, server, OS user). The most recently connected first.
 */
export function ConnectedMembers({
  entries,
  now,
}: {
  entries: readonly PresenceEntry[];
  now: number;
}) {
  const byMember = new Map<string, { login: string; since: number; sessions: PresenceEntry[] }>();
  for (const e of entries) {
    const m = byMember.get(e.memberId) ?? { login: e.memberLogin, since: e.since, sessions: [] };
    m.since = Math.min(m.since, e.since);
    m.sessions.push(e);
    byMember.set(e.memberId, m);
  }
  const members = [...byMember.entries()].sort(([, a], [, b]) => b.since - a.since);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 p-4">
      <ul className="grid gap-2 @lg/panel:grid-cols-2">
        {members.slice(0, MAX_MEMBER_CARDS).map(([id, m]) => (
          <li key={id} className={CARD} aria-label={m.login}>
            <span className="flex min-w-0 items-center gap-2.5">
              <span
                aria-hidden
                className="relative flex size-8 shrink-0 items-center justify-center rounded-full bg-success/10 text-xs font-semibold text-success"
              >
                {initials(m.login)}
                <span className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-card bg-success" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm leading-5 font-medium">{m.login}</span>
                <time
                  className="text-xs leading-4 text-muted-foreground"
                  title={formatTime(m.since)}
                >
                  {t('overview.presence.since', { ago: formatAgo(m.since, now) })}
                </time>
              </span>
            </span>
            <ul className="flex flex-col gap-1">
              {m.sessions.slice(0, MAX_SESSION_LINES).map((s) => (
                <li
                  key={`${s.serverId}:${s.osUser}:${s.deviceName}`}
                  className="flex min-w-0 items-center gap-2 text-xs leading-4"
                  title={`${s.deviceName} → ${s.osUser}@${s.serverName}`}
                >
                  <EnvBadge env={s.environment} />
                  <span className="min-w-0 truncate">{s.serverName}</span>
                  <span className="shrink-0 font-mono text-muted-foreground">{s.osUser}</span>
                </li>
              ))}
              {m.sessions.length > MAX_SESSION_LINES && (
                <li className="text-xs leading-4 text-muted-foreground">
                  {t('overview.presence.moreSessions', {
                    n: m.sessions.length - MAX_SESSION_LINES,
                  })}
                </li>
              )}
            </ul>
          </li>
        ))}
      </ul>
      {members.length > MAX_MEMBER_CARDS && (
        <p className="text-sm text-muted-foreground">
          {t('overview.presence.more', { n: members.length - MAX_MEMBER_CARDS })}
        </p>
      )}
    </div>
  );
}

/* ---------------------------------------------------------------- activity */

type EventTone = 'danger' | 'warning' | 'info';

const EVENT_TONE_TEXT: Record<EventTone, string> = {
  danger: 'text-destructive',
  warning: 'text-warning',
  info: 'text-info',
};
const EVENT_TONE_EDGE: Record<EventTone, string> = {
  danger: 'border-l-destructive',
  warning: 'border-l-warning',
  info: 'border-l-info/60',
};

/** How loud an event is: emergencies and bypasses, refusals and failures, the rest. */
export function eventTone(record: Pick<AuditRecord, 'kind'>): EventTone {
  const k = record.kind;
  if (
    isBreakGlass(record) ||
    isBypassLogin(record) ||
    k === 'sshd.revoked_active' ||
    k === 'agent.error'
  ) {
    return 'danger';
  }
  if (
    /\.(denied|failed|revoke|revoked|refused|rejected|lockout|terminated)$/.test(k) ||
    k.includes('refused') ||
    k === 'agent.lagging' ||
    k === 'agent.enforcement'
  ) {
    return 'warning';
  }
  return 'info';
}

function eventIcon(kind: string): LucideIcon {
  if (kind.startsWith('breakglass')) return Siren;
  if (kind.startsWith('sshd')) return kind.includes('reject') ? Ban : SquareTerminal;
  if (kind.startsWith('gateway')) return Router;
  if (kind.startsWith('agent')) return Server;
  if (kind.startsWith('access')) return KeyRound;
  if (kind.startsWith('device')) return Laptop;
  if (kind.startsWith('change')) return GitPullRequestArrow;
  if (kind.startsWith('ca.') || kind.startsWith('certificate')) return FileKey;
  if (kind.startsWith('settings') || kind.startsWith('policy')) return Settings;
  return User;
}

function eventTitle(record: Pick<AuditRecord, 'kind'>): string | undefined {
  if (isBypassLogin(record)) return t('audit.kind.bypass');
  const key = `audit.kindLabel.${record.kind}`;
  return hasMessage(key) ? t(key) : undefined;
}

/**
 * «What is happening»: the latest security events as cards (what, who and where,
 * the details in brief, when), a coloured edge for how serious each one is. A card
 * opens its record in the audit log.
 */
export function ActivityFeed({ records, now }: { records: readonly AuditRecord[]; now: number }) {
  return (
    <ul className="grid gap-2 p-4 @2xl/panel:grid-cols-2 @5xl/panel:grid-cols-3 @7xl/panel:grid-cols-4">
      {records.map((r) => {
        const tone = eventTone(r);
        const Icon = eventIcon(r.kind);
        const title = eventTitle(r);
        const details = detailsPreview(r.details);
        return (
          <li key={r.seq} className="min-w-0">
            <Link
              to={auditRecordPath(r.seq)}
              className={cn(CARD, CARD_LINK, 'h-full border-l-4', EVENT_TONE_EDGE[tone])}
            >
              <span className="flex min-w-0 items-start gap-2.5">
                <span
                  aria-hidden
                  className={cn(
                    'flex size-8 shrink-0 items-center justify-center rounded-lg bg-current/10',
                    EVENT_TONE_TEXT[tone],
                  )}
                >
                  <Icon className="size-4" />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="line-clamp-2 text-sm leading-5 font-medium break-words">
                    {title ?? <span className="font-mono text-xs">{r.kind}</span>}
                  </span>
                  <time
                    dateTime={isoTime(r.at)}
                    title={formatTime(r.at)}
                    className="text-xs leading-4 text-muted-foreground"
                  >
                    {formatAgo(r.at, now)}
                  </time>
                </span>
              </span>
              {(r.memberLogin || r.serverName) && (
                <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-4">
                  {r.memberLogin && <span className="font-medium">{r.memberLogin}</span>}
                  {r.memberLogin && r.serverName && (
                    <span aria-hidden className="text-muted-foreground">
                      →
                    </span>
                  )}
                  {r.serverName && (
                    <span className="inline-flex min-w-0 items-center gap-1.5">
                      {r.environment && <EnvBadge env={r.environment} />}
                      <span className="truncate">{r.serverName}</span>
                    </span>
                  )}
                </span>
              )}
              {details && (
                <span
                  className="line-clamp-2 text-xs leading-4 break-words text-muted-foreground"
                  title={details}
                >
                  {details}
                </span>
              )}
              <span className="mt-auto flex items-center justify-between gap-2 pt-1">
                <AuditSourceBadge source={r.source} />
                {title && (
                  <span className="truncate font-mono text-[0.6875rem] leading-4 text-subtle-foreground">
                    {r.kind}
                  </span>
                )}
              </span>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
