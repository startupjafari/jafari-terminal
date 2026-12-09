import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  CircleX,
  Cpu,
  Gauge,
  List,
  ListTree,
  OctagonX,
  RefreshCw,
  Send,
  ShieldCheck,
} from 'lucide-react';
import type {
  ProcessDetail,
  ProcessRow,
  ProcessSignal,
  ProcessTable,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { Dialog, DialogActions } from '../../../components/Dialog';
import { Field, TextInput } from '../../../components/Field';
import { MenuButton, type MenuEntry } from '../../../components/Menu';
import type { CtxItem } from '../../../app/contextMenu';
import { t, type MessageKey } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { buttonVariants } from '../../../shared/ui/button';
import { ControlSizeProvider } from '../../../shared/ui/control-size-context';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { SearchInput } from '../../../shared/ui/search-input';
import { DetailsSkeleton, TableSkeleton } from '../../../shared/ui/skeletons';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import {
  Toolbar,
  ToolbarActions,
  ToolbarGroup,
  ToolbarSeparator,
  ToolbarSpacer,
  type ToolbarAction,
} from '../../../shared/ui/toolbar';
import { bytes, DASH, duration } from '../../metrics/format';
import type { SectionViewProps } from '../sections';
import { systemApi } from './api';
import {
  cpuPercents,
  cpuTime,
  cpuTimeSecs,
  elapsedSecs,
  filterRows,
  STATE_FILTERS,
  STATE_KEYS,
  toTree,
  usersOf,
  type TreeRow,
} from './processes';
import { SudoSwitch, useCaps, useConnected, useLoad, usePoll, useSystemRunner } from './runner';
import { Counters, dateTime, DetailsSplit, ErrorLine, Facts, Note, NotConnected } from './ui';
// ── s7d ──
import { useMonitorInterval } from '../perf/intervals';
import { ConnTable, FdTable } from './procTables';
// ── end s7d ──
// ── s7a: links ──
import { FolderOpen, SquareTerminal } from 'lucide-react';
import { LinkButton } from '../links/LinkButton';
import { useIntent, usePending } from '../links/links';
import { containerOfCgroup, dirOf, portOf } from '../links/model';
// ── end s7a ──

// ── s7d: the default comes from Settings → Мониторинг ──
/** Offered besides the configured interval; `pause` — manual refresh only. */
const INTERVALS = ['2000', '5000', '10000'] as const;
type Interval = string;

function intervalChoices(configuredMs: number): string[] {
  const all = new Set<number>([configuredMs, ...INTERVALS.map(Number)]);
  return [...[...all].sort((a, b) => a - b).map(String), 'pause'];
}
// ── end s7d ──

const SIGNALS: ProcessSignal[] = ['hup', 'int', 'quit', 'usr1', 'usr2', 'stop', 'cont'];

/** Default width of the details pane, px (the user's size is remembered). */
const DETAILS_W = 420;

/**
 * Process Manager (ТЗ §9, UI v3 §23), like htop: the whole table with CPU and memory
 * refreshed live (selection and scroll survive a refresh: rows keep their PID ids),
 * search, user / state / kernel-thread filters, sorting, a flat list or a tree by PPID,
 * details beside it (working directory, open files, connections), renice and signals —
 * every one through the engine with its confirmation.
 */
export default function ProcessesSection({ sessionId, tabId, compact }: SectionViewProps) {
  const caps = useCaps(sessionId);
  const connected = useConnected(sessionId);
  const runner = useSystemRunner(sessionId);
  // ── s7d ──
  const configured = useMonitorInterval('processes');
  const [picked, setIntervalMs] = useState<Interval | null>(null);
  const interval = picked ?? String(configured);
  const load = useCallback(() => systemApi.processes(sessionId), [sessionId]);
  const { data, error, loading, refresh } = usePoll(
    sessionId,
    load,
    interval === 'pause' ? null : Number(interval),
    'processes',
  );
  // ── end s7d ──
  const prev = useRef<ProcessTable | null>(null);
  const [cpu, setCpu] = useState<Map<number, number>>(new Map());
  const [query, setQuery] = useState('');
  const [user, setUser] = useState('');
  const [state, setState] = useState('');
  const [kernel, setKernel] = useState(false);
  const [tree, setTree] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [focused, setFocused] = useState<string | null>(null);
  const [renice, setRenice] = useState<ProcessRow | null>(null);

  useEffect(() => {
    if (!data || prev.current === data) return;
    setCpu(cpuPercents(prev.current, data));
    prev.current = data;
  }, [data]);

  const all = useMemo(() => data?.processes ?? [], [data]);
  const users = useMemo(() => usersOf(all), [all]);
  const filtered = useMemo(
    () => filterRows(all, { query, user, kernel, state }),
    [all, query, user, kernel, state],
  );
  const rows: TreeRow[] = useMemo(
    () => (tree ? toTree(filtered) : filtered.map((row) => ({ row, depth: 0 }))),
    [filtered, tree],
  );
  const columns = useColumns(
    tree,
    cpu,
    data?.memTotal ?? null,
    data?.at ?? null,
    data?.hz ?? null,
    compact ?? false,
  );
  const byPid = useMemo(() => new Map(all.map((p) => [String(p.pid), p])), [all]);
  const targets = selected.map((id) => byPid.get(id)).filter((p): p is ProcessRow => !!p);
  const one = targets.length === 1 ? targets[0]! : null;

  // ── s7a: links ──
  // A PID from another section (a port, a service, the overview), or «the
  // process causing the load»: the busiest one once two samples gave rates.
  const show = (pid: number) => {
    setSelected([String(pid)]);
    setFocused(String(pid));
  };
  const pickPid = usePending<ProcessRow, number>(
    data?.processes,
    (p, pid) => p.pid === pid,
    (p) => show(p.pid),
    (pid) => t('links.notFound.process', { pid }),
  );
  const busiest = useMemo(() => {
    if (!data) return null;
    return {
      cpu:
        cpu.size > 0
          ? [...data.processes].sort((a, b) => (cpu.get(b.pid) ?? 0) - (cpu.get(a.pid) ?? 0))
          : null,
      memory: [...data.processes].sort((a, b) => (b.rssBytes ?? 0) - (a.rssBytes ?? 0)),
    };
  }, [data, cpu]);
  const pickCpu = usePending<ProcessRow, true>(
    busiest?.cpu,
    () => true,
    (p) => show(p.pid),
  );
  const pickMem = usePending<ProcessRow, true>(
    busiest?.memory,
    () => true,
    (p) => show(p.pid),
  );
  useIntent(tabId, 'processes', (i) => {
    if (i.pid === undefined && !i.sort) return;
    setQuery('');
    setUser('');
    setState('');
    if (i.pid !== undefined) {
      setKernel(true);
      pickPid(i.pid);
    } else if (i.sort === 'cpu') pickCpu(true);
    else pickMem(true);
  });
  // ── end s7a ──

  if (!connected && !data) return <NotConnected />;

  const send = (signal: ProcessSignal, rows: ProcessRow[]) => {
    if (rows.length === 0) return;
    const names = rows.map((r) => `${r.name} (${r.pid})`).join(', ');
    void runner
      .act(
        (sudo, confirmed) =>
          systemApi.signal(
            sessionId,
            rows.map((r) => r.pid),
            signal,
            sudo,
            confirmed,
          ),
        t('proc.signalSent', { signal: signal.toUpperCase(), names }),
      )
      .then((ok) => ok && refresh());
  };

  const signalLabel = (s: ProcessSignal) =>
    `${s.toUpperCase()} — ${t(`proc.sig.${s}` as MessageKey)}`;
  const signalMenu = (): MenuEntry[] => [
    { heading: t('proc.signals') },
    ...SIGNALS.map((s) => ({ label: signalLabel(s), onSelect: () => send(s, targets) })),
  ];

  /** The row menu: the same actions as the bar, for the rows right-clicked. */
  const menu = (sel: TreeRow[]): CtxItem[] => {
    const rs = sel.map((r) => r.row);
    if (rs.length === 0) return [];
    const single = rs.length === 1 ? rs[0]! : null;
    return [
      { label: t('proc.term'), action: () => send('term', rs) },
      { label: t('proc.kill'), action: () => send('kill', rs) },
      {
        label: t('proc.signals'),
        items: SIGNALS.map((s) => ({ label: signalLabel(s), action: () => send(s, rs) })),
      },
      single && { label: t('proc.renice'), action: () => setRenice(single) },
      'separator',
      single && {
        label: t('ui3.system.proc.copyPid'),
        action: () => navigator.clipboard.writeText(String(single.pid)),
      },
      single &&
        !!single.command && {
          label: t('ui3.system.proc.copyCommand'),
          action: () => navigator.clipboard.writeText(single.command),
        },
    ];
  };

  const totals = {
    procs: all.length,
    running: all.filter((p) => p.state === 'R').length,
    threads: all.reduce((n, p) => n + (p.threads ?? 0), 0),
    cpu: [...cpu.values()].reduce((a, b) => a + b, 0),
  };

  const viewActions: ToolbarAction[] = [
    {
      id: 'kernel',
      label: t('proc.kernel'),
      icon: <Cpu />,
      pressed: kernel,
      onSelect: () => setKernel((v) => !v),
    },
    {
      id: 'refresh',
      label: t('caps.refresh'),
      icon: <RefreshCw className={cn(loading && 'animate-spin')} />,
      iconOnly: true,
      pinned: true,
      onSelect: refresh,
    },
  ];

  const none = targets.length === 0;
  const table = (
    <DataTable
      label={t('proc.title')}
      tableId={tree ? 'server.processes.tree' : 'server.processes'}
      rows={rows}
      columns={columns}
      getRowId={(r) => String(r.row.pid)}
      selected={selected}
      focused={focused}
      onSelectionChange={(sel, f) => {
        setSelected(sel);
        setFocused(f);
      }}
      onDelete={(rs) =>
        send(
          'term',
          rs.map((r) => r.row),
        )
      }
      contextMenu={menu}
      typeahead={(r) => r.row.name}
      defaultSort={tree ? null : { column: 'cpu', direction: 'desc' }}
      loading={loading && !data}
      error={data ? null : error}
      onRetry={refresh}
      empty={
        all.length === 0 ? (
          <EmptyState icon={<Cpu />} title={t('proc.none')} />
        ) : (
          // Nothing by the filters (not «no processes»): one way back.
          <EmptyState
            icon={<Cpu />}
            title={t('proc.noMatch')}
            action={
              (query || user || state) && (
                <Button
                  onClick={() => {
                    setQuery('');
                    setUser('');
                    setState('');
                  }}
                >
                  {t('ui4.overview.resetFilters')}
                </Button>
              )
            }
          />
        )
      }
      className="min-h-0 flex-1"
    />
  );

  const detail = one && (
    <ProcessDetails
      key={`${one.pid}:${one.startedAt}`}
      sessionId={sessionId}
      tabId={tabId}
      row={one}
      cpu={cpu.get(one.pid) ?? null}
      runner={runner}
      onBack={compact ? () => setSelected([]) : undefined}
    />
  );

  const filters = (
    <Toolbar label={t('proc.title')}>
      <SearchInput
        value={query}
        onValueChange={setQuery}
        placeholder={t('proc.search')}
        className="w-56 min-w-32 shrink"
      />
      <Choice
        label={t('proc.user')}
        value={user || '*'}
        onChange={(v) => setUser(v === '*' ? '' : v)}
        options={[
          { value: '*', label: t('proc.allUsers') },
          ...users.map((u) => ({ value: u, label: u })),
        ]}
        className="w-36 shrink-0"
      />
      <Choice
        label={t('ui3.system.proc.state')}
        value={state || '*'}
        onChange={(v) => setState(v === '*' ? '' : v)}
        options={[
          { value: '*', label: t('ui3.system.proc.anyState') },
          ...STATE_FILTERS.map((s) => ({ value: s, label: `${s} — ${t(STATE_KEYS[s]!)}` })),
        ]}
        className="w-40 shrink-0"
      />
      <SegmentedTabs
        compact
        aria-label={t('ui3.system.proc.view')}
        value={tree ? 'tree' : 'flat'}
        onChange={(v) => setTree(v === 'tree')}
        className="shrink-0"
        items={[
          { value: 'flat', label: t('ui3.system.proc.flat'), icon: List },
          { value: 'tree', label: t('proc.tree'), icon: ListTree },
        ]}
      />
      <ToolbarActions align="end" actions={viewActions} />
    </Toolbar>
  );

  // Secondary actions first, then — apart, in the danger tone, each confirmed by the
  // engine — ending and killing the selected processes.
  const actionBar = (
    <Toolbar label={t('ui3.system.proc.actions')} bordered={false}>
      <ToolbarGroup className="shrink-0">
        <Button icon={<Gauge size={16} />} disabled={!one} onClick={() => one && setRenice(one)}>
          {t('proc.renice')}
        </Button>
        <MenuButton
          label={t('proc.sendSignal')}
          items={signalMenu}
          // The look of a secondary Button of the bar (same height, padding, radius).
          className={cn(
            buttonVariants({ variant: 'outline', size: 'md' }),
            none && 'pointer-events-none opacity-50',
          )}
        >
          <Send aria-hidden />
          {t('proc.sendSignal')}
        </MenuButton>
      </ToolbarGroup>
      <ToolbarSeparator />
      <ToolbarGroup className="shrink-0">
        <Button
          variant="danger"
          icon={<CircleX size={16} />}
          disabled={none}
          onClick={() => send('term', targets)}
          title={t('proc.termHint')}
        >
          {t('proc.term')}
        </Button>
        <Button
          variant="danger"
          icon={<OctagonX size={16} />}
          disabled={none}
          onClick={() => send('kill', targets)}
          title={t('proc.killHint')}
        >
          {t('proc.kill')}
        </Button>
      </ToolbarGroup>
      {selected.length > 0 && (
        <span className="truncate text-caption text-muted-foreground">
          {t('proc.selected', { n: selected.length })}
        </span>
      )}
      <ToolbarSpacer />
      <Choice
        label={t('proc.interval')}
        value={interval}
        onChange={setIntervalMs}
        options={intervalChoices(configured).map((v) => ({
          value: v,
          label:
            v === 'pause' ? t('proc.pause') : t('ui3.system.proc.every', { s: Number(v) / 1000 }),
        }))}
        className="w-32 shrink-0"
      />
      <div className="shrink-0">
        <SudoSwitch sessionId={sessionId} caps={caps} />
      </div>
    </Toolbar>
  );

  const list = (
    <Panel
      aria-label={t('proc.title')}
      toolbar={
        <>
          {filters}
          {actionBar}
        </>
      }
      footer={
        data ? (
          <Counters>
            <span>{t('proc.total', { n: totals.procs })}</span>
            <span>{t('proc.runningN', { n: totals.running })}</span>
            <span>{t('proc.threadsN', { n: totals.threads })}</span>
            {cpu.size > 0 && <span>CPU Σ {totals.cpu.toFixed(0)}%</span>}
            {!data.procFs && <span className="text-warning">{t('proc.noProcFs')}</span>}
            <span className="ml-auto">
              {t('ui3.system.svc.shown', { shown: rows.length, total: all.length })}
            </span>
          </Counters>
        ) : undefined
      }
      className="flex-1"
    >
      {error && data && <ErrorLine text={error} />}
      {table}
    </Panel>
  );

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <PanelLayout>
        {compact ? (
          detail || list
        ) : (
          // The details follow the selection: one process selected — its details; none
          // or several — the table alone.
          <DetailsSplit
            id="server.processes.details"
            label={t('proc.details')}
            defaultSize={DETAILS_W}
            open={!!detail}
          >
            {list}
            {detail}
          </DetailsSplit>
        )}
      </PanelLayout>
      {renice && (
        <ReniceDialog
          row={renice}
          isRoot={caps?.uid === 0}
          onClose={() => setRenice(null)}
          onRun={(nice) => {
            const row = renice;
            setRenice(null);
            void runner
              .act(
                (sudo, confirmed) => systemApi.renice(sessionId, row.pid, nice, sudo, confirmed),
                t('proc.reniced', { name: row.name, nice }),
              )
              .then((ok) => ok && refresh());
          }}
        />
      )}
      {runner.dialog}
    </div>
  );
}

