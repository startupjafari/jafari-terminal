import { useEffect, type ReactNode } from 'react';
import { Check, CircleSlash, RefreshCw, Square } from 'lucide-react';
import type { OperationInfo, ServerCapabilities } from '@jafari-terminal/shared-types';

import { Button, IconButton, Spinner } from '../../components/Button';
import { t, type MessageKey } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { EmptyState } from '../../shared/ui/empty-state';
import { Skeleton } from '../../shared/ui/skeleton';
import { useCapabilities } from './capabilities';
import { forSession, isActive, useOperations } from './operations';
import { OverviewLive } from './OverviewLive';
import type { SectionViewProps } from './sections';
// ── s7a: links ──
import { useIntent } from './links/links';
// ── end s7a ──

/**
 * Overview (ТЗ §4): the server's live load with an hour of history
 * (OverviewLive), what the server is and what it allows (Capability
 * Detection) and the operations run on it.
 */
export default function OverviewSection({ sessionId, tabId }: SectionViewProps) {
  // ── s7a: links ── (the overview has nothing to select: a link just shows it)
  useIntent(tabId, 'overview', () => {});
  // ── end s7a ──
  const entry = useCapabilities((s) => s.bySession[sessionId]);
  const refresh = useCapabilities((s) => s.refresh);
  const ensure = useCapabilities((s) => s.ensure);

  // Opened before the connect handler probed (a restored tab, say).
  useEffect(() => {
    if (!entry) void ensure(sessionId);
  }, [entry, ensure, sessionId]);

  const caps = entry && 'caps' in entry ? entry.caps : undefined;
  if (entry?.status === 'error') {
    return (
      <div className="flex h-full p-4">
        <EmptyState
          icon={<CircleSlash size={24} />}
          title={t('caps.failed')}
          description={entry.message}
          action={
            <Button icon={<RefreshCw size={16} />} onClick={() => void refresh(sessionId)}>
              {t('caps.retry')}
            </Button>
          }
        />
      </div>
    );
  }
  if (!caps) {
    return (
      <div className="flex flex-col gap-3 p-4" aria-busy="true" aria-label={t('caps.detecting')}>
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner />
          {t('caps.detecting')}
        </p>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <Skeleton className="h-36" />
          <Skeleton className="h-36" />
          <Skeleton className="h-36" />
        </div>
      </div>
    );
  }
  return (
    <Overview
      sessionId={sessionId}
      tabId={tabId}
      caps={caps}
      refreshing={entry?.status === 'loading'}
      onRefresh={() => void refresh(sessionId)}
    />
  );
}

