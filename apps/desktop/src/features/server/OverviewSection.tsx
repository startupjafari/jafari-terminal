import { useEffect, type ReactNode } from 'react';
import { AlertTriangle, CircleSlash, RefreshCw, Square } from 'lucide-react';
import type { OperationInfo, ServerCapabilities } from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../components/Button';
import { t, type MessageKey } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { ChartCard } from '../../shared/ui/chart-card';
import { EmptyState } from '../../shared/ui/empty-state';
import { LoadingState } from '../../shared/ui/loading-state';
import { Panel, PanelLayout } from '../../shared/ui/panel';
import { Skeleton } from '../../shared/ui/skeleton';
import { StatusIndicator, type Status } from '../../shared/ui/status-indicator';
import { Toolbar, ToolbarSpacer } from '../../shared/ui/toolbar';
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
 * Detection) and the operations run on it. Every block is a card (ChartCard
 * — the charts' and the facts' alike) laid out with the panel inset and gap
 * (ADR-0035 §8); the toolbar above stays a full-width bar.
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
      <PanelLayout>
        <Panel className="flex-1">
          <EmptyState
            icon={<CircleSlash />}
            title={t('caps.failed')}
            description={entry.message}
            action={
              <Button
                variant="primary"
                icon={<RefreshCw size={16} />}
                onClick={() => void refresh(sessionId)}
              >
                {t('caps.retry')}
              </Button>
            }
          />
        </Panel>
      </PanelLayout>
    );
  }
  if (!caps) {
    return (
      <PanelLayout aria-busy="true" aria-label={t('caps.detecting')}>
        <LoadingState label={t('caps.detecting')} />
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,10rem),1fr))] gap-(--panel-gap)">
          {Array.from({ length: 8 }, (_, i) => (
            <Skeleton key={i} className="h-20" />
          ))}
        </div>
      </PanelLayout>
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
  const title = caps.hostname || caps.distroName || t('section.overview');
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <Toolbar label={t('section.overview')}>
        <h2 className="min-w-0 truncate text-heading" title={title}>
          {title}
        </h2>
        <ToolbarSpacer />
        <span className="hidden truncate text-caption text-muted-foreground tabular-nums sm:inline">
          {t('ui3.monitoring.info.detected', { time, ms: caps.durationMs })}
        </span>
        <Button size="sm" busy={refreshing} icon={<RefreshCw size={16} />} onClick={onRefresh}>
          {t('caps.refresh')}
        </Button>
      </Toolbar>
      {!caps.posix ? (
        <PanelLayout>
          <Panel className="flex-1">
            <EmptyState
              icon={<AlertTriangle />}
              title={t('section.unavailable')}
              description={t('reason.notPosix')}
            />
          </Panel>
        </PanelLayout>
      ) : (
        // One scroll for the page; the cards keep their height (no squeezing).
        <div className="min-h-0 flex-1 overflow-auto">
          <PanelLayout className="min-h-full flex-none">
            <OverviewLive sessionId={sessionId} caps={caps} tabId={tabId} />
            <div className={INFO_GRID}>
              <FactsCard title={t('overview.system')}>
                <Row k="overview.hostname" v={caps.hostname} />
                <Row k="overview.os" v={caps.distroName || caps.os} />
                <Row k="overview.kernel" v={caps.kernel} mono />
                <Row k="overview.arch" v={caps.arch} />
                <Row k="overview.cpus" v={caps.cpus?.toString() ?? ''} />
              </FactsCard>
              <FactsCard title={t('overview.access')}>
                <Row
                  k="overview.user"
                  v={caps.uid !== null ? `${caps.user} (uid ${caps.uid})` : caps.user}
                />
                <Row k="overview.groups" v={caps.groups.join(', ')} />
                <Row k="overview.sudo" v={t(`sudo.${caps.sudo}` as MessageKey)} />
                <Row k="overview.shell" v={caps.shell} mono />
              </FactsCard>
              <FactsCard title={t('overview.services')}>
                <Row k="overview.init" v={t(`init.${caps.init}` as MessageKey)} />
                <Row k="overview.packages" v={caps.packageManager ?? t('overview.no')} />
                <Row k="overview.sftp" v={caps.sftp ? t('overview.yes') : t('overview.no')} />
              </FactsCard>
              <FactsCard title={t('overview.tools')}>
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
                {caps.tools.length > 0 && (
                  <p className="pt-1 text-caption break-words text-muted-foreground">
                    {caps.tools.join(' · ')}
                  </p>
                )}
              </FactsCard>
              <OperationsPanel sessionId={sessionId} />
            </div>
          </PanelLayout>
        </div>
      )}
    </div>
  );
}

/** The server facts: as many equal columns as fit, one when narrow. */
const INFO_GRID =
  'grid grid-cols-[repeat(auto-fill,minmax(min(100%,22rem),1fr))] gap-(--panel-gap)';

function dockerText(caps: ServerCapabilities): string {
  const d = caps.docker;
  if (!d.installed) return t('docker.absent');
  if (d.daemon) return t('docker.daemon', { version: d.serverVersion ?? '' });
  return t(`docker.${d.problem ?? 'unknown'}` as MessageKey);
}

/** A card of facts: the same card as the charts above (ChartCard), a definition list inside. */
function FactsCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <ChartCard title={title} bodyClassName="min-h-0">
      <dl className="flex flex-col gap-1 text-body">{children}</dl>
    </ChartCard>
  );
}

const ROW = 'grid grid-cols-[minmax(7rem,2fr)_minmax(0,3fr)] items-center gap-3';

function Row({ k, v, mono }: { k: MessageKey; v: string; mono?: boolean }) {
  return (
    <div className={ROW}>
      <dt className="truncate text-muted-foreground">{t(k)}</dt>
      <dd className={cn('min-w-0 truncate', mono && 'font-mono text-mono')} title={v}>
        {v || <span className="text-subtle-foreground">{t('overview.unknown')}</span>}
      </dd>
    </div>
  );
}

function ToolRow({ label, ok, text }: { label: MessageKey; ok: boolean; text: string }) {
  return (
    <div className={ROW}>
      <dt className="flex min-w-0 items-center gap-2 text-muted-foreground">
        <StatusIndicator
          status={ok ? 'ok' : 'stopped'}
          title={ok ? t('overview.yes') : t('overview.no')}
        />
        <span className="truncate">{t(label)}</span>
      </dt>
      <dd className="min-w-0 truncate" title={text}>
        {text}
      </dd>
    </div>
  );
}

const STATE_STATUS: Record<OperationInfo['state'], Status> = {
  queued: 'unknown',
  running: 'connecting',
  succeeded: 'ok',
  failed: 'error',
  cancelled: 'stopped',
};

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
    <FactsCard title={t('overview.operations')}>
      {ops.length === 0 ? (
        <p className="text-muted-foreground">{t('overview.noOperations')}</p>
      ) : (
        ops.map((op) => (
          <div key={op.id} className="flex min-h-(--h-xs) items-center gap-2">
            <dt className="min-w-0 flex-1 truncate" title={op.command}>
              {op.label}
            </dt>
            <dd className="shrink-0 text-caption" title={op.error ?? undefined}>
              <StatusIndicator
                status={STATE_STATUS[op.state]}
                label={t(STATE_KEY[op.state])}
                tone={op.state === 'failed'}
              />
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
    </FactsCard>
  );
}
