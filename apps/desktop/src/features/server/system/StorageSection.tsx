import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import {
  ChevronRight,
  Database,
  File,
  Folder,
  HardDrive,
  Play,
  RefreshCw,
  SearchX,
  Square,
  Trash2,
} from 'lucide-react';
import type {
  ServerCapabilities,
  StorageDirUsage,
  StorageDockerUsage,
  StorageFilesystem,
  StorageOverview,
  StorageScanKind,
  StorageScanResult,
  StorageUsageEntry,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { DataTable, type DataTableColumn, type RowGroup } from '../../../components/DataTable';
import { t, type MessageKey } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { EmptyState } from '../../../shared/ui/empty-state';
import { Input } from '../../../shared/ui/input';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { ChartSkeleton, ListSkeleton } from '../../../shared/ui/skeletons';
import { SplitPane } from '../../../shared/ui/split-pane';
import { ToggleSwitch } from '../../../shared/ui/toggle-switch';
import { Toolbar, ToolbarSpacer } from '../../../shared/ui/toolbar';
import { UsageBar } from '../../../shared/ui/usage-bar';
import { toast } from '../../../stores/toasts';
import { bytes, DASH, pct, rate } from '../../metrics/format';
import { useOperations } from '../operations';
import type { SectionViewProps } from '../sections';
import { systemApi } from './api';
import {
  describeSystemError,
  SudoSwitch,
  useCaps,
  useConnected,
  usePoll,
  useRunningOp,
  useSystemRunner,
  type SystemRunner,
} from './runner';
import {
  arcPath,
  cleanPath,
  crumbs,
  deviceClass,
  deviceGroup,
  deviceTree,
  diskMedia,
  ioRates,
  isAuxDevice,
  isProtected,
  pie,
  treemap,
  type DeviceGroup,
  type DeviceNode,
  type IoRate,
} from './storage';
import { dateTime, ErrorLine, Note, NotConnected } from './ui';
// ── s7a: links ──
import { FolderOpen, SquareTerminal } from 'lucide-react';
import { LinkButton } from '../links/LinkButton';
import { linkItem, useIntent } from '../links/links';
import { dirOf, isDockerData, isLogFile } from '../links/model';
// ── end s7a ──

// ── s7d: configurable interval ──
import { useMonitorInterval } from '../perf/intervals';
// ── end s7d ──
type Tab = 'overview' | 'analyze' | 'find' | 'docker';
/** Chart colours of the theme (tokens.css), in order. */
const COLORS = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
  'color-mix(in oklab, var(--chart-1) 55%, transparent)',
  'color-mix(in oklab, var(--chart-2) 55%, transparent)',
  'var(--muted-foreground)',
];
/** A bar of a share (biggest folders, Docker sizes): no warning colours, it is not «full». */
const SHARE: readonly [number, number] = [Infinity, Infinity];

/** «Show auxiliary devices and file systems» — remembered on this computer. */
const AUX_KEY = 'jafari-terminal.storage.showAux';
function readShowAux(): boolean {
  try {
    return localStorage.getItem(AUX_KEY) === '1';
  } catch {
    return false;
  }
}
function useShowAux(): [boolean, (v: boolean) => void] {
  const [v, setV] = useState(readShowAux);
  const set = (next: boolean) => {
    setV(next);
    try {
      localStorage.setItem(AUX_KEY, next ? '1' : '0');
    } catch {
      // Storage unavailable: the choice lasts for this run.
    }
  };
  return [v, set];
}

/**
 * Storage Manager (ТЗ §13, UI v3 §24): tabs Обзор / Анализ папки / Поиск файлов / Docker.
 * The overview: file systems with space and inodes, disks and partitions as a tree
 * (physical → partitions → LVM/LUKS; virtual, loop, zram apart), live I/O; auxiliary
 * devices hidden by a remembered switch. The analyzer and the search run only when
 * asked (a button, or a link the user followed), and can be cancelled; nothing is
 * removed without the user picking it and confirming.
 */
export default function StorageSection({ sessionId, tabId, compact }: SectionViewProps) {
  const caps = useCaps(sessionId);
  const connected = useConnected(sessionId);
  const runner = useSystemRunner(sessionId);
  const [tab, setTab] = useState<Tab>('overview');
  // ── s7a: links ── a folder to analyze (a mount from the overview, `du` …)
  const [seed, setSeed] = useState<{ n: number; path?: string }>({ n: 0 });
  useIntent(tabId, 'storage', (i) => {
    if (i.path) {
      setSeed((s) => ({ n: s.n + 1, path: i.path }));
      setTab('analyze');
    } else if (i.tab) setTab(i.tab === 'docker' && !caps?.docker.installed ? 'overview' : i.tab);
  });
  // ── end s7a ──
  if (!connected) return <NotConnected />;
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <Toolbar label={t('stor.title')}>
        <SegmentedTabs
          compact
          aria-label={t('stor.title')}
          value={tab}
          onChange={setTab}
          className="shrink-0"
          items={[
            { value: 'overview', label: t('stor.tab.overview') },
            { value: 'analyze', label: t('stor.tab.analyze') },
            { value: 'find', label: t('stor.tab.find') },
            ...(caps?.docker.installed
              ? [{ value: 'docker' as const, label: t('stor.tab.docker') }]
              : []),
          ]}
        />
        <ToolbarSpacer />
        <div className="shrink-0">
          <SudoSwitch sessionId={sessionId} caps={caps} />
        </div>
      </Toolbar>
      <div className="flex min-h-0 flex-1 flex-col">
        {tab === 'overview' && <Overview sessionId={sessionId} compact={compact ?? false} />}
        {tab === 'analyze' && (
          <Analyzer
            key={seed.n}
            sessionId={sessionId}
            tabId={tabId}
            runner={runner}
            initialPath={seed.path}
          />
        )}
        {tab === 'find' && <Finder sessionId={sessionId} tabId={tabId} runner={runner} />}
        {tab === 'docker' && caps && (
          <DockerUsage sessionId={sessionId} tabId={tabId} runner={runner} caps={caps} />
        )}
      </div>
      {runner.dialog}
    </div>
  );
}