function useColumns(
  tree: boolean,
  cpu: Map<number, number>,
  memTotal: number | null,
  at: number | null,
  hz: number | null,
  compact: boolean,
): DataTableColumn<TreeRow>[] {
  return useMemo(() => {
    // The tree has its own order (parents above children): no sorting there.
    const sort = <T,>(f: (r: TreeRow) => T) => (tree ? undefined : f);
    const cols: DataTableColumn<TreeRow>[] = [
      {
        id: 'pid',
        header: 'PID',
        width: 80,
        align: 'end',
        pinned: true,
        cell: (r) => r.row.pid,
        sortValue: sort((r) => r.row.pid),
      },
      {
        id: 'name',
        header: t('proc.col.name'),
        width: 180,
        grow: 0.6,
        maxWidth: 320,
        pinned: true,
        cell: (r) => (
          <span
            className={cn('truncate', r.row.kernel && 'text-muted-foreground')}
            // Tree indent: one `--indent` step per level.
            style={
              r.depth > 0
                ? { paddingInlineStart: `calc(var(--indent) * ${Math.min(r.depth, 24)})` }
                : undefined
            }
          >
            {r.depth > 0 && (
              <span aria-hidden className="text-subtle-foreground">
                └{' '}
              </span>
            )}
            {r.row.name}
          </span>
        ),
        sortValue: sort((r) => r.row.name),
        cellTitle: (r) => r.row.name,
      },
      {
        id: 'cpu',
        header: 'CPU',
        width: 70,
        align: 'end',
        cell: (r) => {
          const v = cpu.get(r.row.pid);
          return v == null ? DASH : `${v.toFixed(1)}%`;
        },
        sortValue: sort((r) => cpu.get(r.row.pid) ?? -1),
        descFirst: true,
      },
      {
        id: 'mem',
        header: 'RAM',
        width: 90,
        align: 'end',
        cell: (r) => bytes(r.row.rssBytes),
        sortValue: sort((r) => r.row.rssBytes ?? -1),
        descFirst: true,
        cellTitle: (r) =>
          memTotal && r.row.rssBytes != null
            ? `${((r.row.rssBytes / memTotal) * 100).toFixed(1)}%`
            : undefined,
      },
    ];
    if (compact) return cols;
    cols.push(
      {
        id: 'elapsed',
        header: t('ui3.system.proc.elapsed'),
        width: 96,
        align: 'end',
        optional: true,
        cell: (r) => {
          const s = at == null ? null : elapsedSecs(r.row.startedAt, at);
          return s == null ? DASH : duration(s);
        },
        cellTitle: (r) => (r.row.startedAt == null ? undefined : dateTime(r.row.startedAt)),
        sortValue: sort((r) => -(r.row.startedAt ?? Number.MAX_SAFE_INTEGER)),
        descFirst: true,
      },
      {
        id: 'cputime',
        header: t('ui3.system.proc.cpuTime'),
        width: 90,
        align: 'end',
        optional: true,
        defaultHidden: true,
        cell: (r) => cpuTime(cpuTimeSecs(r.row.cpuTicks, hz)),
        sortValue: sort((r) => r.row.cpuTicks ?? -1),
        descFirst: true,
      },
      {
        id: 'user',
        header: t('proc.col.user'),
        width: 100,
        optional: true,
        cell: (r) => r.row.user,
        sortValue: sort((r) => r.row.user),
      },
      {
        id: 'ppid',
        header: 'PPID',
        width: 70,
        align: 'end',
        optional: true,
        cell: (r) => r.row.ppid || DASH,
        sortValue: sort((r) => r.row.ppid),
      },
      {
        id: 'threads',
        header: t('proc.col.threads'),
        width: 70,
        align: 'end',
        optional: true,
        defaultHidden: true,
        cell: (r) => r.row.threads ?? DASH,
        sortValue: sort((r) => r.row.threads ?? -1),
        descFirst: true,
      },
      {
        id: 'state',
        header: t('proc.col.state'),
        width: 64,
        optional: true,
        cell: (r) => r.row.state || DASH,
        cellTitle: (r) => (STATE_KEYS[r.row.state] ? t(STATE_KEYS[r.row.state]!) : undefined),
        sortValue: sort((r) => r.row.state),
      },
      {
        id: 'nice',
        header: 'NI',
        width: 50,
        align: 'end',
        optional: true,
        defaultHidden: true,
        cell: (r) => r.row.nice ?? DASH,
        sortValue: sort((r) => r.row.nice ?? 0),
      },
      {
        id: 'prio',
        header: 'PRI',
        width: 50,
        align: 'end',
        optional: true,
        defaultHidden: true,
        cell: (r) => r.row.priority ?? DASH,
        sortValue: sort((r) => r.row.priority ?? 0),
      },
      {
        id: 'started',
        header: t('proc.col.started'),
        width: 150,
        optional: true,
        defaultHidden: true,
        cell: (r) => dateTime(r.row.startedAt),
        sortValue: sort((r) => r.row.startedAt ?? 0),
        descFirst: true,
      },
      {
        id: 'command',
        header: t('proc.col.command'),
        width: 320,
        grow: 1,
        optional: true,
        cell: (r) => <span className="font-mono">{r.row.command || `[${r.row.name}]`}</span>,
        cellTitle: (r) => r.row.command || undefined,
        sortValue: sort((r) => r.row.command),
        selectable: true,
      },
    );
    return cols;
  }, [tree, cpu, memTotal, at, hz, compact]);
}

