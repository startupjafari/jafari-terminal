import { useCallback, useMemo, useState } from 'react';
import {
  Copy,
  FileSearch,
  FolderTree,
  KeyRound,
  Pause,
  Play,
  RefreshCw,
  RotateCw,
  ScrollText,
  Square,
  SquareTerminal,
  Trash2,
} from 'lucide-react';
import type {
  DockerContainer,
  DockerContainerAction,
  DockerStats,
  SudoChoice,
} from '@jafari-terminal/shared-types';

import type { CtxItem } from '../../../app/contextMenu';
import { Button, IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Input } from '../../../shared/ui/input';
import { ToggleSwitch } from '../../../shared/ui/toggle-switch';
import { DASH, duration, pct } from '../../metrics/format';
import { useLayout } from '../../../stores/layout';
import { toast } from '../../../stores/toasts';
import { openLogs } from '../logs/store';
// ── s7d ──
import { useMonitorInterval } from '../perf/intervals';
import { useServerPoll } from '../perf/useServerPoll';
// ── end s7d ──
import { dockerApi } from './api';
import { EnvDialog, FilesDialog } from './ContainerDialogs';
import { containerCan, shortId, stateTone, statsById, TONE_DOT, uptimeSecs } from './model';
import {
  copyText,
  describeServerError,
  LoadError,
  runAction,
  TextDialog,
  useLoad,
  type Loaded,
} from './shared';
// ── s7a: links ──
import { linkItem, usePending } from '../links/links';
import { dbDraftOf } from '../links/model';
// ── end s7a ──
// ── s7c: «save as runbook» ──
import { offerRunbookStep } from '../../automation/offer';
// ── end s7c ──

type Row = DockerContainer & { stats?: DockerStats };

type Dialog =
  | { kind: 'inspect'; c: DockerContainer }
  | { kind: 'env'; c: DockerContainer }
  | { kind: 'files'; c: DockerContainer }
  | null;

// ── s7d: on the shared scheduler, interval from Settings → Мониторинг ──
/** `docker stats` while the list is open; paused when it is off or nothing runs. */
function useStats(sessionId: string, sudo: SudoChoice, on: boolean) {
  const load = useCallback(() => dockerApi.stats(sessionId, sudo), [sessionId, sudo]);
  const every = useMonitorInterval('dockerStats');
  const { data, error } = useServerPoll(
    sessionId,
    'dockerStats',
    load,
    every,
    describeServerError,
    {
      enabled: on,
      // A failing `docker stats` (daemon busy) is asked three times slower.
      backoff: 3,
    },
  );
  return { stats: on ? (data ?? []) : [], error: on ? error : null };
}
// ── end s7d ──