// ---- overview ------------------------------------------------------------------------

const GROUP_ORDER: Record<DeviceGroup, string> = {
  physical: '1',
  virtual: '2',
  other: '3',
  aux: '4',
};
const groupOf = (n: DeviceNode): RowGroup<string> => {
  const g = deviceGroup(n.root);
  return {
    id: g,
    label: t(`ui3.system.stor.group.${g}` as MessageKey),
    sortKey: GROUP_ORDER[g],
  };
};
const deviceId = (n: DeviceNode) => `${n.dev.parent ?? ''}/${n.dev.name}`;

function Overview({ sessionId, compact }: { sessionId: string; compact: boolean }) {
  const load = useCallback(() => systemApi.storage(sessionId), [sessionId]);
  // ── s7d ──
  const pollMs = useMonitorInterval('storage');
  const { data, error, loading, refresh } = usePoll(sessionId, load, pollMs, 'storage');
  // ── end s7d ──
  const prev = useRef<StorageOverview | null>(null);
  const [io, setIo] = useState<IoRate[]>([]);
  const [showAux, setShowAux] = useShowAux();
  useEffect(() => {
    if (!data || prev.current === data) return;
    setIo(ioRates(prev.current, data));
    prev.current = data;
  }, [data]);

  const ioBy = useMemo(() => new Map(io.map((r) => [r.name, r])), [io]);
  const fs = useMemo(
    () => (data?.filesystems ?? []).filter((f) => showAux || !f.pseudo),
    [data, showAux],
  );
  const hiddenFs = (data?.filesystems.length ?? 0) - fs.length;
  const allNodes = useMemo(() => deviceTree(data?.devices ?? []), [data]);
  const nodes = useMemo(
    () => allNodes.filter((n) => showAux || !isAuxDevice(n.root)),
    [allNodes, showAux],
  );
  const hiddenDev = allNodes.length - nodes.length;
  const fsColumns = useFsColumns(compact);
  const devColumns = useDeviceColumns(ioBy, compact);

  const fsTable = (
    <DataTable
      label={t('stor.filesystems')}
      tableId="server.storage.fs"
      rows={fs}
      columns={fsColumns}
      getRowId={(f) => `${f.source}:${f.mount}`}
      typeahead={(f) => f.mount}
      defaultSort={{ column: 'mount', direction: 'asc' }}
      loading={loading && !data}
      error={data ? null : error}
      onRetry={refresh}
      empty={<EmptyState icon={<HardDrive />} title={t('stor.noFs')} fill={false} />}
      className="min-h-0 flex-1"
    />
  );

  const devBody =
    data && (data.blockSource === 'none' || allNodes.length === 0) ? (
      <EmptyState icon={<HardDrive />} title={t('stor.noDevices')} />
    ) : (
      <DataTable
        label={t('stor.devices')}
        tableId="server.storage.devices"
        rows={nodes}
        columns={devColumns}
        getRowId={deviceId}
        groupBy={groupOf}
        typeahead={(n) => n.dev.name}
        loading={loading && !data}
        error={data ? null : error}
        onRetry={refresh}
        empty={<EmptyState icon={<HardDrive />} title={t('stor.noDevices')} fill={false} />}
        className="min-h-0 flex-1"
      />
    );

  const auxToggle = (
    <label className="flex min-w-0 items-center gap-2 text-caption text-muted-foreground">
      <ToggleSwitch checked={showAux} onChange={setShowAux} label={t('ui3.system.stor.showAux')} />
      <span className="truncate">{t('ui3.system.stor.showAux')}</span>
    </label>
  );

  return (
    <PanelLayout>
      <SplitPane
        direction="vertical"
        gap
        id="server.storage.overview"
        defaultSize={260}
        minSize={120}
        minOtherSize={140}
        label={t('ui3.system.stor.resize')}
        className="min-h-0 flex-1"
        firstClassName="flex flex-col"
        secondClassName="flex flex-col"
      >
        <Panel
          aria-label={t('stor.filesystems')}
          title={t('stor.filesystems')}
          description={data ? String(fs.length) : undefined}
          actions={
            <>
              {auxToggle}
              <IconButton
                label={t('caps.refresh')}
                icon={<RefreshCw className={cn(loading && 'animate-spin')} />}
                onClick={refresh}
              />
            </>
          }
          footer={
            !showAux && hiddenFs + hiddenDev > 0 ? (
              <span className="truncate">
                {t('ui3.system.stor.hidden', { fs: hiddenFs, dev: hiddenDev })}
              </span>
            ) : undefined
          }
          className="flex-1"
        >
          {error && data && <ErrorLine text={error} />}
          {fsTable}
        </Panel>
        <Panel
          aria-label={t('stor.devices')}
          title={t('stor.devices')}
          description={
            [
              data?.blockSource === 'partitions' && t('stor.noLsblk'),
              data && data.blockSource !== 'none' && io.length === 0 && t('stor.ioWait'),
            ]
              .filter(Boolean)
              .join(' · ') || undefined
          }
          className="flex-1"
        >
          {devBody}
        </Panel>
      </SplitPane>
    </PanelLayout>
  );
}

