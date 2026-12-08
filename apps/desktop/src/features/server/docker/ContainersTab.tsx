import { useCallback, useMemo, useState } from 'react';
import {
  Activity,
  Container as ContainerIcon,
  Copy,
  FileSearch,
  FolderTree,
  KeyRound,
  ListTree,
  PanelRight,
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
import { IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn, type RowGroup } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { EmptyState } from '../../../shared/ui/empty-state';
import { SearchInput } from '../../../shared/ui/search-input';
import { SplitPane } from '../../../shared/ui/split-pane';
import { StatusIndicator } from '../../../shared/ui/status-indicator';
import {
  Toolbar,
  ToolbarActions,
  ToolbarGroup,
  type ToolbarAction,
} from '../../../shared/ui/toolbar';
import { UsageBar } from '../../../shared/ui/usage-bar';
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
import {
  containerCan,
  containerStatus,
  healthStatus,
  shortId,
  statsById,
  uptimeSecs,
} from './model';
import {
  copyText,
  describeServerError,
  DetailsHeading,
  DetailsPanel,
  Fact,
  Facts,
  LoadError,
  nameList,
  runAction,
  TextDialog,
  useLoad,
  useViewFlag,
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

/** Rows of one Compose project under one header (stable: outside the component). */
const byProject = (r: Row): RowGroup<string> | null =>
  r.composeProject
    ? { id: r.composeProject, label: t('ui3.docker.c.group', { project: r.composeProject }) }
    : null;

/** «41MiB / 1GiB» → «41MiB»: the used part, for a compact cell. */
const memUsed = (s: DockerStats | undefined) => s?.memUsage.split('/')[0]?.trim() || undefined;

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
  const [grouped, setGrouped] = useViewFlag('containers.group', false);
  const [details, setDetails] = useViewFlag('containers.details', true);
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
    return containers.map((c) => ({ ...c, stats: byId.get(c.id) }));
  }, [containers, stats]);

  const chosen = rows.filter((r) => selected.includes(r.id));
  const one = chosen.length === 1 ? chosen[0]! : null;

  const act = async (action: DockerContainerAction, targets: DockerContainer[], done: string) => {
    if (!targets.length) return;
    setBusy(true);
    try {
      const names = targets.map((c) => c.name.replace(/^\//, ''));
      const ok = await runAction(
        (confirmed) =>
          // By name: the confirmation then names the containers, not 64-hex ids
          // (the core checks each operand; names are unique per daemon).
          dockerApi.containerAction(sessionId, action, names, sudo, confirmed),
        done,
        actionNotes(action, targets),
      );
      // ── s7c: «save as runbook» (by name: ids change on recreate) ──
      if (ok && (action.type === 'start' || action.type === 'stop' || action.type === 'restart')) {
        offerRunbookStep({
          command: `docker.${action.type}`,
          fields: { containers: names },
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

  const remove = (targets: DockerContainer[], volumes: boolean) =>
    act(
      { type: 'remove', force: targets.some((c) => !containerCan(c).start), volumes },
      targets,
      t('docker.c.removed'),
    );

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
      { label: t('docker.c.remove'), action: () => void remove(targets, false) },
      { label: t('docker.c.removeVolumes'), action: () => void remove(targets, true) },
    ];
  };

  const columns = useMemo<DataTableColumn<Row>[]>(
    () => [
      {
        id: 'name',
        header: t('docker.c.name'),
        width: 200,
        grow: 1,
        maxWidth: 360,
        pinned: true,
        sortValue: (r) => r.name,
        cell: (r) => <span className="truncate font-medium">{r.name}</span>,
      },
      {
        id: 'status',
        header: t('docker.c.status'),
        width: 170,
        grow: 0.3,
        maxWidth: 260,
        sortValue: (r) => r.state,
        filterValue: (r) => `${r.state} ${r.status}`,
        cellTitle: (r) => r.status,
        cell: (r) => (
          <StatusIndicator
            status={containerStatus(r.state, r.health)}
            label={<span className="truncate">{r.status}</span>}
            className="min-w-0"
          />
        ),
      },
      {
        id: 'health',
        header: t('docker.c.health'),
        width: 110,
        optional: true,
        sortValue: (r) => r.health ?? '',
        cell: (r) => {
          const s = healthStatus(r.health);
          return s ? <StatusIndicator status={s} label={healthLabel(r.health!)} tone /> : DASH;
        },
      },
      {
        id: 'image',
        header: t('docker.c.image'),
        width: 200,
        grow: 0.5,
        maxWidth: 340,
        sortValue: (r) => r.image,
        cell: (r) => <span className="truncate">{r.image}</span>,
      },
      {
        id: 'uptime',
        header: t('docker.c.uptime'),
        width: 96,
        align: 'end',
        optional: true,
        descFirst: true,
        sortValue: (r) => uptimeSecs(r.startedAt) ?? -1,
        cell: (r) => duration(uptimeSecs(r.startedAt)),
      },
      {
        id: 'cpu',
        header: 'CPU',
        width: 68,
        align: 'end',
        optional: true,
        descFirst: true,
        sortValue: (r) => r.stats?.cpuPercent ?? -1,
        // A missing sample is «—», never «0 %».
        cell: (r) => pct(r.stats?.cpuPercent),
      },
      {
        id: 'mem',
        header: t('docker.c.mem'),
        width: 150,
        optional: true,
        descFirst: true,
        sortValue: (r) => r.stats?.memPercent ?? -1,
        cellTitle: (r) => r.stats?.memUsage,
        cell: (r) =>
          r.stats ? (
            <UsageBar
              variant="inline"
              label={t('docker.c.mem')}
              value={r.stats.memPercent === null ? null : r.stats.memPercent / 100}
              valueText={
                r.stats.memPercent === null
                  ? undefined
                  : `${memUsed(r.stats) ?? ''} · ${pct(r.stats.memPercent)}`
              }
              showValue
              className="w-full"
            />
          ) : (
            DASH
          ),
      },
      {
        id: 'net',
        header: t('docker.c.netIo'),
        width: 140,
        align: 'end',
        optional: true,
        cell: (r) => r.stats?.netIo || DASH,
      },
      {
        id: 'ports',
        header: t('docker.c.ports'),
        width: 180,
        grow: 0.3,
        maxWidth: 320,
        optional: true,
        selectable: true,
        filterValue: (r) => r.ports,
        cell: (r) => <span className="truncate">{r.ports || DASH}</span>,
      },
      {
        id: 'compose',
        header: t('docker.c.compose'),
        width: 140,
        optional: true,
        sortValue: (r) => r.composeProject ?? '',
        filterValue: (r) => `${r.composeProject ?? ''} ${r.composeService ?? ''}`,
        cell: (r) =>
          r.composeProject
            ? `${r.composeProject}${r.composeService ? ` / ${r.composeService}` : ''}`
            : DASH,
      },
      // Secondary: hidden until picked in the header's menu (and in the details panel).
      {
        id: 'id',
        header: 'ID',
        width: 110,
        optional: true,
        defaultHidden: true,
        selectable: true,
        className: 'font-mono text-mono',
        sortValue: (r) => r.id,
        cellTitle: (r) => r.id,
        cell: (r) => shortId(r.id),
      },
      {
        id: 'block',
        header: t('docker.c.blockIo'),
        width: 140,
        align: 'end',
        optional: true,
        defaultHidden: true,
        cell: (r) => r.stats?.blockIo || DASH,
      },
      {
        id: 'restart',
        header: t('docker.c.restartPolicy'),
        width: 110,
        optional: true,
        defaultHidden: true,
        sortValue: (r) => r.restartPolicy,
        cell: (r) => r.restartPolicy || DASH,
      },
      {
        id: 'command',
        header: t('ui3.docker.c.command'),
        width: 200,
        optional: true,
        defaultHidden: true,
        className: 'font-mono text-mono',
        sortValue: (r) => r.command,
        cell: (r) => <span className="truncate">{r.command || DASH}</span>,
      },
      {
        id: 'networks',
        header: t('docker.tab.networks'),
        width: 160,
        optional: true,
        defaultHidden: true,
        filterValue: (r) => r.networks.join(' '),
        cell: (r) => <span className="truncate">{r.networks.join(', ') || DASH}</span>,
      },
      {
        id: 'created',
        header: t('ui3.docker.c.created'),
        width: 170,
        optional: true,
        defaultHidden: true,
        descFirst: true,
        sortValue: (r) => r.createdAt,
        cell: (r) => r.createdAt || DASH,
      },
    ],
    [],
  );

  if (list.error && !list.data) {
    return <LoadError error={list.error} onRetry={list.reload} sessionId={sessionId} />;
  }

  const can = (k: keyof ReturnType<typeof containerCan>) => chosen.some((c) => containerCan(c)[k]);
  const resume = can('unpause');
  const actions: ToolbarAction[] = [
    {
      id: 'start',
      label: t('docker.c.start'),
      icon: <Play />,
      iconOnly: true,
      disabled: busy || !can('start'),
      onSelect: () => void act({ type: 'start' }, chosen, t('docker.c.started')),
    },
    {
      id: 'stop',
      label: t('docker.c.stop'),
      icon: <Square />,
      iconOnly: true,
      disabled: busy || !can('stop'),
      onSelect: () => void act({ type: 'stop' }, chosen, t('docker.c.stopped')),
    },
    {
      id: 'restart',
      label: t('docker.c.restart'),
      icon: <RotateCw />,
      iconOnly: true,
      disabled: busy || !can('restart'),
      onSelect: () => void act({ type: 'restart' }, chosen, t('docker.c.restarted')),
    },
    {
      id: 'pause',
      label: resume ? t('docker.c.unpause') : t('docker.c.pause'),
      icon: resume ? <Play /> : <Pause />,
      iconOnly: true,
      disabled: busy || !(can('pause') || resume),
      onSelect: () =>
        resume
          ? void act({ type: 'unpause' }, chosen, t('docker.c.unpaused'))
          : void act({ type: 'pause' }, chosen, t('docker.c.paused')),
    },
    {
      id: 'remove',
      label: t('docker.c.remove'),
      icon: <Trash2 />,
      iconOnly: true,
      variant: 'danger',
      disabled: busy || !chosen.length,
      onSelect: () => void remove(chosen, false),
    },
    {
      id: 'logs',
      label: t('docker.c.logs'),
      icon: <ScrollText />,
      iconOnly: true,
      separatorBefore: true,
      disabled: !one,
      onSelect: () => one && showLogs(one),
    },
    {
      id: 'exec',
      label: t('docker.c.terminal'),
      icon: <SquareTerminal />,
      iconOnly: true,
      disabled: !one || !containerCan(one).exec,
      onSelect: () => one && void openTerminal(one),
    },
    {
      id: 'files',
      label: t('docker.c.files'),
      icon: <FolderTree />,
      iconOnly: true,
      disabled: !one || !containerCan(one).exec,
      onSelect: () => one && setDialog({ kind: 'files', c: one }),
    },
    {
      id: 'env',
      label: t('docker.c.env'),
      icon: <KeyRound />,
      iconOnly: true,
      disabled: !one,
      onSelect: () => one && setDialog({ kind: 'env', c: one }),
    },
    {
      id: 'inspect',
      label: t('docker.inspect'),
      icon: <FileSearch />,
      iconOnly: true,
      disabled: !one,
      onSelect: () => one && setDialog({ kind: 'inspect', c: one }),
    },
    {
      id: 'copy',
      label: t('docker.c.copyId'),
      icon: <Copy />,
      iconOnly: true,
      disabled: !one,
      onSelect: () => one && void copyText(one.id),
    },
  ];

  const table = (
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
      onDelete={(r) => void remove(r, false)}
      contextMenu={menu}
      typeahead={(r) => r.name}
      defaultSort={{ column: 'name', direction: 'asc' }}
      filterText={filter}
      groupBy={grouped ? byProject : undefined}
      loading={list.loading}
      error={list.error ? describeServerError(list.error) : null}
      onRetry={list.reload}
      empty={
        <EmptyState
          icon={<ContainerIcon />}
          title={filter ? t('ui3.docker.noMatch') : t('docker.c.none')}
        />
      }
    />
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Toolbar label={t('docker.c.actions')}>
        <SearchInput
          size="sm"
          className="w-56 shrink-0"
          aria-label={t('docker.filter')}
          placeholder={t('ui3.docker.c.filter')}
          value={filter}
          onValueChange={setFilter}
        />
        <ToolbarActions actions={actions} />
        <ToolbarGroup className="flex shrink-0 items-center gap-1">
          {statsError && (
            <span
              role="status"
              className="max-w-48 truncate text-caption text-destructive"
              title={statsError}
            >
              {t('docker.c.statsFailed')}
            </span>
          )}
          <IconButton
            label={t('ui3.docker.c.liveStats')}
            icon={<Activity />}
            pressed={liveStats}
            onClick={() => setLiveStats(!liveStats)}
          />
          <IconButton
            label={t('ui3.docker.groupCompose')}
            icon={<ListTree />}
            pressed={grouped}
            onClick={() => setGrouped(!grouped)}
          />
          <IconButton
            label={t('ui3.docker.detailsPanel')}
            icon={<PanelRight />}
            pressed={details}
            onClick={() => setDetails(!details)}
          />
          <IconButton
            label={t('caps.refresh')}
            icon={<RefreshCw className={list.loading ? 'animate-spin' : undefined} />}
            onClick={list.reload}
          />
        </ToolbarGroup>
      </Toolbar>
      {details ? (
        <SplitPane
          direction="horizontal"
          id="docker.containers.details"
          primary="second"
          defaultSize={320}
          minSize={240}
          minOtherSize={360}
          label={t('ui3.docker.detailsPanel')}
          className="min-h-0 flex-1"
          firstClassName="flex flex-col"
          secondClassName="flex flex-col"
        >
          {table}
          {one ? (
            <ContainerDetails
              c={one}
              liveStats={liveStats}
              statsError={statsError}
              onLogs={() => showLogs(one)}
              onTerminal={() => void openTerminal(one)}
              onInspect={() => setDialog({ kind: 'inspect', c: one })}
            />
          ) : (
            <div className="flex min-h-0 flex-1 flex-col border-l border-border bg-card">
              <EmptyState
                icon={<PanelRight />}
                title={
                  chosen.length > 1
                    ? t('ui3.docker.c.many', { n: chosen.length })
                    : t('ui3.docker.c.pick')
                }
              />
            </div>
          )}
        </SplitPane>
      ) : (
        table
      )}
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

/** What an action will do, in words, for the confirmation (ТЗ §15, §38). */
export function actionNotes(action: DockerContainerAction, targets: DockerContainer[]): string[] {
  const names = nameList(targets.map((c) => c.name));
  switch (action.type) {
    case 'stop':
      return [t('ui3.docker.c.note.stop', { names })];
    case 'restart':
      return [t('ui3.docker.c.note.restart', { names })];
    case 'pause':
      return [t('ui3.docker.c.note.pause', { names })];
    case 'kill':
      return [t('ui3.docker.c.note.kill', { names })];
    case 'remove': {
      const notes = [t('ui3.docker.c.note.remove', { names })];
      if (action.force) notes.push(t('ui3.docker.c.note.removeForce'));
      if (action.volumes) notes.push(t('ui3.docker.c.note.removeVolumes'));
      return notes;
    }
    default:
      return [];
  }
}

/** The selected container: its facts and live load, «—» with the reason when unknown. */
function ContainerDetails({
  c,
  liveStats,
  statsError,
  onLogs,
  onTerminal,
  onInspect,
}: {
  c: Row;
  liveStats: boolean;
  statsError: string | null;
  onLogs: () => void;
  onTerminal: () => void;
  onInspect: () => void;
}) {
  const s = c.stats;
  const health = healthStatus(c.health);
  // Why there is no load to show (never a silent zero).
  const noStats = s
    ? null
    : c.state !== 'running'
      ? t('ui3.docker.c.noStats.notRunning')
      : !liveStats
        ? t('ui3.docker.c.noStats.off')
        : statsError
          ? t('docker.c.statsFailed')
          : t('ui3.docker.c.noStats.waiting');
  return (
    <DetailsPanel
      title={c.name}
      actions={
        <>
          <IconButton label={t('docker.c.logs')} icon={<ScrollText />} onClick={onLogs} />
          <IconButton
            label={t('docker.c.terminal')}
            icon={<SquareTerminal />}
            disabled={!containerCan(c).exec}
            onClick={onTerminal}
          />
          <IconButton label={t('docker.inspect')} icon={<FileSearch />} onClick={onInspect} />
        </>
      }
      status={
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <StatusIndicator status={containerStatus(c.state, c.health)} label={c.status} />
          {health && <StatusIndicator status={health} label={healthLabel(c.health!)} tone />}
        </div>
      }
    >
      <section className="flex flex-col gap-2">
        <DetailsHeading>{t('ui3.docker.c.load')}</DetailsHeading>
        {noStats ? (
          <p className="text-caption text-muted-foreground">
            {DASH} {noStats}
          </p>
        ) : (
          <Facts>
            <Fact label="CPU">{pct(s!.cpuPercent)}</Fact>
            <Fact label={t('docker.c.mem')}>
              <UsageBar
                label={t('docker.c.mem')}
                value={s!.memPercent === null ? null : s!.memPercent / 100}
                valueText={s!.memUsage || undefined}
                showValue
              />
            </Fact>
            <Fact label={t('docker.c.netIo')}>{s!.netIo}</Fact>
            <Fact label={t('docker.c.blockIo')}>{s!.blockIo}</Fact>
            <Fact label="PIDs">{s!.pids === null ? null : String(s!.pids)}</Fact>
          </Facts>
        )}
      </section>
      <section className="flex flex-col gap-2">
        <DetailsHeading>{t('ui3.docker.details')}</DetailsHeading>
        <Facts>
          <Fact label="ID" mono>
            {shortId(c.id)}
          </Fact>
          <Fact label={t('docker.c.image')}>{c.image}</Fact>
          <Fact label={t('ui3.docker.c.imageId')} mono>
            {c.imageId ? shortId(c.imageId) : null}
          </Fact>
          <Fact label={t('ui3.docker.c.command')} mono>
            {c.command}
          </Fact>
          <Fact label={t('ui3.docker.c.created')}>{c.createdAt}</Fact>
          <Fact label={t('docker.c.uptime')}>
            {c.startedAt === null ? null : duration(uptimeSecs(c.startedAt))}
          </Fact>
          <Fact label={t('docker.c.restartPolicy')}>{c.restartPolicy}</Fact>
          <Fact label={t('docker.c.ports')}>{c.ports}</Fact>
          <Fact label={t('docker.tab.networks')}>{c.networks.join(', ')}</Fact>
          <Fact label={t('ui3.docker.c.mounts')}>
            {c.mounts.length ? (
              <ul className="flex flex-col gap-0.5">
                {c.mounts.map((m) => (
                  <li key={m} className="font-mono text-mono break-all">
                    {m}
                  </li>
                ))}
              </ul>
            ) : null}
          </Fact>
          <Fact label={t('docker.c.compose')}>
            {c.composeProject
              ? `${c.composeProject}${c.composeService ? ` / ${c.composeService}` : ''}`
              : null}
          </Fact>
        </Facts>
      </section>
    </DetailsPanel>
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
