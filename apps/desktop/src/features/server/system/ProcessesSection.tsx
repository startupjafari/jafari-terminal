import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  CircleX,
  Gauge,
  ListTree,
  OctagonX,
  RefreshCw,
  Search,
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
import { t, type MessageKey } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Input } from '../../../shared/ui/input';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { Skeleton } from '../../../shared/ui/skeleton';
import { ToggleSwitch } from '../../../shared/ui/toggle-switch';
import { bytes, DASH } from '../../metrics/format';
import type { SectionViewProps } from '../sections';
import { systemApi } from './api';
import { cpuPercents, filterRows, STATE_KEYS, toTree, usersOf, type TreeRow } from './processes';
import { SudoSwitch, useCaps, useConnected, useLoad, usePoll, useSystemRunner } from './runner';
import { dateTime, ErrorLine, Facts, Note, NotConnected, Toolbar } from './ui';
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

/**
 * Process Manager (ТЗ §9), like htop: the whole table with CPU and memory
 * refreshed live, search, user and kernel-thread filters, sorting, a tree,
 * details (working directory, open files, connections), renice and
 * signals — every one through the engine with its confirmation.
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
    () => filterRows(all, { query, user, kernel }),
    [all, query, user, kernel],
  );
  const rows: TreeRow[] = useMemo(
    () => (tree ? toTree(filtered) : filtered.map((row) => ({ row, depth: 0 }))),
    [filtered, tree],
  );
  const columns = useColumns(tree, cpu, data?.memTotal ?? null, compact ?? false);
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

  const signalMenu = (): MenuEntry[] => [
    { heading: t('proc.signals') },
    ...SIGNALS.map((s) => ({
      label: `${s.toUpperCase()} — ${t(`proc.sig.${s}` as MessageKey)}`,
      onSelect: () => send(s, targets),
    })),
  ];

  const totals = {
    procs: all.length,
    running: all.filter((p) => p.state === 'R').length,
    threads: all.reduce((n, p) => n + (p.threads ?? 0), 0),
    cpu: [...cpu.values()].reduce((a, b) => a + b, 0),
  };

  const actions = (
    <div className="flex flex-wrap items-center gap-1.5">
      <Button
        size="sm"
        icon={<CircleX size={16} />}
        disabled={targets.length === 0}
        onClick={() => send('term', targets)}
        title={t('proc.termHint')}
      >
        {t('proc.term')}
      </Button>
      <Button
        size="sm"
        variant="danger"
        icon={<OctagonX size={16} />}
        disabled={targets.length === 0}
        onClick={() => send('kill', targets)}
        title={t('proc.killHint')}
      >
        {t('proc.kill')}
      </Button>
      <MenuButton
        label={t('proc.sendSignal')}
        items={signalMenu}
        className={cn(
          'inline-flex h-(--h-sm) items-center gap-1 rounded-md border border-border px-2 text-xs hover:bg-muted',
          targets.length === 0 && 'pointer-events-none opacity-50',
        )}
      >
        <Send size={14} aria-hidden />
        {t('proc.sendSignal')}
      </MenuButton>
      <Button
        size="sm"
        icon={<Gauge size={16} />}
        disabled={!one}
        onClick={() => one && setRenice(one)}
      >
        {t('proc.renice')}
      </Button>
    </div>
  );

  const table = !data ? (
    <div className="flex flex-col gap-2 p-3" aria-busy="true" aria-label={t('proc.loading')}>
      <Skeleton className="h-6" />
      <Skeleton className="h-6" />
      <Skeleton className="h-6" />
    </div>
  ) : (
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
      typeahead={(r) => r.row.name}
      defaultSort={tree ? null : { column: 'cpu', direction: 'desc' }}
      empty={
        <p className="p-4 text-sm text-muted-foreground">
          {all.length === 0 ? t('proc.none') : t('proc.noMatch')}
        </p>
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

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <Toolbar>
        <div className="relative min-w-40 flex-1">
          <Search
            size={16}
            className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <Input
            size="md"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('proc.search')}
            aria-label={t('proc.search')}
            className="pl-8"
          />
        </div>
        <Choice
          size="md"
          label={t('proc.user')}
          value={user || '*'}
          onChange={(v) => setUser(v === '*' ? '' : v)}
          options={[
            { value: '*', label: t('proc.allUsers') },
            ...users.map((u) => ({ value: u, label: u })),
          ]}
          className="w-40"
        />
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <ToggleSwitch checked={tree} onChange={setTree} label={t('proc.tree')} />
          <ListTree size={14} aria-hidden />
          {t('proc.tree')}
        </label>
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <ToggleSwitch checked={kernel} onChange={setKernel} label={t('proc.kernel')} />
          {t('proc.kernel')}
        </label>
        <SegmentedTabs
          compact
          aria-label={t('proc.interval')}
          value={interval}
          onChange={setIntervalMs}
          items={intervalChoices(configured).map((v) => ({
            value: v,
            label: v === 'pause' ? t('proc.pause') : `${Number(v) / 1000} с`,
          }))}
        />
        <SudoSwitch sessionId={sessionId} caps={caps} />
        <IconButton
          label={t('caps.refresh')}
          icon={<RefreshCw size={16} className={cn(loading && 'animate-spin')} />}
          onClick={refresh}
        />
      </Toolbar>
      {error && <ErrorLine text={error} />}
      <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-border px-3 py-1.5 text-xs text-muted-foreground tabular-nums">
        <span>{t('proc.total', { n: totals.procs })}</span>
        <span>{t('proc.runningN', { n: totals.running })}</span>
        <span>{t('proc.threadsN', { n: totals.threads })}</span>
        {cpu.size > 0 && <span>CPU Σ {totals.cpu.toFixed(0)}%</span>}
        {data && !data.procFs && <span className="text-warning">{t('proc.noProcFs')}</span>}
        <span className="flex-1" />
        {selected.length > 0 && <span>{t('proc.selected', { n: selected.length })}</span>}
        {actions}
      </div>
      {compact ? (
        <div className="flex min-h-0 flex-1 flex-col">{detail || table}</div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">{table}</div>
          {detail && (
            <aside className="flex w-[38%] max-w-[560px] min-w-[340px] shrink-0 flex-col border-l border-border">
              {detail}
            </aside>
          )}
        </div>
      )}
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
  compact: boolean,
): DataTableColumn<TreeRow>[] {
  return useMemo(() => {
    const sort = <T,>(f: (r: TreeRow) => T) => (tree ? undefined : f);
    const cols: DataTableColumn<TreeRow>[] = [
      {
        id: 'pid',
        header: 'PID',
        width: 80,
        align: 'end',
        cell: (r) => r.row.pid,
        sortValue: sort((r) => r.row.pid),
      },
      {
        id: 'name',
        header: t('proc.col.name'),
        width: 180,
        cell: (r) => (
          <span
            className={cn('truncate', r.row.kernel && 'text-muted-foreground')}
            style={{ paddingLeft: r.depth * 12 }}
          >
            {r.depth > 0 && <span className="text-muted-foreground">└ </span>}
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
        cell: (r) => r.row.threads ?? DASH,
        sortValue: sort((r) => r.row.threads ?? -1),
        descFirst: true,
      },
      {
        id: 'state',
        header: t('proc.col.state'),
        width: 60,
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
        cell: (r) => dateTime(r.row.startedAt),
        sortValue: sort((r) => r.row.startedAt ?? 0),
        descFirst: true,
      },
      {
        id: 'command',
        header: t('proc.col.command'),
        width: 320,
        grow: true,
        optional: true,
        cell: (r) => <span className="font-mono">{r.row.command || `[${r.row.name}]`}</span>,
        cellTitle: (r) => r.row.command,
        sortValue: sort((r) => r.row.command),
        selectable: true,
      },
    );
    return cols;
  }, [tree, cpu, memTotal, compact]);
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
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border p-3">
        {onBack && (
          <IconButton label={t('sys.back')} icon={<ArrowLeft size={16} />} onClick={onBack} />
        )}
        <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">
          {row.name} <span className="text-muted-foreground">· {row.pid}</span>
        </h3>
        <IconButton
          label={t('caps.refresh')}
          icon={<RefreshCw size={16} className={cn(loading && 'animate-spin')} />}
          onClick={() => load()}
        />
      </div>
      <div className="flex shrink-0 px-3 pt-2">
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
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-auto p-3">
        {error && <ErrorLine text={error} />}
        {d?.denied && (
          <Note tone="warn">
            <span className="flex flex-wrap items-center gap-2">
              {t('proc.denied')}
              <Button size="sm" icon={<ShieldCheck size={16} />} onClick={() => load(true)}>
                {t('proc.withSudo')}
              </Button>
            </span>
          </Note>
        )}
        {d?.gone && <Note>{t('proc.gone')}</Note>}
        {!d ? (
          !error && <Skeleton className="h-32" />
        ) : tab === 'info' ? (
          <>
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
                    : row.state,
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
          </>
        ) : tab === 'files' ? (
          d.files.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {d.denied ? t('proc.noAccess') : t('proc.noFiles')}
            </p>
          ) : (
            <>
              {d.fdCount != null && d.fdCount > d.files.length && (
                <Note>{t('proc.filesCut', { shown: d.files.length, total: d.fdCount })}</Note>
              )}
              {/* ── s7d: virtualized (up to 5000 descriptors) ── */}
              <FdTable files={d.files} />
            </>
          )
        ) : d.connections.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {d.denied ? t('proc.noAccess') : t('proc.noConnections')}
          </p>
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
      </div>
    </div>
  );
}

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