const share = (pctValue: number | null | undefined) => (pctValue == null ? null : pctValue / 100);

function useFsColumns(compact: boolean): DataTableColumn<StorageFilesystem>[] {
  return useMemo(() => {
    const cols: DataTableColumn<StorageFilesystem>[] = [
      {
        id: 'mount',
        header: t('stor.mount'),
        width: 180,
        grow: true,
        maxWidth: 360,
        pinned: true,
        cell: (f) => (
          <span className="font-mono">
            {f.mount}
            {f.readOnly && <span className="ml-1 text-muted-foreground">(ro)</span>}
          </span>
        ),
        cellTitle: (f) => f.mount,
        sortValue: (f) => f.mount,
      },
      {
        id: 'source',
        header: t('stor.source'),
        width: 160,
        grow: 0.5,
        maxWidth: 320,
        optional: true,
        cell: (f) => <span className="font-mono">{f.source}</span>,
        cellTitle: (f) => f.source,
        sortValue: (f) => f.source,
      },
      {
        id: 'fstype',
        header: t('stor.fstype'),
        width: 80,
        optional: true,
        cell: (f) => f.fstype ?? DASH,
        sortValue: (f) => f.fstype ?? '',
      },
      {
        id: 'size',
        header: t('stor.size'),
        width: 90,
        align: 'end',
        cell: (f) => bytes(f.size),
        sortValue: (f) => f.size,
        descFirst: true,
      },
      {
        id: 'used',
        header: t('stor.used'),
        width: 90,
        align: 'end',
        optional: true,
        cell: (f) => bytes(f.used),
        sortValue: (f) => f.used,
        descFirst: true,
      },
      {
        id: 'free',
        header: t('stor.free'),
        width: 90,
        align: 'end',
        cell: (f) => bytes(f.avail),
        sortValue: (f) => f.avail,
      },
      {
        id: 'usage',
        header: t('stor.usage'),
        width: 150,
        cell: (f) => (
          <UsageBar
            variant="inline"
            value={share(f.pct)}
            label={`${f.mount}: ${pct(f.pct)}`}
            showValue
            className="w-full"
          />
        ),
        sortValue: (f) => f.pct ?? -1,
        descFirst: true,
      },
    ];
    if (compact) return cols;
    cols.push({
      id: 'inodes',
      header: t('stor.inodes'),
      width: 150,
      optional: true,
      cell: (f) => (
        <UsageBar
          variant="inline"
          value={share(f.inodesPct)}
          label={`${f.mount} inodes: ${pct(f.inodesPct)}`}
          showValue
          className="w-full"
        />
      ),
      cellTitle: (f) =>
        f.inodes == null
          ? t('ui3.system.stor.noInodes')
          : `${f.inodesUsed ?? DASH} / ${f.inodes} (${t('stor.free')}: ${f.inodesFree ?? DASH})`,
      sortValue: (f) => f.inodesPct ?? -1,
      descFirst: true,
    });
    return cols;
  }, [compact]);
}

/** «Физический диск · SSD · nvme», «Раздел», «Loop» … */
function kindText(n: DeviceNode): string {
  const d = n.dev;
  const parts = [t(`ui3.system.stor.class.${deviceClass(d)}` as MessageKey)];
  const media = diskMedia(d);
  if (media) parts.push(media === 'hdd' ? t('stor.hdd') : 'SSD');
  if (d.transport) parts.push(d.transport);
  return parts.join(' · ');
}

