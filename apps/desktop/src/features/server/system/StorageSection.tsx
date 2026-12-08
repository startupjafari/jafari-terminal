import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import {
  ChevronRight,
  File,
  Folder,
  HardDrive,
  Play,
  RefreshCw,
  Square,
  Trash2,
} from 'lucide-react';
import type {
  ServerCapabilities,
  StorageDirUsage,
  StorageDockerUsage,
  StorageOverview,
  StorageScanKind,
  StorageScanResult,
  StorageUsageEntry,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t, type MessageKey } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Input } from '../../../shared/ui/input';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { Skeleton } from '../../../shared/ui/skeleton';
import { ToggleSwitch } from '../../../shared/ui/toggle-switch';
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
  deviceTree,
  ioRates,
  isProtected,
  pie,
  treemap,
  type IoRate,
} from './storage';
import { dateTime, ErrorLine, Meter, Note, NotConnected, Panel, Toolbar } from './ui';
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

/**
 * Storage Manager (ТЗ §13): disks, partitions, file systems with space and
 * inodes, live I/O; the disk analyzer on demand (biggest folders, files,
 * old logs, temp files, archives, Docker data) with a pie, bars and a
 * treemap; cancellable; nothing removed without the user picking it.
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
    <div className="flex h-full min-h-0 flex-col bg-background">
      <Toolbar>
        <SegmentedTabs
          compact
          aria-label={t('stor.title')}
          value={tab}
          onChange={setTab}
          items={[
            { value: 'overview', label: t('stor.tab.overview') },
            { value: 'analyze', label: t('stor.tab.analyze') },
            { value: 'find', label: t('stor.tab.find') },
            ...(caps?.docker.installed
              ? [{ value: 'docker' as const, label: t('stor.tab.docker') }]
              : []),
          ]}
        />
        <span className="flex-1" />
        <SudoSwitch sessionId={sessionId} caps={caps} />
      </Toolbar>
      <div className="min-h-0 flex-1 overflow-auto">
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

function Overview({ sessionId, compact }: { sessionId: string; compact: boolean }) {
  const load = useCallback(() => systemApi.storage(sessionId), [sessionId]);
  // ── s7d ──
  const pollMs = useMonitorInterval('storage');
  const { data, error, loading, refresh } = usePoll(sessionId, load, pollMs, 'storage');
  // ── end s7d ──
  const prev = useRef<StorageOverview | null>(null);
  const [io, setIo] = useState<IoRate[]>([]);
  const [pseudo, setPseudo] = useState(false);
  useEffect(() => {
    if (!data || prev.current === data) return;
    setIo(ioRates(prev.current, data));
    prev.current = data;
  }, [data]);

  if (!data) {
    return error ? (
      <ErrorLine
        text={error}
        action={
          <Button size="sm" onClick={refresh}>
            {t('caps.retry')}
          </Button>
        }
      />
    ) : (
      <div className="grid gap-3 p-3" aria-busy="true" aria-label={t('stor.loading')}>
        <Skeleton className="h-40" />
        <Skeleton className="h-40" />
      </div>
    );
  }
  const fs = data.filesystems.filter((f) => pseudo || !f.pseudo);
  const ioBy = new Map(io.map((r) => [r.name, r]));
  const tree = deviceTree(data.devices);
  return (
    <div className="flex flex-col gap-3 p-3">
      {error && <ErrorLine text={error} />}
      <Panel
        title={t('stor.filesystems')}
        actions={
          <>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <ToggleSwitch checked={pseudo} onChange={setPseudo} label={t('stor.pseudo')} />
              {t('stor.pseudo')}
            </label>
            <IconButton
              label={t('caps.refresh')}
              icon={<RefreshCw size={16} className={cn(loading && 'animate-spin')} />}
              onClick={refresh}
            />
          </>
        }
      >
        {fs.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('stor.noFs')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs tabular-nums">
              <thead className="text-left text-muted-foreground">
                <tr>
                  <th className="py-1 pr-2 font-normal">{t('stor.mount')}</th>
                  {!compact && <th className="py-1 pr-2 font-normal">{t('stor.source')}</th>}
                  {!compact && <th className="py-1 pr-2 font-normal">{t('stor.fstype')}</th>}
                  <th className="py-1 pr-2 text-right font-normal">{t('stor.size')}</th>
                  <th className="py-1 pr-2 text-right font-normal">{t('stor.used')}</th>
                  <th className="py-1 pr-2 text-right font-normal">{t('stor.free')}</th>
                  <th className="w-40 py-1 pr-2 font-normal">{t('stor.usage')}</th>
                  {!compact && <th className="w-32 py-1 font-normal">{t('stor.inodes')}</th>}
                </tr>
              </thead>
              <tbody>
                {fs.map((f) => (
                  <tr key={`${f.source}:${f.mount}`} className="border-t border-border">
                    <td className="max-w-48 truncate py-1 pr-2 font-mono" title={f.mount}>
                      {f.mount}
                      {f.readOnly && <span className="ml-1 text-muted-foreground">(ro)</span>}
                    </td>
                    {!compact && (
                      <td className="max-w-48 truncate py-1 pr-2 font-mono" title={f.source}>
                        {f.source}
                      </td>
                    )}
                    {!compact && <td className="py-1 pr-2">{f.fstype ?? DASH}</td>}
                    <td className="py-1 pr-2 text-right">{bytes(f.size)}</td>
                    <td className="py-1 pr-2 text-right">{bytes(f.used)}</td>
                    <td className="py-1 pr-2 text-right">{bytes(f.avail)}</td>
                    <td className="py-1 pr-2">
                      <div className="flex items-center gap-2">
                        <Meter pct={f.pct} label={`${f.mount}: ${pct(f.pct)}`} className="flex-1" />
                        <span className="w-9 text-right">{pct(f.pct)}</span>
                      </div>
                    </td>
                    {!compact && (
                      <td className="py-1">
                        {f.inodesPct == null ? (
                          <span className="text-muted-foreground">{DASH}</span>
                        ) : (
                          <div
                            className="flex items-center gap-2"
                            title={`${f.inodesUsed ?? DASH} / ${f.inodes ?? DASH}`}
                          >
                            <Meter
                              pct={f.inodesPct}
                              label={`${f.mount} inodes: ${pct(f.inodesPct)}`}
                              className="flex-1"
                            />
                            <span className="w-9 text-right">{pct(f.inodesPct)}</span>
                          </div>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <Panel title={t('stor.devices')}>
        {data.blockSource === 'none' || tree.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('stor.noDevices')}</p>
        ) : (
          <>
            {data.blockSource === 'partitions' && <Note>{t('stor.noLsblk')}</Note>}
            <div className="overflow-x-auto">
              <table className="w-full text-xs tabular-nums">
                <thead className="text-left text-muted-foreground">
                  <tr>
                    <th className="py-1 pr-2 font-normal">{t('stor.device')}</th>
                    <th className="py-1 pr-2 font-normal">{t('stor.kind')}</th>
                    <th className="py-1 pr-2 text-right font-normal">{t('stor.size')}</th>
                    {!compact && <th className="py-1 pr-2 font-normal">{t('stor.fstype')}</th>}
                    <th className="py-1 pr-2 font-normal">{t('stor.mount')}</th>
                    {!compact && <th className="py-1 pr-2 font-normal">{t('stor.model')}</th>}
                    <th className="py-1 pr-2 text-right font-normal">{t('stor.read')}</th>
                    <th className="py-1 pr-2 text-right font-normal">{t('stor.write')}</th>
                    {!compact && <th className="py-1 text-right font-normal">{t('stor.busy')}</th>}
                  </tr>
                </thead>
                <tbody>
                  {tree.map(({ dev, depth }) => {
                    const r = ioBy.get(dev.name);
                    return (
                      <tr
                        key={`${dev.parent ?? ''}/${dev.name}`}
                        className="border-t border-border"
                      >
                        <td className="py-1 pr-2 font-mono" style={{ paddingLeft: depth * 14 }}>
                          {depth > 0 && <span className="text-muted-foreground">└ </span>}
                          {dev.name}
                        </td>
                        <td className="py-1 pr-2">
                          {dev.kind}
                          {dev.rotational === true && ` · ${t('stor.hdd')}`}
                          {dev.rotational === false && dev.kind === 'disk' && ` · SSD`}
                          {dev.transport && ` · ${dev.transport}`}
                        </td>
                        <td className="py-1 pr-2 text-right">{bytes(dev.size)}</td>
                        {!compact && <td className="py-1 pr-2">{dev.fstype ?? ''}</td>}
                        <td className="max-w-40 truncate py-1 pr-2 font-mono">
                          {dev.mountpoint ?? ''}
                        </td>
                        {!compact && (
                          <td className="max-w-40 truncate py-1 pr-2" title={dev.uuid ?? undefined}>
                            {dev.model ?? dev.label ?? ''}
                          </td>
                        )}
                        <td className="py-1 pr-2 text-right">{r ? rate(r.read) : ''}</td>
                        <td className="py-1 pr-2 text-right">{r ? rate(r.write) : ''}</td>
                        {!compact && <td className="py-1 text-right">{r ? pct(r.busy) : ''}</td>}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {io.length === 0 && <p className="text-xs text-muted-foreground">{t('stor.ioWait')}</p>}
          </>
        )}
      </Panel>
    </div>
  );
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
    <Button size="md" icon={<Square size={16} />} onClick={onCancel} disabled={!canCancel}>
      {t('stor.cancel')}
    </Button>
  ) : (
    <Button size="md" variant="primary" icon={<Play size={16} />} onClick={onRun}>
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

  return (
    <div className="flex flex-col gap-3 p-3">
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          analyze(draft);
        }}
      >
        <Input
          size="md"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          aria-label={t('stor.path')}
          className="min-w-48 flex-1 font-mono"
          spellCheck={false}
        />
        <RunButtons
          running={job.running}
          canCancel={job.canCancel}
          onRun={() => analyze(draft)}
          onCancel={job.cancel}
          label={t('stor.analyze')}
        />
      </form>
      <Note>{t('stor.analyzeNote')}</Note>
      {job.error && <ErrorLine text={job.error} />}
      {job.running && !u && <Skeleton className="h-48" />}
      {u && (
        <div className={cn('flex flex-col gap-3', job.running && 'opacity-60')}>
          <nav
            aria-label={t('stor.path')}
            className="flex flex-wrap items-center gap-1 font-mono text-xs"
          >
            {crumbs(u.path).map(([name, path], i) => (
              <span key={path} className="flex items-center gap-1">
                {i > 1 && <ChevronRight size={12} className="text-muted-foreground" aria-hidden />}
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
          {u.entries.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('stor.emptyDir')}</p>
          ) : (
            <div className="grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,1fr)_260px]">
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
              >
                {view === 'bars' ? (
                  <UsageBars usage={u} onOpen={(p) => analyze(p)} busy={job.running} />
                ) : (
                  <Treemap usage={u} onOpen={(p) => analyze(p)} />
                )}
                {u.entriesTotal > u.entries.length && (
                  <p className="text-xs text-muted-foreground">
                    {t('stor.moreEntries', { n: u.entriesTotal - u.entries.length })}
                  </p>
                )}
              </Panel>
              <Panel title={t('stor.share')}>
                <Donut usage={u} />
              </Panel>
            </div>
          )}
        </div>
      )}
    </div>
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
        <li key={e.path} className="flex items-center gap-2 text-xs">
          <button
            type="button"
            disabled={!e.dir || busy}
            onClick={() => onOpen(e.path)}
            className="flex w-56 min-w-0 shrink-0 items-center gap-1.5 truncate rounded px-1 text-left font-mono enabled:hover:bg-muted"
            title={e.path}
          >
            {e.dir ? (
              <Folder size={14} className="shrink-0 text-primary" aria-hidden />
            ) : (
              <File size={14} className="shrink-0 text-muted-foreground" aria-hidden />
            )}
            <span className="truncate">{e.name}</span>
          </button>
          <div className="h-3 min-w-0 flex-1 overflow-hidden rounded-sm bg-muted">
            <div
              className="h-full rounded-sm bg-chart-1"
              style={{ width: `${(e.bytes / max) * 100}%` }}
            />
          </div>
          <span className="w-20 shrink-0 text-right tabular-nums">{bytes(e.bytes)}</span>
          <span className="w-10 shrink-0 text-right text-muted-foreground tabular-nums">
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
  if (slices.length === 0) return <p className="text-xs text-muted-foreground">{DASH}</p>;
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
      <ul className="flex w-full flex-col gap-1 text-xs">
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

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-3">
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          scan();
        }}
      >
        <Choice
          size="md"
          label={t('stor.scanKind')}
          value={kind}
          onChange={(v) => {
            setKind(v);
            job.setResult(null);
          }}
          options={KINDS.map((k) => ({ value: k, label: t(`stor.scan.${k}` as MessageKey) }))}
          className="w-56"
        />
        {withPath(kind) && (
          <Input
            size="md"
            value={path}
            onChange={(e) => setPath(e.target.value)}
            aria-label={t('stor.path')}
            className="min-w-40 flex-1 font-mono"
            spellCheck={false}
          />
        )}
        {kind === 'largeFiles' && (
          <label className="flex items-center gap-1 text-xs text-muted-foreground">
            {t('stor.minMb')}
            <Input
              size="md"
              type="number"
              min={1}
              value={minMb}
              onChange={(e) => setMinMb(e.target.value)}
              className="w-24"
            />
          </label>
        )}
        <RunButtons
          running={job.running}
          canCancel={job.canCancel}
          onRun={scan}
          onCancel={job.cancel}
          label={t('stor.find')}
        />
      </form>
      <Note>{t(`stor.scanNote.${kind}` as MessageKey)}</Note>
      {job.error && <ErrorLine text={job.error} />}
      {job.running && !r && <Skeleton className="h-32" />}
      {r && (
        <div className="flex min-h-0 flex-1 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground tabular-nums">
            <span>
              {t('stor.foundSummary', { n: r.count, size: bytes(r.totalBytes), ms: r.durationMs })}
            </span>
            {r.count > r.files.length && <span>{t('stor.foundShown', { n: r.files.length })}</span>}
            {r.denied > 0 && (
              <span className="text-warning">{t('stor.denied', { n: r.denied })}</span>
            )}
            <span className="flex-1" />
            <Button
              size="sm"
              variant="danger"
              icon={<Trash2 size={16} />}
              disabled={removable.length === 0 || removing}
              busy={removing}
              onClick={() => void remove()}
            >
              {t('stor.removeSelected', { n: removable.length })}
            </Button>
          </div>
          {selected.length > removable.length && (
            <Note tone="warn">{t('stor.protectedSkipped')}</Note>
          )}
          <DataTable
            label={t('stor.found')}
            tableId="server.storage.found"
            rows={r.files}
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
            empty={<p className="p-4 text-sm text-muted-foreground">{t('stor.nothingFound')}</p>}
            className="min-h-64 flex-1"
          />
        </div>
      )}
    </div>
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
  const max = Math.max(1, ...rows.map((r) => r.size));
  return (
    <div className="flex flex-col gap-3 p-3">
      <div className="flex items-center gap-2">
        <HardDrive size={16} className="text-muted-foreground" aria-hidden />
        <span className="flex-1 text-sm">
          {caps.docker.serverVersion ? `Docker ${caps.docker.serverVersion}` : 'Docker'}
        </span>
        <IconButton
          label={t('caps.refresh')}
          icon={<RefreshCw size={16} className={cn(job.running && 'animate-spin')} />}
          onClick={load}
        />
      </div>
      {!caps.docker.daemon && (
        <Note tone="warn">{caps.docker.problem ?? t('stor.dockerDown')}</Note>
      )}
      {job.error && <ErrorLine text={job.error} />}
      {job.running && !job.result && <Skeleton className="h-24" />}
      {rows.length > 0 && (
        <table className="w-full text-xs tabular-nums">
          <thead className="text-left text-muted-foreground">
            <tr>
              <th className="py-1 pr-2 font-normal">{t('stor.dockerKind')}</th>
              <th className="py-1 pr-2 text-right font-normal">{t('stor.dockerCount')}</th>
              <th className="py-1 pr-2 text-right font-normal">{t('stor.size')}</th>
              <th className="py-1 pr-2 text-right font-normal">{t('stor.reclaimable')}</th>
              <th className="w-48 py-1 font-normal" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.kind} className="border-t border-border">
                <td className="py-1 pr-2">{r.kind}</td>
                <td className="py-1 pr-2 text-right">
                  {r.active} / {r.total}
                </td>
                <td className="py-1 pr-2 text-right">{bytes(r.size)}</td>
                <td className="py-1 pr-2 text-right">{bytes(r.reclaimable)}</td>
                <td className="py-1">
                  <div
                    className="relative h-2 overflow-hidden rounded-full bg-muted"
                    title={`${bytes(r.reclaimable)} / ${bytes(r.size)}`}
                  >
                    <div
                      className="absolute inset-y-0 left-0 rounded-full bg-chart-1"
                      style={{ width: `${(r.size / max) * 100}%` }}
                    />
                    <div
                      className="absolute inset-y-0 left-0 rounded-full bg-warning"
                      style={{ width: `${(r.reclaimable / max) * 100}%` }}
                    />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <Note>{t('stor.dockerNote')}</Note>
      {/* ── s7a: links ── the cleanup itself lives in Docker (with its confirmation) */}
      <div>
        <LinkButton
          tabId={tabId}
          sessionId={sessionId}
          label={t('links.dockerCleanup')}
          intent={{ section: 'docker', tab: 'cleanup' }}
        />
      </div>
      {/* ── end s7a ── */}
    </div>
  );
}