function ProcessDetails({
  sessionId,
  tabId,
  row,
  cpu,
  runner,
  onBack,
}: {
  sessionId: string;
  tabId: string;
  row: ProcessRow;
  cpu: number | null;
  runner: ReturnType<typeof useSystemRunner>;
  onBack?: () => void;
}) {
  const fetchDetail = useCallback(
    async (force: boolean | undefined) => {
      const sudo = await runner.sudo(force ?? false);
      return sudo ? systemApi.process(sessionId, row.pid, sudo) : null;
    },
    // runner.sudo is stable per session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionId, row.pid],
  );
  const {
    data: detail,
    error,
    loading,
    reload: load,
  } = useLoad<ProcessDetail, boolean>(`${sessionId}:${row.pid}`, fetchDetail);
  const [tab, setTab] = useState<'info' | 'files' | 'net'>('info');

  const d = detail;
  // The notes above the tab's body: a failed refresh, no access, the process is gone.
  const hasNotes = (!!error && !!d) || !!d?.denied || !!d?.gone;
  const notes = hasNotes && (
    <div className="flex shrink-0 flex-col gap-2 px-(--panel-pad) pt-(--panel-pad)">
      {error && d && <ErrorLine text={error} className="rounded-lg border" />}
      {d?.denied && (
        <Note tone="warn">
          <span className="flex flex-wrap items-center gap-2">
            {t('proc.denied')}
            {/* A control inside a line of text: the row size. */}
            <ControlSizeProvider size="sm">
              <Button icon={<ShieldCheck size={16} />} onClick={() => load(true)}>
                {t('proc.withSudo')}
              </Button>
            </ControlSizeProvider>
          </span>
        </Note>
      )}
      {d?.gone && <Note>{t('proc.gone')}</Note>}
    </div>
  );
  return (
    <Panel
      aria-label={t('proc.details')}
      title={
        <span className="flex min-w-0 items-center gap-2">
          {onBack && (
            <IconButton label={t('sys.back')} icon={<ArrowLeft size={16} />} onClick={onBack} />
          )}
          <span className="truncate">
            {row.name} <span className="text-muted-foreground">· {row.pid}</span>
          </span>
        </span>
      }
      actions={
        <IconButton
          label={t('caps.refresh')}
          icon={<RefreshCw size={16} className={cn(loading && 'animate-spin')} />}
          onClick={() => load()}
        />
      }
      toolbar={
        <Toolbar label={t('proc.details')} bordered={false}>
          <SegmentedTabs
            compact
            aria-label={t('proc.details')}
            value={tab}
            onChange={setTab}
            items={[
              { value: 'info', label: t('proc.tab.info') },
              { value: 'files', label: t('proc.tab.files'), count: d?.fdCount ?? undefined },
              { value: 'net', label: t('proc.tab.net'), count: d?.connections.length },
            ]}
          />
        </Toolbar>
      }
      className="flex-1"
    >
      {!d ? (
        error ? (
          <ErrorState message={error} onRetry={() => load()} retrying={loading} />
        ) : tab === 'info' ? (
          <DetailsSkeleton rows={12} />
        ) : (
          <TableSkeleton columns={tab === 'files' ? FD_SKELETON : CONN_SKELETON} rows={12} />
        )
      ) : tab === 'info' ? (
        <>
          {notes}
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-(--panel-pad)">
            {d.unit && <Note>{t('proc.ofUnit', { unit: d.unit })}</Note>}
            {/* ── s7a: links ── */}
            <ProcessLinks tabId={tabId} sessionId={sessionId} detail={d} />
            {/* ── end s7a ── */}
            <Facts
              rows={[
                [t('proc.col.user'), row.user],
                ['PPID', row.ppid || DASH],
                [
                  t('proc.col.state'),
                  STATE_KEYS[d.state || row.state]
                    ? `${d.state || row.state} — ${t(STATE_KEYS[d.state || row.state]!)}`
                    : row.state || DASH,
                ],
                ['CPU', cpu == null ? DASH : `${cpu.toFixed(1)}%`],
                ['RSS', d.rssKb == null ? bytes(row.rssBytes) : bytes(d.rssKb * 1024)],
                ['Swap', d.swapKb == null ? DASH : bytes(d.swapKb * 1024)],
                [t('proc.col.threads'), d.threads ?? row.threads ?? DASH],
                [t('proc.priority'), `NI ${row.nice ?? DASH} · PRI ${row.priority ?? DASH}`],
                [t('proc.col.started'), dateTime(row.startedAt)],
                [
                  t('proc.cwd'),
                  <span className="font-mono">
                    {d.cwd ?? (d.denied ? t('proc.noAccess') : DASH)}
                  </span>,
                ],
                [t('proc.exe'), <span className="font-mono">{d.exe ?? DASH}</span>],
                [t('proc.cgroup'), <span className="font-mono">{d.cgroup ?? DASH}</span>],
                [
                  t('proc.col.command'),
                  <span className="font-mono break-all select-text">{row.command || DASH}</span>,
                ],
              ]}
            />
          </div>
        </>
      ) : tab === 'files' ? (
        <>
          {notes}
          {d.files.length === 0 ? (
            <EmptyState title={d.denied ? t('proc.noAccess') : t('proc.noFiles')} />
          ) : (
            <>
              {d.fdCount != null && d.fdCount > d.files.length && (
                <div className="shrink-0 px-(--panel-pad) py-2">
                  <Note>{t('proc.filesCut', { shown: d.files.length, total: d.fdCount })}</Note>
                </div>
              )}
              {/* ── s7d: virtualized (up to 5000 descriptors) ── */}
              <FdTable files={d.files} />
            </>
          )}
        </>
      ) : (
        <>
          {notes}
          {d.connections.length === 0 ? (
            <EmptyState title={d.denied ? t('proc.noAccess') : t('proc.noConnections')} />
          ) : (
            // ── s7d: virtualized ── (── s7a: a listening socket → its port in «Сеть»)
            <ConnTable
              connections={d.connections}
              renderLocal={(c) =>
                c.state === 'LISTEN' && portOf(c.local) !== null ? (
                  <LinkButton
                    look="text"
                    tabId={tabId}
                    sessionId={sessionId}
                    label={t('links.openPort', { port: portOf(c.local)! })}
                    intent={{ section: 'network', tab: 'ports', port: portOf(c.local)! }}
                  >
                    {c.local}
                  </LinkButton>
                ) : (
                  c.local
                )
              }
            />
          )}
        </>
      )}
    </Panel>
  );
}

