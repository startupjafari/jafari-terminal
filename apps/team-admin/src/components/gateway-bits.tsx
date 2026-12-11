import { useEffect, useState } from 'react';
import { Circle, ExternalLink } from 'lucide-react';
import type {
  AuditRecord,
  Gateway,
  GatewaySession,
  GatewaySessionStatus,
  ServerAccess,
} from '@jafari-terminal/shared-types/team';

import { useApi } from '../app/api-context';
import { Link, navigate } from '../app/router';
import { hasMessage, t, type MessageKey } from '../i18n';
import { formatDuration, nowUnix } from '../lib/format';
import {
  gatewayAuditLinks,
  gatewayHealth,
  sessionDuration,
  staleGateways,
  type GatewayHealth,
} from '../lib/gateway';
import { useQuery } from '../lib/use-query';
import { cn } from '../lib/utils';
import { Badge, type BadgeProps } from '../ui/badge';
import { MetricCard } from '../ui/metric-card';

/** A clock in Unix seconds that ticks every `intervalMs` (live durations). */
export function useTicker(intervalMs = 1000): number {
  const [now, setNow] = useState(nowUnix);
  useEffect(() => {
    const timer = setInterval(() => setNow(nowUnix()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

const STATUS_VARIANT: Record<GatewaySessionStatus, BadgeProps['variant']> = {
  live: 'success',
  ended: 'secondary',
  terminated: 'warning',
};

export function SessionStatusBadge({ session }: { session: GatewaySession }) {
  if (session.status === 'live') {
    return (
      <Badge variant="success">
        <Circle aria-hidden className="size-2 animate-pulse fill-current" />
        {session.terminateRequested ? t('sessions.status.ending') : t('sessions.status.live')}
      </Badge>
    );
  }
  return (
    <Badge variant={STATUS_VARIANT[session.status]}>
      {t(`sessions.status.${session.status}` as MessageKey)}
    </Badge>
  );
}

/** Words for an end reason; unknown ones are shown as sent. */
export function endReasonText(reason: string): string {
  if (!reason) return '—';
  const key = `gateway.endReason.${reason}`;
  return hasMessage(key) ? t(key) : reason;
}

/** Duration of a session; a live one ticks every second. */
export function SessionDuration({ session }: { session: GatewaySession }) {
  return session.status === 'live' ? (
    <LiveDuration startedAt={session.startedAt} />
  ) : (
    <span className="tabular-nums">{formatDuration(sessionDuration(session, nowUnix()))}</span>
  );
}

function LiveDuration({ startedAt }: { startedAt: number }) {
  const now = useTicker(1000);
  const secs = Math.max(0, now - startedAt);
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  const text = `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return (
    <time
      className="font-mono text-mono text-success tabular-nums"
      // Not announced every second; the label says what it is.
      aria-label={t('sessions.liveFor', { duration: formatDuration(secs) })}
    >
      {text}
    </time>
  );
}

const ACCESS_VARIANT: Record<ServerAccess, BadgeProps['variant']> = {
  direct: 'secondary',
  gateway: 'info',
  both: 'warning',
};

export function AccessModeBadge({ access }: { access: ServerAccess }) {
  return (
    <Badge variant={ACCESS_VARIANT[access]}>{t(`serverGw.access.${access}` as MessageKey)}</Badge>
  );
}

const HEALTH_VARIANT: Record<GatewayHealth, BadgeProps['variant']> = {
  online: 'success',
  stale: 'destructive',
  notEnrolled: 'warning',
  noHostCertificate: 'warning',
};

export function GatewayHealthBadge({ gateway, now }: { gateway: Gateway; now: number }) {
  const health = gatewayHealth(gateway, now);
  return (
    <Badge
      variant={HEALTH_VARIANT[health]}
      title={t(`gateways.health.${health}.hint` as MessageKey)}
    >
      {t(`gateways.health.${health}` as MessageKey)}
    </Badge>
  );
}

/**
 * Overview tiles: live sessions through gateways and gateways not heard from
 * recently. A query of their own, so the Overview stays whole if the server
 * has no gateway routes.
 */
export function GatewayTiles({ pollMs, now }: { pollMs: number; now: number }) {
  const api = useApi();
  const gateways = useQuery(() => api.listGateways(), 'overview-gateways', pollMs);
  const list = gateways.data;
  const live = list?.reduce((sum, g) => sum + g.liveSessions, 0);
  const stale = list ? staleGateways(list, now) : [];
  return (
    <>
      <MetricCard
        label={t('overview.kpi.gatewaySessions')}
        value={live ?? null}
        secondary={
          list
            ? t('overview.kpi.gateways', { n: list.length })
            : gateways.error
              ? t('overview.kpi.gatewaysUnavailable')
              : undefined
        }
        onClick={() => navigate('/sessions?status=live')}
      />
      <MetricCard
        label={t('overview.kpi.staleGateways')}
        value={list ? stale.length : null}
        tone={stale.length ? 'danger' : list ? 'success' : 'default'}
        secondary={
          stale.length
            ? stale.map((g) => g.name).join(', ')
            : list
              ? t('overview.kpi.staleGatewaysNone')
              : undefined
        }
        onClick={() => navigate('/gateways')}
      />
    </>
  );
}

/** Links from a phase 3 audit record to its session, recording or gateway. */
export function AuditGatewayLinks({
  record,
  className,
}: {
  record: Pick<AuditRecord, 'kind' | 'details'>;
  className?: string;
}) {
  const links = gatewayAuditLinks(record);
  if (!links.length) return null;
  return (
    <p className={cn('flex flex-wrap items-center gap-x-4 gap-y-1', className)}>
      {links.map((link) => (
        <Link
          key={`${link.kind}-${link.id}`}
          to={link.path}
          className="inline-flex items-center gap-1.5 text-sm font-medium text-primary underline-offset-4 hover:underline"
        >
          <ExternalLink aria-hidden className="size-4" />
          {t(`audit.link.${link.kind}` as MessageKey)}
        </Link>
      ))}
    </p>
  );
}

/** A labelled row of a details list (`<dl>` with two columns). */
export function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-sm break-words">{children}</dd>
    </>
  );
}