function useDeviceColumns(
  ioBy: Map<string, IoRate>,
  compact: boolean,
): DataTableColumn<DeviceNode>[] {
  return useMemo(() => {
    // The tree's own order (disk, its partitions, the volumes on them): no sorting.
    const cols: DataTableColumn<DeviceNode>[] = [
      {
        id: 'name',
        header: t('stor.device'),
        width: 160,
        grow: true,
        maxWidth: 280,
        pinned: true,
        cell: (n) => (
          <span
            className="font-mono"
            style={
              n.depth > 0
                ? { paddingInlineStart: `calc(var(--indent) * ${Math.min(n.depth, 12)})` }
                : undefined
            }
          >
            {n.depth > 0 && (
              <span aria-hidden className="text-subtle-foreground">
                └{' '}
              </span>
            )}
            {n.dev.name}
          </span>
        ),
        cellTitle: (n) => (n.dev.uuid ? `${n.dev.name} · UUID ${n.dev.uuid}` : n.dev.name),
      },
      {
        id: 'kind',
        header: t('stor.kind'),
        width: 170,
        cell: (n) => kindText(n),
      },
      {
        id: 'size',
        header: t('stor.size'),
        width: 90,
        align: 'end',
        cell: (n) => bytes(n.dev.size),
      },
      {
        id: 'mount',
        header: t('stor.mount'),
        width: 160,
        grow: 0.5,
        maxWidth: 320,
        cell: (n) => <span className="font-mono">{n.dev.mountpoint ?? DASH}</span>,
      },
    ];
    if (!compact) {
      cols.push(
        {
          id: 'fstype',
          header: t('stor.fstype'),
          width: 90,
          optional: true,
          cell: (n) => n.dev.fstype ?? DASH,
        },
        {
          id: 'model',
          header: t('stor.model'),
          width: 160,
          optional: true,
          cell: (n) => n.dev.model ?? n.dev.label ?? DASH,
        },
      );
    }
    cols.push(
      {
        id: 'read',
        header: t('stor.read'),
        width: 90,
        align: 'end',
        optional: true,
        cell: (n) => {
          const r = ioBy.get(n.dev.name);
          return r ? rate(r.read) : DASH;
        },
      },
      {
        id: 'write',
        header: t('stor.write'),
        width: 90,
        align: 'end',
        optional: true,
        cell: (n) => {
          const r = ioBy.get(n.dev.name);
          return r ? rate(r.write) : DASH;
        },
      },
    );
    if (!compact) {
      cols.push({
        id: 'busy',
        header: t('stor.busy'),
        width: 80,
        align: 'end',
        optional: true,
        cell: (n) => {
          const r = ioBy.get(n.dev.name);
          return r ? pct(r.busy) : DASH;
        },
      });
    }
    return cols;
  }, [ioBy, compact]);
}

// ---- running a long read with cancel -------------------------------------------------------

function useCancellable<T>(sessionId: string, command: string) {
  const [result, setResult] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const opId = useRunningOp(sessionId, command);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const run = async (fn: () => Promise<T | null>) => {
    setRunning(true);
    setError(null);
    try {
      const v = await fn();
      if (alive.current && v !== null) setResult(v);
    } catch (e) {
      if (alive.current) setError(describeSystemError(e));
    } finally {
      if (alive.current) setRunning(false);
    }
  };
  const cancel = () => {
    if (opId) void useOperations.getState().cancel(opId);
  };
  return { result, setResult, error, running, run, cancel, canCancel: !!opId };
}

function RunButtons({
  running,
  canCancel,
  onRun,
  onCancel,
  label,
}: {
  running: boolean;
  canCancel: boolean;
  onRun: () => void;
  onCancel: () => void;
  label: string;
}) {
  return running ? (
    <Button icon={<Square size={16} />} onClick={onCancel} disabled={!canCancel}>
      {t('stor.cancel')}
    </Button>
  ) : (
    <Button variant="primary" icon={<Play size={16} />} onClick={onRun}>
      {label}
    </Button>
  );
}

// ---- disk analyzer -------------------------------------------------------------------------