/** Skeleton columns of the descriptor and connection tables (procTables). */
const FD_SKELETON = [{ width: 72 }, { width: 96 }, { grow: 1 }];
const CONN_SKELETON = [{ width: 72 }, { grow: 1 }, { width: 200 }, { width: 112 }];

function ReniceDialog({
  row,
  isRoot,
  onClose,
  onRun,
}: {
  row: ProcessRow;
  isRoot: boolean;
  onClose: () => void;
  onRun: (nice: number) => void;
}) {
  const [value, setValue] = useState(String(row.nice ?? 0));
  const n = Number(value);
  const valid = value.trim() !== '' && Number.isInteger(n) && n >= -20 && n <= 19;
  return (
    <Dialog
      open
      width={440}
      title={t('proc.reniceTitle', { name: row.name, pid: row.pid })}
      description={t('proc.reniceText')}
      onClose={onClose}
      footer={
        <DialogActions
          primary={{ label: t('proc.renice'), disabled: !valid, onClick: () => onRun(n) }}
          cancel={onClose}
        />
      }
    >
      <div className="flex flex-col gap-3">
        <Field
          label={t('proc.niceValue')}
          error={valid ? null : t('proc.niceRange')}
          hint={t('proc.niceNow', { nice: row.nice ?? 0 })}
        >
          {(id) => (
            <TextInput
              id={id}
              data-autofocus
              type="number"
              min={-20}
              max={19}
              step={1}
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
          )}
        </Field>
        {valid && n < (row.nice ?? 0) && !isRoot && (
          <Note tone="warn">{t('proc.niceNeedsRoot')}</Note>
        )}
      </div>
    </Dialog>
  );
}

