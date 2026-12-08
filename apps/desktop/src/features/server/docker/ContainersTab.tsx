import { useEffect, useMemo, useState } from 'react';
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
  SudoInput,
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

/** How often container load is sampled while the list is shown. */
const STATS_EVERY_MS = 5000;

type Row = DockerContainer & { stats?: DockerStats };

type Dialog =
  | { kind: 'inspect'; c: DockerContainer }
  | { kind: 'env'; c: DockerContainer }
  | { kind: 'files'; c: DockerContainer }
  | null;

/** `docker stats` while the list is open; paused when it is off or nothing runs. */
function useStats(sessionId: string, sudo: SudoInput, on: boolean) {
  const [stats, setStats] = useState<DockerStats[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!on) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () => {
      dockerApi.stats(sessionId, sudo).then(
        (s) => {
          if (!live) return;
          setStats(s);
          setError(null);
          timer = setTimeout(poll, STATS_EVERY_MS);
        },
        (e: unknown) => {
          if (!live) return;
          setError(describeServerError(e));
          timer = setTimeout(poll, STATS_EVERY_MS * 3);
        },
      );
    };
    poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [sessionId, sudo, on]);
  return { stats: on ? stats : [], error: on ? error : null };
}

export function ContainersTab({
  sessionId,
  tabId,
  sudo,
  list,
  active,
}: {
  sessionId: string;
  tabId: string;
  sudo: SudoInput;
  list: Loaded<DockerContainer[]>;
  /** The list is on screen: load is sampled only then. */
  active: boolean;
}) {
  const [filter, setFilter] = useState('');
  const [liveStats, setLiveStats] = useState(true);
  const [selected, setSelected] = useState<string[]>([]);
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
      await runAction(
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
        onSelectionChange={(s) => setSelected(s)}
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
  sudo: SudoInput;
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