function Analyzer({
  sessionId,
  tabId,
  runner,
  initialPath,
}: {
  sessionId: string;
  tabId: string;
  runner: SystemRunner;
  /** A folder a link asked to analyze (a read: it runs at once). */
  initialPath?: string;
}) {
  const [draft, setDraft] = useState(initialPath ?? '/');
  const job = useCancellable<StorageDirUsage>(sessionId, 'storage.usage');
  const [view, setView] = useState<'bars' | 'treemap'>('bars');
  const u = job.result;

  const analyze = (path: string) => {
    const p = cleanPath(path);
    if (!p) {
      toast.error(t('stor.badPath'));
      return;
    }
    setDraft(p);
    void job.run(async () => {
      const sudo = await runner.sudo();
      if (!sudo) return null;
      return systemApi.usage(sessionId, p, sudo);
    });
  };

  // ── s7a: links ──
  const autoRun = useEffectEvent(() => initialPath && analyze(initialPath));
  useEffect(() => {
    // Once per link (the analyzer is keyed per link); a timer, so a double
    // mount (StrictMode) cancels the first.
    if (!initialPath) return;
    const id = setTimeout(autoRun, 0);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // ── end s7a ──

  const form = (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        analyze(draft);
      }}
    >
      <Toolbar label={t('stor.tab.analyze')} bordered={false}>
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          aria-label={t('stor.path')}
          className="min-w-32 flex-1 font-mono"
          spellCheck={false}
        />
        <RunButtons
          running={job.running}
          canCancel={job.canCancel}
          onRun={() => analyze(draft)}
          onCancel={job.cancel}
          label={t('stor.analyze')}
        />
      </Toolbar>
    </form>
  );
  const charts = !!u && u.entries.length > 0;
  // The first run: the result's panels already stand, as skeletons (nothing jumps).
  const pending = job.running && !u;

  return (
    <PanelLayout className="@container/analyzer">
      <Panel
        aria-label={t('stor.tab.analyze')}
        toolbar={form}
        padded
        scroll
        className={charts || pending ? 'max-h-[45%] shrink-0' : 'flex-1'}
        bodyClassName="gap-3"
      >
        <Note>{t('stor.analyzeNote')}</Note>
        {job.error && <ErrorLine text={job.error} className="rounded-lg border" />}
        {!u && !job.running && !job.error && (
          <EmptyState
            icon={<Folder />}
            title={t('ui3.system.stor.analyzeIdle')}
            description={t('ui3.system.stor.analyzeIdleHint')}
          />
        )}
        {u && (
          <div className={cn('flex flex-col gap-3', job.running && 'opacity-60')}>
            <nav
              aria-label={t('stor.path')}
              className="flex flex-wrap items-center gap-1 font-mono text-mono"
            >
              {crumbs(u.path).map(([name, path], i) => (
                <span key={path} className="flex items-center gap-1">
                  {i > 1 && (
                    <ChevronRight size={12} className="text-muted-foreground" aria-hidden />
                  )}
                  <button
                    type="button"
                    className="rounded px-1 hover:bg-muted"
                    onClick={() => analyze(path)}
                    disabled={job.running}
                  >
                    {name}
                  </button>
                </span>
              ))}
              <span className="ml-2 font-sans text-muted-foreground tabular-nums">
                {t('stor.totalIn', { size: bytes(u.totalBytes), ms: u.durationMs })}
              </span>
            </nav>
            {/* ── s7a: links ── the folder in «Файлы», a shell there, Docker's own cleanup */}
            <div className="flex flex-wrap gap-1.5">
              <LinkButton
                tabId={tabId}
                sessionId={sessionId}
                icon={<FolderOpen size={16} />}
                label={t('links.openInFiles')}
                intent={{ section: 'files', path: u.path }}
              />
              <LinkButton
                tabId={tabId}
                sessionId={sessionId}
                icon={<SquareTerminal size={16} />}
                label={t('links.terminalHere')}
                dir={u.path}
              />
              {(isDockerData(u.path) || u.entries.some((e) => isDockerData(e.path))) && (
                <LinkButton
                  tabId={tabId}
                  sessionId={sessionId}
                  label={t('links.dockerCleanup')}
                  intent={{ section: 'docker', tab: 'cleanup' }}
                />
              )}
            </div>
            {/* ── end s7a ── */}
            {u.denied > 0 && <Note tone="warn">{t('stor.denied', { n: u.denied })}</Note>}
            {u.truncated && <Note tone="warn">{t('stor.truncated')}</Note>}
            {u.entries.length === 0 && (
              <EmptyState icon={<Folder />} title={t('stor.emptyDir')} fill={false} />
            )}
          </div>
        )}
      </Panel>
      {(charts || pending) && (
        // The biggest entries and their shares: 2 : 1 side by side, stacked when narrow.
        <div
          aria-busy={job.running || undefined}
          className={cn(
            'grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,2fr)_minmax(0,1fr)] gap-(--panel-gap)',
            '@4xl/analyzer:grid-cols-[minmax(0,2fr)_minmax(0,1fr)] @4xl/analyzer:grid-rows-1',
            job.running && u && 'opacity-60',
          )}
        >
          <Panel
            title={t('stor.biggest')}
            actions={
              <SegmentedTabs
                compact
                aria-label={t('stor.chartKind')}
                value={view}
                onChange={setView}
                items={[
                  { value: 'bars', label: t('stor.bars') },
                  { value: 'treemap', label: t('stor.treemap') },
                ]}
              />
            }
            footer={
              u && u.entriesTotal > u.entries.length ? (
                <span className="truncate">
                  {t('stor.moreEntries', { n: u.entriesTotal - u.entries.length })}
                </span>
              ) : undefined
            }
            padded={!!u}
            scroll
          >
            {!u ? (
              <ListSkeleton rows={12} />
            ) : view === 'bars' ? (
              <UsageBars usage={u} onOpen={(p) => analyze(p)} busy={job.running} />
            ) : (
              <Treemap usage={u} onOpen={(p) => analyze(p)} />
            )}
          </Panel>
          <Panel title={t('stor.share')} padded={!!u} scroll>
            {u ? <Donut usage={u} /> : <ChartSkeleton />}
          </Panel>
        </div>
      )}
    </PanelLayout>
  );
}