function Overview({
  sessionId,
  tabId,
  caps,
  refreshing,
  onRefresh,
}: {
  sessionId: string;
  tabId: string;
  caps: ServerCapabilities;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const time = new Date(caps.detectedAt).toLocaleTimeString();
  return (
    <div className="flex h-full min-h-0 flex-col overflow-auto">
      <div className="flex items-center gap-2 border-b border-border px-4 py-2">
        <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">
          {caps.hostname || caps.distroName || t('section.overview')}
        </h2>
        <span className="text-xs text-muted-foreground tabular-nums">
          {t('caps.detectedAt', { time, ms: caps.durationMs })}
        </span>
        <Button size="sm" busy={refreshing} icon={<RefreshCw size={16} />} onClick={onRefresh}>
          {t('caps.refresh')}
        </Button>
      </div>
      {!caps.posix ? (
        <div className="p-4">
          <p className="rounded-md bg-warning/15 p-3 text-sm">{t('reason.notPosix')}</p>
        </div>
      ) : (
        <div className="flex flex-col gap-4 p-4">
          <OverviewLive sessionId={sessionId} caps={caps} tabId={tabId} />
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
            <Panel title={t('overview.system')}>
              <Row k="overview.hostname" v={caps.hostname} />
              <Row k="overview.os" v={caps.distroName || caps.os} />
              <Row k="overview.kernel" v={caps.kernel} mono />
              <Row k="overview.arch" v={caps.arch} />
              <Row k="overview.cpus" v={caps.cpus?.toString() ?? ''} />
            </Panel>
            <Panel title={t('overview.access')}>
              <Row
                k="overview.user"
                v={caps.uid !== null ? `${caps.user} (uid ${caps.uid})` : caps.user}
              />
              <Row k="overview.groups" v={caps.groups.join(', ')} />
              <Row k="overview.sudo" v={t(`sudo.${caps.sudo}` as MessageKey)} />
              <Row k="overview.shell" v={caps.shell} mono />
            </Panel>
            <Panel title={t('overview.services')}>
              <Row k="overview.init" v={t(`init.${caps.init}` as MessageKey)} />
              <Row k="overview.packages" v={caps.packageManager ?? t('overview.no')} />
              <Row k="overview.sftp" v={caps.sftp ? t('overview.yes') : t('overview.no')} />
            </Panel>
            <Panel title={t('overview.tools')} className="lg:col-span-2">
              <ToolRow label="overview.docker" ok={caps.docker.daemon} text={dockerText(caps)} />
              <ToolRow
                label="overview.kubectl"
                ok={caps.tools.includes('kubectl')}
                text={
                  caps.tools.includes('kubectl')
                    ? (caps.kubectlContext ?? t('overview.yes'))
                    : t('overview.no')
                }
              />
              <ToolRow
                label="overview.git"
                ok={caps.gitVersion !== null}
                text={caps.gitVersion ?? t('overview.no')}
              />
              <ToolRow
                label="overview.openssl"
                ok={caps.opensslVersion !== null}
                text={caps.opensslVersion ?? t('overview.no')}
              />
              <p className="pt-2 text-xs text-muted-foreground">{caps.tools.join(' · ')}</p>
            </Panel>
            <OperationsPanel sessionId={sessionId} />
          </div>
        </div>
      )}
    </div>
  );
}

function dockerText(caps: ServerCapabilities): string {
  const d = caps.docker;
  if (!d.installed) return t('docker.absent');
  if (d.daemon) return t('docker.daemon', { version: d.serverVersion ?? '' });
  return t(`docker.${d.problem ?? 'unknown'}` as MessageKey);
}

function Panel({
  title,
  className,
  children,
}: {
  title: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className={cn('rounded-lg border border-border bg-card p-3', className)}
    >
      <h3 className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        {title}
      </h3>
      <dl className="flex flex-col gap-1 text-sm">{children}</dl>
    </section>
  );
}

function Row({ k, v, mono }: { k: MessageKey; v: string; mono?: boolean }) {
  return (
    <div className="flex gap-2">
      <dt className="w-44 shrink-0 text-muted-foreground">{t(k)}</dt>
      <dd
        className={cn('min-w-0 flex-1 truncate', mono && 'font-mono text-xs leading-5')}
        title={v}
      >
        {v || <span className="text-muted-foreground">{t('overview.unknown')}</span>}
      </dd>
    </div>
  );
}

function ToolRow({ label, ok, text }: { label: MessageKey; ok: boolean; text: string }) {
  return (
    <div className="flex items-center gap-2">
      <dt className="flex w-44 shrink-0 items-center gap-2 text-muted-foreground">
        {ok ? (
          <Check size={16} className="text-success" aria-label={t('overview.yes')} />
        ) : (
          <CircleSlash size={16} aria-label={t('overview.no')} />
        )}
        {t(label)}
      </dt>
      <dd className="min-w-0 flex-1 truncate" title={text}>
        {text}
      </dd>
    </div>
  );
}

const STATE_KEY: Record<OperationInfo['state'], MessageKey> = {
  queued: 'ops.queued',
  running: 'ops.running',
  succeeded: 'ops.succeeded',
  failed: 'ops.failed',
  cancelled: 'ops.cancelled',
};

function OperationsPanel({ sessionId }: { sessionId: string }) {
  const byId = useOperations((s) => s.byId);
  const cancel = useOperations((s) => s.cancel);
  const ops = forSession(byId, sessionId).slice(0, 8);
  return (
    <Panel title={t('overview.operations')}>
      {ops.length === 0 ? (
        <p className="text-muted-foreground">{t('overview.noOperations')}</p>
      ) : (
        ops.map((op) => (
          <div key={op.id} className="flex items-center gap-2">
            <dt className="min-w-0 flex-1 truncate" title={op.command}>
              {op.label}
            </dt>
            <dd
              className={cn(
                'shrink-0 text-xs',
                op.state === 'failed' ? 'text-destructive' : 'text-muted-foreground',
              )}
              title={op.error ?? undefined}
            >
              {t(STATE_KEY[op.state])}
            </dd>
            {isActive(op) && (
              <IconButton
                label={t('ops.cancel')}
                icon={<Square size={16} />}
                onClick={() => void cancel(op.id)}
              />
            )}
          </div>
        ))
      )}
    </Panel>
  );
}
