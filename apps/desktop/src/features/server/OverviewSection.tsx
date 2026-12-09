import { useEffect, type ReactNode } from 'react';
import { AlertTriangle, RefreshCw, Square } from 'lucide-react';
import type { OperationInfo, ServerCapabilities } from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../components/Button';
import { t, type MessageKey } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { EmptyState } from '../../shared/ui/empty-state';
import { ErrorState } from '../../shared/ui/error-state';
import { ListRow } from '../../shared/ui/list-row';
import { LoadingState } from '../../shared/ui/loading-state';
import { Panel, PanelLayout } from '../../shared/ui/panel';
import { StatusIndicator, type Status } from '../../shared/ui/status-indicator';
import { Toolbar, ToolbarSpacer } from '../../shared/ui/toolbar';
import { DASH } from '../metrics/format';
import { useCapabilities } from './capabilities';
import { forSession, isActive, useOperations } from './operations';
import { LiveStatus, OverviewLive, OverviewSkeleton } from './OverviewLive';
import type { SectionViewProps } from './sections';
// ── s7a: links ──
import { useIntent } from './links/links';
// ── end s7a ──

/**
 * Overview (ТЗ §4): the server's live load with an hour of history
 * (OverviewLive), what the server is and what it allows (Capability
 * Detection) and the operations run on it. A full-width toolbar (the host, how
 * fresh the numbers are, the poll interval, «Обновить»), then one scroll area of
 * bands (OverviewLive): KPI cards and charts filling the visible height, the busiest
 * processes, then the facts as equal cards — every block a card with the panel inset
 * and gap (ADR-0035 §8). The toolbar and the bands keep their places from the first
 * probe on: only the cards' bodies change from skeletons to data.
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
      <Shell title={t('section.overview')}>
        <PanelLayout>
          <Panel className="flex-1">
            <ErrorState
              title={t('caps.failed')}
              message={entry.message}
              retryLabel={t('caps.retry')}
              onRetry={() => void refresh(sessionId)}
            />
          </Panel>
        </PanelLayout>
      </Shell>
    );
  }
  if (!caps) {
    return (
      <Shell
        title={t('section.overview')}
        tools={
          <>
            <ToolbarSpacer />
            <LoadingState label={t('caps.detecting')} />
          </>
        }
      >
        <Bands>
          <OverviewSkeleton />
        </Bands>
      </Shell>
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

/** The section: a full-width toolbar over the work area (the same in every state). */
function Shell({
  title,
  tools,
  children,
}: {
  title: string;
  tools?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <Toolbar label={t('section.overview')} className="@container/ovbar">
        <h2 className="min-w-0 shrink truncate text-heading" title={title}>
          {title}
        </h2>
        {tools}
      </Toolbar>
      {children}
    </div>
  );
}

/** The one scroll area of the Overview's bands; its width drives the cards' grids. */
function Bands({ children }: { children: ReactNode }) {
  return (
    <div className="@container/overview flex min-h-0 flex-1 flex-col gap-(--panel-gap) overflow-y-auto p-(--panel-inset)">
      {children}
    </div>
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
    <Shell
      title={title}
      tools={
        <>
          {caps.posix ? <LiveStatus sessionId={sessionId} /> : <ToolbarSpacer />}
          <span className="hidden shrink-0 truncate text-caption text-muted-foreground tabular-nums @4xl/ovbar:inline">
            {t('ui3.monitoring.info.detected', { time, ms: caps.durationMs })}
          </span>
          <Button busy={refreshing} icon={<RefreshCw size={16} />} onClick={onRefresh}>
            {t('caps.refresh')}
          </Button>
        </>
      }
    >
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
        <Bands>
          <OverviewLive sessionId={sessionId} caps={caps} tabId={tabId}>
            <OperationsPanel sessionId={sessionId} />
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
          </OverviewLive>
        </Bands>
      )}
    </Shell>
  );
}

function dockerText(caps: ServerCapabilities): string {
  const d = caps.docker;
  if (!d.installed) return t('docker.absent');
  if (d.daemon) return t('docker.daemon', { version: d.serverVersion ?? '' });
  return t(`docker.${d.problem ?? 'unknown'}` as MessageKey);
}

/** A card of facts: a panel with a definition list (equal cards in the last band). */
function FactsCard({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Panel aria-label={title} title={title} padded scroll className="min-h-(--panel-min-h)">
      <dl className="flex flex-col gap-1 text-body">{children}</dl>
    </Panel>
  );
}

const ROW = 'grid grid-cols-[minmax(7rem,2fr)_minmax(0,3fr)] items-center gap-3';

function Row({ k, v, mono }: { k: MessageKey; v: string; mono?: boolean }) {
  return (
    <div className={ROW}>
      <dt className="truncate text-muted-foreground">{t(k)}</dt>
      <dd className={cn('min-w-0 truncate', mono && 'font-mono text-mono')} title={v}>
        {v || (
          <span className="text-subtle-foreground" title={t('overview.unknown')}>
            {DASH}
          </span>
        )}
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
  const title = t('overview.operations');
  return (
    // A list on a panel: rows edge to edge (ListRow), the panel body scrolls.
    <Panel aria-label={title} title={title} scroll className="min-h-(--panel-min-h)">
      {ops.length === 0 ? (
        <EmptyState title={t('overview.noOperations')} />
      ) : (
        <ul className="flex flex-col py-1">
          {ops.map((op) => (
            <li key={op.id}>
              <ListRow
                trailing={
                  <>
                    <span className="text-caption" title={op.error ?? undefined}>
                      <StatusIndicator
                        status={STATE_STATUS[op.state]}
                        label={t(STATE_KEY[op.state])}
                        tone={op.state === 'failed'}
                      />
                    </span>
                    {isActive(op) && (
                      <IconButton
                        label={t('ops.cancel')}
                        icon={<Square size={16} />}
                        onClick={() => void cancel(op.id)}
                      />
                    )}
                  </>
                }
              >
                <span className="min-w-0 truncate" title={op.command}>
                  {op.label}
                </span>
              </ListRow>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