function UsageBars({
  usage,
  onOpen,
  busy,
}: {
  usage: StorageDirUsage;
  onOpen: (path: string) => void;
  busy: boolean;
}) {
  const max = Math.max(1, ...usage.entries.map((e) => e.bytes));
  return (
    <ul className="flex flex-col gap-1">
      {usage.entries.slice(0, 200).map((e) => (
        <li
          key={e.path}
          className="grid h-(--h-xs) grid-cols-[minmax(0,2fr)_minmax(0,5fr)_4ch] items-center gap-2 text-caption"
        >
          <button
            type="button"
            disabled={!e.dir || busy}
            onClick={() => onOpen(e.path)}
            className="flex min-w-0 items-center gap-1.5 truncate rounded-sm px-1 text-left font-mono enabled:hover:bg-accent"
            title={e.path}
          >
            {e.dir ? (
              <Folder className="size-(--icon-sm) shrink-0 text-primary" aria-hidden />
            ) : (
              <File className="size-(--icon-sm) shrink-0 text-muted-foreground" aria-hidden />
            )}
            <span className="truncate">{e.name}</span>
          </button>
          <UsageBar
            value={e.bytes / max}
            thresholds={SHARE}
            label={`${e.name}: ${bytes(e.bytes)}`}
            valueText={bytes(e.bytes)}
            className="min-w-0 [&>span]:w-20"
          />
          <span className="text-right text-muted-foreground tabular-nums">
            {usage.totalBytes ? pct((e.bytes / usage.totalBytes) * 100) : DASH}
          </span>
        </li>
      ))}
    </ul>
  );
}

const TM_W = 800;
const TM_H = 360;