export function ContainersTab({
  sessionId,
  tabId,
  sudo,
  list,
  active,
  // ── s7a: links ──
  focus,
  // ── end s7a ──
}: {
  sessionId: string;
  tabId: string;
  sudo: SudoChoice;
  list: Loaded<DockerContainer[]>;
  /** The list is on screen: load is sampled only then. */
  active: boolean;
  // ── s7a: links ──
  /** A container a link asked for (and live load). */
  focus?: ContainerFocus | null;
  // ── end s7a ──
}) {
  const [filter, setFilter] = useState('');
  const [liveStats, setLiveStats] = useState(true);
  const [selected, setSelected] = useState<string[]>([]);
  // ── s7a: links ──
  const [focused, setFocused] = useState<string | null>(null);
  const pick = usePending<DockerContainer, string>(
    list.data,
    (c, want) =>
      c.id === want ||
      c.name === want ||
      c.name === `/${want}` ||
      (want.length >= 12 && c.id.startsWith(want)),
    (c) => {
      setFilter('');
      setSelected([c.id]);
      setFocused(c.id);
    },
    (want) => t('links.notFound.container', { name: want }),
  );
  const [seen, setSeen] = useState(0);
  if (focus && focus.n !== seen) {
    // A new link (render-time update: the intent was already consumed).
    setSeen(focus.n);
    if (focus.stats) setLiveStats(true);
    if (focus.container) pick(focus.container);
  }
  // ── end s7a ──
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState(false);
  const containers = useMemo(() => list.data ?? [], [list.data]);
  const anyRunning = containers.some((c) => c.state === 'running');
  const { stats, error: statsError } = useStats(sessionId, sudo, active && liveStats && anyRunning);

  const rows = useMemo<Row[]>(() => {
    const byId = statsById(containers, stats);
    const q = filter.trim().toLowerCase();
    return containers
      .filter(
        (c) =>
          !q ||
          c.name.toLowerCase().includes(q) ||
          c.image.toLowerCase().includes(q) ||
          c.id.startsWith(q) ||
          (c.composeProject ?? '').toLowerCase().includes(q),
      )
      .map((c) => ({ ...c, stats: byId.get(c.id) }));
  }, [containers, stats, filter]);

  const chosen = rows.filter((r) => selected.includes(r.id));

  const act = async (action: DockerContainerAction, targets: DockerContainer[], done: string) => {
    if (!targets.length) return;
    setBusy(true);
    try {
      const ok = await runAction(
        (confirmed) =>
          dockerApi.containerAction(
            sessionId,
            action,
            targets.map((c) => c.id),
            sudo,
            confirmed,
          ),
        done,
      );
      // ── s7c: «save as runbook» (by name: ids change on recreate) ──
      if (ok && (action.type === 'start' || action.type === 'stop' || action.type === 'restart')) {
        offerRunbookStep({
          command: `docker.${action.type}`,
          fields: { containers: targets.map((c) => c.name) },
          sudo: sudo.mode !== 'none',
        });
      }
      // ── end s7c ──
      // A failed batch may still have done part of it: reload either way.
      list.reload();
    } finally {
      setBusy(false);
    }
  };

  const openTerminal = async (c: DockerContainer) => {
    try {
      await dockerApi.openTerminal(sessionId, c.id, sudo.mode !== 'none');
      useLayout.getState().setServerView(tabId, { section: 'terminal' });
    } catch (e) {
      toast.error(describeServerError(e));
    }
  };

  const showLogs = (c: DockerContainer) =>
    openLogs(tabId, sessionId, { type: 'container', id: c.id }, c.name);

  const menu = (targets: Row[]): CtxItem[] => {
    if (!targets.length) return [];
    const one = targets.length === 1 ? targets[0]! : null;
    const can = (k: keyof ReturnType<typeof containerCan>) =>
      targets.some((c) => containerCan(c)[k]);
    return [
      can('start') && {
        label: t('docker.c.start'),
        action: () => void act({ type: 'start' }, targets, t('docker.c.started')),
      },
      can('stop') && {
        label: t('docker.c.stop'),
        action: () => void act({ type: 'stop' }, targets, t('docker.c.stopped')),
      },
      can('restart') && {
        label: t('docker.c.restart'),
        action: () => void act({ type: 'restart' }, targets, t('docker.c.restarted')),
      },
      can('pause') && {
        label: t('docker.c.pause'),
        action: () => void act({ type: 'pause' }, targets, t('docker.c.paused')),
      },
      can('unpause') && {
        label: t('docker.c.unpause'),
        action: () => void act({ type: 'unpause' }, targets, t('docker.c.unpaused')),
      },
      can('stop') && {
        label: t('docker.c.kill'),
        action: () => void act({ type: 'kill' }, targets, t('docker.c.killed')),
      },
      'separator',
      one && { label: t('docker.c.logs'), action: () => showLogs(one) },
      one &&
        containerCan(one).exec && {
          label: t('docker.c.terminal'),
          action: () => void openTerminal(one),
        },
      one &&
        containerCan(one).exec && {
          label: t('docker.c.files'),
          action: () => setDialog({ kind: 'files', c: one }),
        },
      one && { label: t('docker.c.env'), action: () => setDialog({ kind: 'env', c: one }) },
      // ── s7a: links ── a database container → a prefilled connection (ТЗ §21)
      one &&
        dbDraftOf(one) &&
        linkItem(tabId, sessionId, { section: 'db', draft: dbDraftOf(one)! }, t('links.createDb')),
      // ── end s7a ──
      one && { label: t('docker.inspect'), action: () => setDialog({ kind: 'inspect', c: one }) },
      one && { label: t('docker.c.copyId'), action: () => void copyText(one.id) },
      'separator',
      {
        label: t('docker.c.remove'),
        action: () =>
          void act(
            { type: 'remove', force: targets.some((c) => !containerCan(c).start), volumes: false },
            targets,
            t('docker.c.removed'),
          ),
      },
      {
        label: t('docker.c.removeVolumes'),
        action: () =>
          void act(
            { type: 'remove', force: targets.some((c) => !containerCan(c).start), volumes: true },
            targets,
            t('docker.c.removed'),
          ),
      },
    ];
  };

  const columns = useMemo<DataTableColumn<Row>[]>(
    () => [
      {
        id: 'name',
        header: t('docker.c.name'),
        width: 220,
        grow: true,
        sortValue: (r) => r.name,
        cellTitle: (r) => r.status,
        cell: (r) => (
          <span className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden
              className={cn('size-2 shrink-0 rounded-full', TONE_DOT[stateTone(r.state, r.health)])}
            />
            <span className="truncate font-medium">{r.name}</span>
          </span>
        ),
      },
      {
        id: 'id',
        header: 'ID',
        width: 110,
        optional: true,
        selectable: true,
        className: 'font-mono text-xs',
        sortValue: (r) => r.id,
        cell: (r) => shortId(r.id),
      },
      {
        id: 'image',
        header: t('docker.c.image'),
        width: 200,
        sortValue: (r) => r.image,
        cellTitle: (r) => r.image,
        cell: (r) => <span className="truncate">{r.image}</span>,
      },
      {
        id: 'status',
        header: t('docker.c.status'),
        width: 160,
        sortValue: (r) => r.state,
        cellTitle: (r) => r.status,
        cell: (r) => <span className="truncate">{r.status}</span>,
      },
      {
        id: 'health',
        header: t('docker.c.health'),
        width: 100,
        optional: true,
        sortValue: (r) => r.health ?? '',
        cell: (r) =>
          r.health ? (
            <span
              className={cn(
                r.health === 'unhealthy' && 'text-destructive',
                r.health === 'healthy' && 'text-success dark:text-chart-3',
              )}
            >
              {healthLabel(r.health)}
            </span>
          ) : (
            DASH
          ),
      },
      {
        id: 'uptime',
        header: t('docker.c.uptime'),
        width: 100,
        align: 'end',
        optional: true,
        descFirst: true,
        sortValue: (r) => uptimeSecs(r.startedAt) ?? -1,
        cell: (r) => duration(uptimeSecs(r.startedAt)),
      },
      {
        id: 'cpu',
        header: 'CPU',
        width: 70,
        align: 'end',
        optional: true,
        descFirst: true,
        sortValue: (r) => r.stats?.cpuPercent ?? -1,
        cell: (r) => (r.stats ? pct(r.stats.cpuPercent) : DASH),
      },
      {
        id: 'mem',
        header: t('docker.c.mem'),
        width: 170,
        align: 'end',
        optional: true,
        descFirst: true,
        sortValue: (r) => r.stats?.memPercent ?? -1,
        cellTitle: (r) => r.stats?.memUsage,
        cell: (r) => (r.stats ? `${r.stats.memUsage} (${pct(r.stats.memPercent)})` : DASH),
      },
      {
        id: 'net',
        header: t('docker.c.netIo'),
        width: 150,
        align: 'end',
        optional: true,
        cell: (r) => r.stats?.netIo || DASH,
      },
      {
        id: 'block',
        header: t('docker.c.blockIo'),
        width: 150,
        align: 'end',
        optional: true,
        defaultHidden: true,
        cell: (r) => r.stats?.blockIo || DASH,
      },
      {
        id: 'ports',
        header: t('docker.c.ports'),
        width: 200,
        optional: true,
        cellTitle: (r) => r.ports,
        selectable: true,
        cell: (r) => <span className="truncate">{r.ports || DASH}</span>,
      },
      {
        id: 'restart',
        header: t('docker.c.restartPolicy'),
        width: 110,
        optional: true,
        sortValue: (r) => r.restartPolicy,
        cell: (r) => r.restartPolicy || DASH,
      },
      {
        id: 'compose',
        header: t('docker.c.compose'),
        width: 140,
        optional: true,
        sortValue: (r) => r.composeProject ?? '',
        cellTitle: (r) => r.composeService ?? undefined,
        cell: (r) =>
          r.composeProject
            ? `${r.composeProject}${r.composeService ? ` / ${r.composeService}` : ''}`
            : DASH,
      },
    ],
    [],
  );

  if (list.error && !list.data) {
    return <LoadError error={list.error} onRetry={list.reload} sessionId={sessionId} />;
  }

  const can = (k: keyof ReturnType<typeof containerCan>) => chosen.some((c) => containerCan(c)[k]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <Input
          size="sm"
          className="w-56"
          type="search"
          aria-label={t('docker.filter')}
          placeholder={t('docker.filter')}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <div className="flex items-center gap-1" role="toolbar" aria-label={t('docker.c.actions')}>
          <IconButton
            label={t('docker.c.start')}
            icon={<Play size={16} />}
            disabled={busy || !can('start')}
            onClick={() => void act({ type: 'start' }, chosen, t('docker.c.started'))}
          />
          <IconButton
            label={t('docker.c.stop')}
            icon={<Square size={16} />}
            disabled={busy || !can('stop')}
            onClick={() => void act({ type: 'stop' }, chosen, t('docker.c.stopped'))}
          />
          <IconButton
            label={t('docker.c.restart')}
            icon={<RotateCw size={16} />}
            disabled={busy || !can('restart')}
            onClick={() => void act({ type: 'restart' }, chosen, t('docker.c.restarted'))}
          />
          <IconButton
            label={can('unpause') ? t('docker.c.unpause') : t('docker.c.pause')}
            icon={<Pause size={16} />}
            disabled={busy || !(can('pause') || can('unpause'))}
            onClick={() =>
              can('unpause')
                ? void act({ type: 'unpause' }, chosen, t('docker.c.unpaused'))
                : void act({ type: 'pause' }, chosen, t('docker.c.paused'))
            }
          />
          <IconButton
            label={t('docker.c.remove')}
            icon={<Trash2 size={16} />}
            disabled={busy || !chosen.length}
            onClick={() =>
              void act(
                {
                  type: 'remove',
                  force: chosen.some((c) => !containerCan(c).start),
                  volumes: false,
                },
                chosen,
                t('docker.c.removed'),
              )
            }
          />
          <span className="mx-1 h-5 w-px bg-border" aria-hidden />
          <IconButton
            label={t('docker.c.logs')}
            icon={<ScrollText size={16} />}
            disabled={chosen.length !== 1}
            onClick={() => chosen[0] && showLogs(chosen[0])}
          />
          <IconButton
            label={t('docker.c.terminal')}
            icon={<SquareTerminal size={16} />}
            disabled={chosen.length !== 1 || !containerCan(chosen[0]!).exec}
            onClick={() => chosen[0] && void openTerminal(chosen[0])}
          />
          <IconButton
            label={t('docker.c.files')}
            icon={<FolderTree size={16} />}
            disabled={chosen.length !== 1 || !containerCan(chosen[0]!).exec}
            onClick={() => chosen[0] && setDialog({ kind: 'files', c: chosen[0] })}
          />
          <IconButton
            label={t('docker.c.env')}
            icon={<KeyRound size={16} />}
            disabled={chosen.length !== 1}
            onClick={() => chosen[0] && setDialog({ kind: 'env', c: chosen[0] })}
          />
          <IconButton
            label={t('docker.inspect')}
            icon={<FileSearch size={16} />}
            disabled={chosen.length !== 1}
            onClick={() => chosen[0] && setDialog({ kind: 'inspect', c: chosen[0] })}
          />
          <IconButton
            label={t('docker.c.copyId')}
            icon={<Copy size={16} />}
            disabled={chosen.length !== 1}
            onClick={() => chosen[0] && void copyText(chosen[0].id)}
          />
        </div>
        <div className="ml-auto flex items-center gap-3">
          {statsError && (
            <span className="max-w-64 truncate text-caption text-destructive" title={statsError}>
              {t('docker.c.statsFailed')}
            </span>
          )}
          <label className="flex items-center gap-2 text-caption text-muted-foreground">
            <ToggleSwitch checked={liveStats} onChange={setLiveStats} />
            {t('docker.c.liveStats')}
          </label>
          <Button
            size="sm"
            icon={<RefreshCw size={16} className={list.loading ? 'animate-spin' : undefined} />}
            onClick={list.reload}
          >
            {t('caps.refresh')}
          </Button>
        </div>
      </div>
      <DataTable<Row>
        className="min-h-0 flex-1"
        label={t('docker.tab.containers')}
        tableId="docker.containers"
        rows={rows}
        columns={columns}
        getRowId={(r) => r.id}
        selected={selected}
        // ── s7a: links ──
        focused={focused}
        onSelectionChange={(s, f) => {
          setSelected(s);
          setFocused(f);
        }}
        // ── end s7a ──
        onActivate={(r) => r[0] && setDialog({ kind: 'inspect', c: r[0] })}
        contextMenu={menu}
        typeahead={(r) => r.name}
        defaultSort={{ column: 'name', direction: 'asc' }}
        empty={
          <p className="p-4 text-sm text-muted-foreground">
            {list.loading ? t('live.loading') : t('docker.c.none')}
          </p>
        }
      />
      {dialog?.kind === 'inspect' && (
        <InspectDialog
          sessionId={sessionId}
          sudo={sudo}
          kind="container"
          name={dialog.c.id}
          title={dialog.c.name}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'env' && (
        <EnvDialog sessionId={sessionId} sudo={sudo} c={dialog.c} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'files' && (
        <FilesDialog
          sessionId={sessionId}
          sudo={sudo}
          source={{ kind: 'container', name: dialog.c.id, title: dialog.c.name }}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

function healthLabel(h: string): string {
  if (h === 'healthy') return t('docker.health.healthy');
  if (h === 'unhealthy') return t('docker.health.unhealthy');
  if (h === 'starting') return t('docker.health.starting');
  return h;
}

/** `docker inspect` of any object (secrets in the environment masked by the core). */
export function InspectDialog({
  sessionId,
  sudo,
  kind,
  name,
  title,
  onClose,
}: {
  sessionId: string;
  sudo: SudoChoice;
  kind: 'container' | 'image' | 'volume' | 'network';
  name: string;
  title: string;
  onClose: () => void;
}) {
  const r = useLoad(sessionId, `inspect:${kind}:${name}`, () =>
    dockerApi.inspect(sessionId, kind, name, sudo),
  );
  return (
    <TextDialog
      title={`${t('docker.inspect')}: ${title}`}
      description={t('docker.inspectHint')}
      text={r.data}
      loading={r.loading}
      error={r.error}
      onClose={onClose}
    />
  );
}

// ── s7a: links ──
/** What a link asked the list to show (`n` tells two equal links apart). */
export interface ContainerFocus {
  n: number;
  container: string | null;
  stats: boolean;
}
// ── end s7a ──