// ── s7a: links ──
/** Where a process leads: its service, its folders, its container. */
function ProcessLinks({
  tabId,
  sessionId,
  detail: d,
}: {
  tabId: string;
  sessionId: string;
  detail: ProcessDetail;
}) {
  const container = containerOfCgroup(d.cgroup);
  if (!d.unit && !d.cwd && !d.exe && !container) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {d.unit && (
        <LinkButton
          tabId={tabId}
          sessionId={sessionId}
          label={t('links.openService', { unit: d.unit })}
          intent={{ section: 'services', unit: d.unit }}
        />
      )}
      {container && (
        <LinkButton
          tabId={tabId}
          sessionId={sessionId}
          label={t('links.openContainer')}
          intent={{ section: 'docker', tab: 'containers', container }}
        />
      )}
      {d.cwd?.startsWith('/') && (
        <>
          <LinkButton
            tabId={tabId}
            sessionId={sessionId}
            icon={<FolderOpen size={16} />}
            label={t('links.cwdFiles')}
            intent={{ section: 'files', path: d.cwd }}
          />
          <LinkButton
            tabId={tabId}
            sessionId={sessionId}
            icon={<SquareTerminal size={16} />}
            label={t('links.terminalHere')}
            dir={d.cwd}
          />
        </>
      )}
      {d.exe?.startsWith('/') && (
        <LinkButton
          tabId={tabId}
          sessionId={sessionId}
          label={t('links.exeFiles')}
          intent={{
            section: 'files',
            path: dirOf(d.exe.replace(/ \(deleted\)$/, '')),
            select: d.exe.replace(/ \(deleted\)$/, ''),
          }}
        />
      )}
    </div>
  );
}
// ── end s7a ──