function Treemap({ usage, onOpen }: { usage: StorageDirUsage; onOpen: (path: string) => void }) {
  const items = usage.entries.slice(0, 60);
  const rects = useMemo(
    () =>
      treemap(
        items.map((e) => e.bytes),
        TM_W,
        TM_H,
      ),
    [items],
  );
  return (
    <svg
      viewBox={`0 0 ${TM_W} ${TM_H}`}
      className="h-auto w-full"
      role="img"
      aria-label={t('stor.treemap')}
    >
      {items.map((e: StorageUsageEntry, i) => {
        const r = rects[i];
        if (!r) return null;
        const label = r.w > 60 && r.h > 18;
        return (
          <g
            key={e.path}
            onClick={() => e.dir && onOpen(e.path)}
            className={cn(e.dir && 'cursor-pointer')}
          >
            <title>{`${e.path} — ${bytes(e.bytes)}`}</title>
            <rect
              x={r.x + 1}
              y={r.y + 1}
              width={Math.max(0, r.w - 2)}
              height={Math.max(0, r.h - 2)}
              rx={3}
              fill={COLORS[i % (COLORS.length - 1)]}
              opacity={e.dir ? 0.85 : 0.55}
            />
            {label && (
              <text x={r.x + 6} y={r.y + 15} fontSize={12} className="fill-background font-mono">
                {e.name.length * 7 > r.w - 12
                  ? `${e.name.slice(0, Math.max(1, Math.floor((r.w - 12) / 7) - 1))}…`
                  : e.name}
              </text>
            )}
            {label && r.h > 34 && (
              <text x={r.x + 6} y={r.y + 30} fontSize={11} className="fill-background">
                {bytes(e.bytes)}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

function Donut({ usage }: { usage: StorageDirUsage }) {
  const slices = pie(usage.entries, (e) => e.bytes, 8);
  if (slices.length === 0) return <p className="text-caption text-muted-foreground">{DASH}</p>;
  return (
    <div className="flex flex-col items-center gap-3">
      <svg viewBox="0 0 160 160" className="size-40" role="img" aria-label={t('stor.share')}>
        {slices.map((s, i) => (
          <path
            key={i}
            d={arcPath(80, 78, 46, s.start, s.end)}
            fill={s.item ? COLORS[i] : COLORS[7]}
          >
            <title>{`${s.item?.name ?? t('stor.other')} — ${pct(s.share * 100)}`}</title>
          </path>
        ))}
      </svg>
      <ul className="flex w-full flex-col gap-1 text-caption">
        {slices.map((s, i) => (
          <li key={i} className="flex items-center gap-2">
            <span
              aria-hidden
              className="size-2.5 shrink-0 rounded-sm"
              style={{ background: s.item ? COLORS[i] : COLORS[7] }}
            />
            <span className="min-w-0 flex-1 truncate font-mono">
              {s.item?.name ?? t('stor.other')}
            </span>
            <span className="tabular-nums">{pct(s.share * 100)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---- finding files -------------------------------------------------------------------------

const KINDS: StorageScanKind[] = ['largeFiles', 'oldLogs', 'tempFiles', 'archives'];
const withPath = (k: StorageScanKind) => k === 'largeFiles' || k === 'archives';

type Found = StorageScanResult['files'][number];

function Finder({
  sessionId,
  tabId,
  runner,
}: {
  sessionId: string;
  tabId: string;
  runner: SystemRunner;
}) {
  const [kind, setKind] = useState<StorageScanKind>('largeFiles');
  const [path, setPath] = useState('/');
  const [minMb, setMinMb] = useState('100');
  const job = useCancellable<StorageScanResult>(sessionId, 'storage.scan');
  const [selected, setSelected] = useState<string[]>([]);
  const [removing, setRemoving] = useState(false);
  const r = job.result;

  const scan = () => {
    const p = withPath(kind) ? cleanPath(path) : null;
    if (withPath(kind) && !p) {
      toast.error(t('stor.badPath'));
      return;
    }
    const mb = Number(minMb);
    if (kind === 'largeFiles' && !(Number.isInteger(mb) && mb >= 1)) {
      toast.error(t('stor.badMinMb'));
      return;
    }
    setSelected([]);
    void job.run(async () => {
      const sudo = await runner.sudo();
      if (!sudo) return null;
      return systemApi.scan(sessionId, kind, p, kind === 'largeFiles' ? mb : null, sudo);
    });
  };

  const removable = selected.filter((p) => !isProtected(p));
  const remove = async () => {
    if (removable.length === 0) return;
    setRemoving(true);
    const ok = await runner.act(
      (sudo, confirmed) => systemApi.removeFiles(sessionId, removable, sudo, confirmed),
      t('stor.removed', { n: removable.length }),
    );
    setRemoving(false);
    if (ok && r) {
      const gone = new Set(removable);
      job.setResult({ ...r, files: r.files.filter((f) => !gone.has(f.path)) });
      setSelected([]);
    }
  };

  const columns: DataTableColumn<Found>[] = useMemo(
    () => [
      {
        id: 'path',
        header: t('stor.file'),
        width: 420,
        grow: true,
        cell: (f) => (
          <span className={cn('font-mono', isProtected(f.path) && 'text-muted-foreground')}>
            {f.path}
          </span>
        ),
        cellTitle: (f) => (isProtected(f.path) ? `${f.path} — ${t('stor.protected')}` : f.path),
        sortValue: (f) => f.path,
        selectable: true,
      },
      {
        id: 'size',
        header: t('stor.size'),
        width: 100,
        align: 'end',
        cell: (f) => bytes(f.bytes),
        sortValue: (f) => f.bytes,
        descFirst: true,
      },
      {
        id: 'modified',
        header: t('stor.modified'),
        width: 160,
        cell: (f) => dateTime(f.modified * 1000),
        sortValue: (f) => f.modified,
        descFirst: true,
      },
    ],
    [],
  );

  const form = (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        scan();
      }}
    >
      <Toolbar label={t('stor.tab.find')} bordered={false}>
        <Choice
          label={t('stor.scanKind')}
          value={kind}
          onChange={(v) => {
            setKind(v);
            job.setResult(null);
          }}
          options={KINDS.map((k) => ({ value: k, label: t(`stor.scan.${k}` as MessageKey) }))}
          className="w-52 shrink-0"
        />
        {withPath(kind) && (
          <Input
            value={path}
            onChange={(e) => setPath(e.target.value)}
            aria-label={t('stor.path')}
            className="min-w-32 flex-1 font-mono"
            spellCheck={false}
          />
        )}
        {kind === 'largeFiles' && (
          <label className="flex shrink-0 items-center gap-1 text-caption text-muted-foreground">
            {t('stor.minMb')}
            <Input
              type="number"
              min={1}
              value={minMb}
              onChange={(e) => setMinMb(e.target.value)}
              className="w-24"
            />
          </label>
        )}
        {!withPath(kind) && <ToolbarSpacer />}
        <RunButtons
          running={job.running}
          canCancel={job.canCancel}
          onRun={scan}
          onCancel={job.cancel}
          label={t('stor.find')}
        />
      </Toolbar>
    </form>
  );

  // The first search: the result's panel already stands, its table a skeleton.
  const pending = job.running && !r;

  return (
    <PanelLayout>
      <Panel
        aria-label={t('stor.tab.find')}
        toolbar={form}
        padded
        className={r || pending ? 'shrink-0' : 'flex-1'}
        bodyClassName="gap-3"
      >
        <Note>{t(`stor.scanNote.${kind}` as MessageKey)}</Note>
        {job.error && <ErrorLine text={job.error} className="rounded-lg border" />}
        {!r && !job.running && !job.error && (
          <EmptyState
            icon={<SearchX />}
            title={t('ui3.system.stor.findIdle')}
            description={t('ui3.system.stor.findIdleHint')}
          />
        )}
      </Panel>
      {(r || pending) && (
        <Panel
          aria-label={t('stor.found')}
          aria-busy={job.running || undefined}
          title={t('stor.found')}
          description={
            r
              ? t('stor.foundSummary', {
                  n: r.count,
                  size: bytes(r.totalBytes),
                  ms: r.durationMs,
                })
              : undefined
          }
          // The one action here removes files: the danger tone, confirmed by the engine.
          actions={
            <Button
              variant="danger"
              icon={<Trash2 size={16} />}
              disabled={removable.length === 0 || removing}
              busy={removing}
              onClick={() => void remove()}
            >
              {t('stor.removeSelected', { n: removable.length })}
            </Button>
          }
          toolbar={
            selected.length > removable.length ? (
              <div className="p-2">
                <Note tone="warn">{t('stor.protectedSkipped')}</Note>
              </div>
            ) : undefined
          }
          footer={
            r && (r.count > r.files.length || r.denied > 0) ? (
              <>
                {r.count > r.files.length && (
                  <span>{t('stor.foundShown', { n: r.files.length })}</span>
                )}
                {r.denied > 0 && (
                  <span className="text-warning">{t('stor.denied', { n: r.denied })}</span>
                )}
              </>
            ) : undefined
          }
          className="min-h-64 flex-1"
        >
          <DataTable
            label={t('stor.found')}
            tableId="server.storage.found"
            rows={r?.files ?? []}
            loading={!r}
            columns={columns}
            getRowId={(f) => f.path}
            selected={selected}
            onSelectionChange={(sel) => setSelected(sel)}
            // ── s7a: links ── a found file: its folder in «Файлы», a log in the Log Viewer
            contextMenu={(rows) => {
              const f = rows.length === 1 ? rows[0]! : null;
              if (!f) return [];
              return [
                linkItem(
                  tabId,
                  sessionId,
                  { section: 'files', path: dirOf(f.path), select: f.path },
                  t('links.openInFiles'),
                ),
                (kind === 'oldLogs' || isLogFile(f.path)) &&
                  linkItem(
                    tabId,
                    sessionId,
                    { section: 'logs', source: { type: 'file', path: f.path } },
                    t('links.openLog'),
                  ),
              ];
            }}
            // ── end s7a ──
            defaultSort={{ column: 'size', direction: 'desc' }}
            empty={<EmptyState icon={<SearchX />} title={t('stor.nothingFound')} />}
            className="min-h-0 flex-1"
          />
        </Panel>
      )}
    </PanelLayout>
  );
}

// ---- Docker data ---------------------------------------------------------------------------

function DockerUsage({
  sessionId,
  tabId,
  runner,
  caps,
}: {
  sessionId: string;
  tabId: string;
  runner: SystemRunner;
  caps: ServerCapabilities;
}) {
  const job = useCancellable<StorageDockerUsage[]>(sessionId, 'storage.docker');
  const load = () =>
    void job.run(async () => {
      const sudo = await runner.sudo();
      if (!sudo) return null;
      return systemApi.docker(sessionId, sudo);
    });
  // Once on open: a cheap read (`docker system df`).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [sessionId]);
  const rows = job.result ?? [];
  const columns = useMemo(() => dockerColumns(), []);
  return (
    <PanelLayout>
      <Panel
        aria-label={t('stor.tab.docker')}
        title={
          <span className="flex min-w-0 items-center gap-2">
            <HardDrive className="size-(--icon) shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate">
              {caps.docker.serverVersion ? `Docker ${caps.docker.serverVersion}` : 'Docker'}
            </span>
          </span>
        }
        actions={
          <>
            {/* ── s7a: links ── the cleanup itself lives in Docker (with its confirmation) */}
            <LinkButton
              tabId={tabId}
              sessionId={sessionId}
              label={t('links.dockerCleanup')}
              intent={{ section: 'docker', tab: 'cleanup' }}
            />
            {/* ── end s7a ── */}
            <IconButton
              label={t('caps.refresh')}
              icon={<RefreshCw className={cn(job.running && 'animate-spin')} />}
              onClick={load}
            />
          </>
        }
        footer={<span className="truncate">{t('stor.dockerNote')}</span>}
        className="flex-1"
      >
        {!caps.docker.daemon && (
          <div className="p-2">
            <Note tone="warn">{caps.docker.problem ?? t('stor.dockerDown')}</Note>
          </div>
        )}
        <DataTable
          label={t('stor.tab.docker')}
          tableId="server.storage.docker"
          rows={rows}
          columns={columns}
          getRowId={(r) => r.kind}
          loading={job.running && !job.result}
          error={job.error}
          onRetry={load}
          empty={
            <EmptyState icon={<Database />} title={t('ui3.system.stor.dockerEmpty')} fill={false} />
          }
          className="min-h-0 flex-1"
        />
      </Panel>
    </PanelLayout>
  );
}

function dockerColumns(): DataTableColumn<StorageDockerUsage>[] {
  return [
    {
      id: 'kind',
      header: t('stor.dockerKind'),
      width: 160,
      grow: true,
      maxWidth: 240,
      pinned: true,
      cell: (r) => r.kind,
      sortValue: (r) => r.kind,
    },
    {
      id: 'count',
      header: t('stor.dockerCount'),
      width: 120,
      align: 'end',
      cell: (r) => `${r.active} / ${r.total}`,
      sortValue: (r) => r.total,
      descFirst: true,
    },
    {
      id: 'size',
      header: t('stor.size'),
      width: 100,
      align: 'end',
      cell: (r) => bytes(r.size),
      sortValue: (r) => r.size,
      descFirst: true,
    },
    {
      id: 'reclaimable',
      header: t('stor.reclaimable'),
      width: 120,
      align: 'end',
      cell: (r) => bytes(r.reclaimable),
      sortValue: (r) => r.reclaimable,
      descFirst: true,
    },
    {
      id: 'share',
      header: t('ui3.system.stor.reclaimShare'),
      width: 160,
      cell: (r) => (
        <UsageBar
          variant="inline"
          value={r.size > 0 ? r.reclaimable / r.size : null}
          thresholds={SHARE}
          label={`${r.kind}: ${t('ui3.system.stor.reclaimShare')}`}
          showValue
          className="w-full"
        />
      ),
      sortValue: (r) => (r.size > 0 ? r.reclaimable / r.size : -1),
      descFirst: true,
    },
  ];
}
