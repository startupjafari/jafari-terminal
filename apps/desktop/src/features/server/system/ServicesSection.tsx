import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  CircleAlert,
  FilePen,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Search,
  Square,
  ToggleLeft,
  ToggleRight,
  Eraser,
  FileCog,
} from 'lucide-react';
import type {
  ServiceAction,
  ServiceDetail,
  ServiceList,
  ServiceUnit,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t, type MessageKey } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Input } from '../../../shared/ui/input';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { Skeleton } from '../../../shared/ui/skeleton';
import { toast } from '../../../stores/toasts';
import { useFiles, viewOf } from '../../../stores/files';
import { bytes, duration, DASH } from '../../metrics/format';
import { editInServer, serverFilesView } from '../files';
import type { SectionViewProps } from '../sections';
import { systemApi } from './api';
import {
  describeSystemError,
  useLoad,
  SudoSwitch,
  useCaps,
  useConnected,
  usePoll,
  useSystemRunner,
} from './runner';
import {
  canToggleBoot,
  cpuRates,
  hasProblem,
  isEnabled,
  matches,
  stateTone,
  type ServiceFilter,
} from './services';
import { ErrorLine, Facts, NotConnected, Note, StateText, Toolbar } from './ui';
// ── s7d: configurable interval ──
import { useMonitorInterval } from '../perf/intervals';
// ── end s7d ──
// ── s7a: links ──
import { ScrollText } from 'lucide-react';
import { LinkButton } from '../links/LinkButton';
import { useIntent, usePending } from '../links/links';
import { unitMatches } from '../links/model';
// ── end s7a ──
// ── s7c: «save as runbook» ──
import { offerRunbookStep } from '../../automation/offer';
import { useSudoStore } from '../sudo';
// ── end s7c ──

/**
 * System Service Manager (ТЗ §8): every service with its state, resources
 * and boot setting; problems apart; actions through the engine with
 * confirmation and sudo; details with dependencies, the unit file (open it
 * in the editor) and the last journal lines.
 */
export default function ServicesSection({ sessionId, tabId, compact }: SectionViewProps) {
  const caps = useCaps(sessionId);
  const connected = useConnected(sessionId);
  const runner = useSystemRunner(sessionId);
  const load = useCallback(() => systemApi.services(sessionId), [sessionId]);
  // ── s7d ──
  const pollMs = useMonitorInterval('services');
  const { data, error, loading, refresh } = usePoll(sessionId, load, pollMs, 'services');
  // ── end s7d ──
  const prev = useRef<{ cur: ServiceList | null; prev: ServiceList | null }>({
    cur: null,
    prev: null,
  });
  const [rates, setRates] = useState<Map<string, number>>(new Map());
  const [filter, setFilter] = useState<ServiceFilter>('all');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    if (!data || prev.current.cur === data) return;
    prev.current = { prev: prev.current.cur, cur: data };
    setRates(cpuRates(prev.current.prev, data));
  }, [data]);

  const units = useMemo(() => data?.units ?? [], [data]);
  const problems = useMemo(() => units.filter(hasProblem), [units]);
  const rows = useMemo(
    () => units.filter((u) => matches(u, filter, query)),
    [units, filter, query],
  );
  const columns = useColumns(data?.support.resources ?? false, rates, compact ?? false);
  const unit = units.find((u) => u.name === selected) ?? null;
  // ── s7a: links ── (a unit asked for by a link: shown whatever the filter)
  const pick = usePending<ServiceUnit, string>(
    data?.units,
    (u, want) => unitMatches(u.name, want),
    (u) => setSelected(u.name),
    (want) => t('links.notFound.unit', { unit: want }),
  );
  useIntent(tabId, 'services', (i) => {
    if (!i.unit) return;
    setFilter('all');
    setQuery('');
    pick(i.unit);
  });
  // ── end s7a ──

  if (!connected && !data) return <NotConnected />;

  const daemonReload = () =>
    void runner
      .act(
        (sudo, confirmed) => systemApi.daemonReload(sessionId, sudo, confirmed),
        t('svc.daemonReloaded'),
      )
      .then((ok) => ok && refresh());

  const list = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {problems.length > 0 && filter !== 'problems' && (
        <button
          type="button"
          onClick={() => setFilter('problems')}
          className="flex shrink-0 items-center gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-left text-sm text-destructive hover:bg-destructive/15"
        >
          <CircleAlert size={16} aria-hidden />
          <span className="min-w-0 flex-1 truncate">
            {t('svc.problemsBanner', { n: problems.length })}:{' '}
            <span className="font-mono">{problems.map((u) => u.name).join(', ')}</span>
          </span>
        </button>
      )}
      {!data ? (
        <div className="flex flex-col gap-2 p-3" aria-busy="true" aria-label={t('svc.loading')}>
          <Skeleton className="h-6" />
          <Skeleton className="h-6" />
          <Skeleton className="h-6" />
        </div>
      ) : (
        <DataTable
          label={t('svc.title')}
          tableId="server.services"
          rows={rows}
          columns={columns}
          getRowId={(u) => u.name}
          selected={selected ? [selected] : []}
          focused={selected}
          onSelectionChange={(sel, focused) => setSelected(focused ?? sel[0] ?? null)}
          typeahead={(u) => u.name}
          defaultSort={{ column: 'name', direction: 'asc' }}
          empty={
            <p className="p-4 text-sm text-muted-foreground">
              {units.length === 0 ? t('svc.none') : t('svc.noMatch')}
            </p>
          }
          className="min-h-0 flex-1"
        />
      )}
    </div>
  );

  const detail = unit && data && (
    <ServiceDetails
      key={unit.name}
      sessionId={sessionId}
      tabId={tabId}
      unit={unit}
      list={data}
      cpu={rates.get(unit.name) ?? null}
      runner={runner}
      onChanged={refresh}
      onBack={compact ? () => setSelected(null) : undefined}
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
            placeholder={t('svc.search')}
            aria-label={t('svc.search')}
            className="pl-8"
          />
        </div>
        <SegmentedTabs
          compact
          aria-label={t('svc.filter')}
          value={filter}
          onChange={setFilter}
          items={[
            { value: 'all', label: t('svc.filterAll'), count: units.length },
            { value: 'running', label: t('svc.filterRunning') },
            { value: 'stopped', label: t('svc.filterStopped') },
            {
              value: 'problems',
              label: t('svc.filterProblems'),
              count: problems.length,
              countTone: problems.length ? 'accent' : undefined,
            },
          ]}
        />
        <SudoSwitch sessionId={sessionId} caps={caps} />
        {data?.support.daemonReload && (
          <Button
            size="sm"
            icon={<FileCog size={16} />}
            onClick={daemonReload}
            title={t('svc.daemonReloadHint')}
          >
            {t('svc.daemonReload')}
          </Button>
        )}
        <IconButton
          label={t('caps.refresh')}
          icon={<RefreshCw size={16} className={cn(loading && 'animate-spin')} />}
          onClick={refresh}
        />
        {data && (
          <span className="text-xs text-muted-foreground">
            {t(`svc.manager.${data.manager}` as MessageKey)}
            {data.version ? ` · ${data.version}` : ''}
          </span>
        )}
      </Toolbar>
      {error && <ErrorLine text={error} />}
      {compact ? (
        <div className="flex min-h-0 flex-1 flex-col">{detail || list}</div>
      ) : (
        <div className="flex min-h-0 flex-1">
          {list}
          {detail && (
            <aside className="flex w-[44%] max-w-[640px] min-w-[360px] shrink-0 flex-col border-l border-border">
              {detail}
            </aside>
          )}
        </div>
      )}
      {runner.dialog}
    </div>
  );
}

function useColumns(
  resources: boolean,
  rates: Map<string, number>,
  compact: boolean,
): DataTableColumn<ServiceUnit>[] {
  return useMemo(() => {
    const cols: DataTableColumn<ServiceUnit>[] = [
      {
        id: 'name',
        header: t('svc.col.name'),
        width: 220,
        grow: true,
        cell: (u) => <span className="font-mono">{u.name}</span>,
        sortValue: (u) => u.name,
        cellTitle: (u) => u.description || u.name,
      },
      {
        id: 'state',
        header: t('svc.col.active'),
        width: 120,
        cell: (u) => <StateText tone={stateTone(u)}>{u.activeState || DASH}</StateText>,
        sortValue: (u) => u.activeState,
      },
    ];
    if (compact) return cols;
    cols.push(
      {
        id: 'description',
        header: t('svc.col.description'),
        width: 240,
        optional: true,
        cell: (u) => u.description,
        sortValue: (u) => u.description,
        cellTitle: (u) => u.description,
      },
      {
        id: 'sub',
        header: t('svc.col.sub'),
        width: 100,
        optional: true,
        cell: (u) => u.subState,
        sortValue: (u) => u.subState,
      },
      {
        id: 'boot',
        header: t('svc.col.unitFile'),
        width: 110,
        optional: true,
        cell: (u) => u.unitFileState || DASH,
        sortValue: (u) => u.unitFileState,
      },
    );
    if (resources) {
      cols.push(
        {
          id: 'pid',
          header: 'PID',
          width: 80,
          align: 'end',
          optional: true,
          cell: (u) => u.mainPid ?? DASH,
          sortValue: (u) => u.mainPid ?? -1,
        },
        {
          id: 'uptime',
          header: t('svc.col.uptime'),
          width: 110,
          optional: true,
          cell: (u) => (u.activeForSecs == null ? DASH : duration(u.activeForSecs)),
          sortValue: (u) => u.activeForSecs ?? -1,
          descFirst: true,
        },
        {
          id: 'cpu',
          header: 'CPU',
          width: 70,
          align: 'end',
          optional: true,
          cell: (u) => {
            const r = rates.get(u.name);
            return r == null ? DASH : `${r.toFixed(1)}%`;
          },
          sortValue: (u) => rates.get(u.name) ?? -1,
          descFirst: true,
        },
        {
          id: 'mem',
          header: 'RAM',
          width: 90,
          align: 'end',
          optional: true,
          cell: (u) => bytes(u.memoryBytes),
          sortValue: (u) => u.memoryBytes ?? -1,
          descFirst: true,
        },
        {
          id: 'restarts',
          header: t('svc.col.restarts'),
          width: 90,
          align: 'end',
          optional: true,
          defaultHidden: true,
          cell: (u) => u.restarts ?? DASH,
          sortValue: (u) => u.restarts ?? -1,
          descFirst: true,
        },
      );
    }
    return cols;
  }, [resources, rates, compact]);
}

type DetailTab = 'info' | 'deps' | 'file' | 'journal';

function ServiceDetails({
  sessionId,
  tabId,
  unit,
  list,
  cpu,
  runner,
  onChanged,
  onBack,
}: {
  sessionId: string;
  tabId: string;
  unit: ServiceUnit;
  list: ServiceList;
  cpu: number | null;
  runner: ReturnType<typeof useSystemRunner>;
  onChanged: () => void;
  onBack?: () => void;
}) {
  const fetchDetail = useCallback(
    () => systemApi.service(sessionId, unit.name),
    [sessionId, unit.name],
  );
  const {
    data: detail,
    error,
    loading,
    reload: load,
  } = useLoad<ServiceDetail>(`${sessionId}:${unit.name}`, fetchDetail);
  const [tab, setTab] = useState<DetailTab>('info');
  const [busy, setBusy] = useState<ServiceAction | null>(null);
  const support = list.support;

  const run = async (action: ServiceAction) => {
    setBusy(action);
    const ok = await runner.act(
      (sudo, confirmed) => systemApi.serviceAction(sessionId, unit.name, action, sudo, confirmed),
      t('svc.done', { action: t(`svc.action.${action}` as MessageKey), unit: unit.name }),
    );
    setBusy(null);
    if (ok) {
      onChanged();
      load();
      // ── s7c: «save as runbook» ──
      offerRunbookStep({
        command: `services.${action === 'resetFailed' ? 'reset_failed' : action}`,
        fields: { unit: unit.name },
        sudo: (useSudoStore.getState().bySession[sessionId]?.mode ?? 'none') !== 'none',
      });
      // ── end s7c ──
    }
  };

  const active = unit.activeState === 'active' || unit.activeState === 'reloading';
  const enabled = isEnabled(unit);
  const path = detail?.unit.fragmentPath ?? unit.fragmentPath;

  const editConfig = async () => {
    if (!path) return;
    const viewId = serverFilesView(sessionId);
    const files = useFiles.getState();
    try {
      if (!viewOf(files, viewId).browser) {
        await files.initLocal(viewId);
        await useFiles.getState().open(viewId, sessionId);
      }
      const browser = viewOf(useFiles.getState(), viewId).browser;
      if (!browser) throw new Error(viewOf(useFiles.getState(), viewId).error ?? t('svc.noSftp'));
      editInServer(tabId, sessionId, {
        side: 'remote',
        browserId: browser.id,
        path,
        name: path.split('/').pop() ?? path,
        where: unit.name,
      });
    } catch (e) {
      toast.error(describeSystemError(e));
    }
  };

  const btn = (
    action: ServiceAction,
    label: MessageKey,
    icon: React.ReactNode,
    show: boolean,
    danger = false,
  ) =>
    show && (
      <Button
        key={action}
        size="sm"
        variant={danger ? 'danger' : 'secondary'}
        icon={icon}
        busy={busy === action}
        disabled={busy !== null}
        onClick={() => void run(action)}
      >
        {t(label)}
      </Button>
    );

  const d = detail;
  return (
    <div className="flex min-h-0 flex-1 flex-col" aria-label={unit.name}>
      <div className="flex shrink-0 flex-col gap-2 border-b border-border p-3">
        <div className="flex items-center gap-2">
          {onBack && (
            <IconButton label={t('sys.back')} icon={<ArrowLeft size={16} />} onClick={onBack} />
          )}
          <h3 className="min-w-0 flex-1 truncate font-mono text-sm font-semibold" title={unit.name}>
            {unit.name}
          </h3>
          <StateText tone={stateTone(unit)}>
            {unit.activeState}
            {unit.subState ? ` (${unit.subState})` : ''}
          </StateText>
        </div>
        {unit.description && <p className="text-xs text-muted-foreground">{unit.description}</p>}
        <div className="flex flex-wrap gap-1.5">
          {btn('start', 'svc.action.start', <Play size={16} />, !active)}
          {btn('stop', 'svc.action.stop', <Square size={16} />, active, unit.accessCritical)}
          {btn('restart', 'svc.action.restart', <RotateCw size={16} />, true)}
          {btn(
            'reload',
            'svc.action.reload',
            <RotateCcw size={16} />,
            active && support.reload && d?.canReload !== false,
          )}
          {btn(
            'enable',
            'svc.action.enable',
            <ToggleRight size={16} />,
            support.enable && !enabled && canToggleBoot(unit),
          )}
          {btn(
            'disable',
            'svc.action.disable',
            <ToggleLeft size={16} />,
            support.enable && enabled && canToggleBoot(unit),
            unit.accessCritical,
          )}
          {btn(
            'resetFailed',
            'svc.action.resetFailed',
            <Eraser size={16} />,
            support.resetFailed && unit.activeState === 'failed',
          )}
          {path && (
            <Button size="sm" icon={<FilePen size={16} />} onClick={() => void editConfig()}>
              {t('svc.editConfig')}
            </Button>
          )}
          {/* ── s7a: links ── */}
          {list.manager === 'systemd' && (
            <LinkButton
              tabId={tabId}
              sessionId={sessionId}
              icon={<ScrollText size={16} />}
              label={t('links.liveJournal')}
              intent={{
                section: 'logs',
                source: { type: 'journal', unit: unit.name },
                title: unit.name,
              }}
            />
          )}
          {d?.deps.triggeredBy
            .filter((n) => n.endsWith('.timer'))
            .map((timer) => (
              <LinkButton
                key={timer}
                tabId={tabId}
                sessionId={sessionId}
                label={t('links.openTimer', { timer })}
                intent={{ section: 'scheduler', timer }}
              />
            ))}
          {/* ── end s7a ── */}
        </div>
        {unit.accessCritical && <Note tone="warn">{t('svc.accessCritical')}</Note>}
      </div>
      <div className="flex shrink-0 items-center gap-2 px-3 pt-2">
        <SegmentedTabs
          compact
          aria-label={t('svc.details')}
          value={tab}
          onChange={setTab}
          items={[
            { value: 'info', label: t('svc.tab.info') },
            ...(support.dependencies ? [{ value: 'deps' as const, label: t('svc.tab.deps') }] : []),
            { value: 'file', label: t('svc.tab.file') },
            ...(list.manager === 'systemd'
              ? [{ value: 'journal' as const, label: t('svc.tab.journal') }]
              : []),
          ]}
        />
        <IconButton
          label={t('caps.refresh')}
          icon={<RefreshCw size={16} className={cn(loading && 'animate-spin')} />}
          onClick={() => load()}
        />
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {error && <ErrorLine text={error} />}
        {!d ? (
          !error && <Skeleton className="h-32" />
        ) : tab === 'info' ? (
          <Facts
            rows={[
              [t('svc.col.active'), `${d.unit.activeState} (${d.unit.subState})`],
              [t('svc.col.unitFile'), d.unit.unitFileState || DASH],
              ...(support.resources
                ? ([
                    [
                      'PID',
                      // ── s7a: links ──
                      d.unit.mainPid ? (
                        <LinkButton
                          look="text"
                          tabId={tabId}
                          sessionId={sessionId}
                          label={t('links.openProcess', { pid: d.unit.mainPid })}
                          intent={{ section: 'processes', pid: d.unit.mainPid }}
                        >
                          {d.unit.mainPid}
                        </LinkButton>
                      ) : (
                        DASH
                      ),
                      // ── end s7a ──
                    ],
                    [
                      t('svc.col.uptime'),
                      d.unit.activeForSecs == null ? DASH : duration(d.unit.activeForSecs),
                    ],
                    ['CPU', cpu == null ? DASH : `${cpu.toFixed(1)}%`],
                    ['RAM', bytes(d.unit.memoryBytes)],
                    [t('svc.col.restarts'), d.unit.restarts ?? DASH],
                    [t('svc.tasks'), d.tasks ?? DASH],
                    [t('svc.type'), d.serviceType ?? DASH],
                    [t('svc.restartPolicy'), d.restartPolicy ?? DASH],
                    [t('svc.user'), d.user ?? 'root'],
                    [t('svc.result'), d.unit.result ?? DASH],
                    [t('svc.exitStatus'), d.execMainStatus ?? DASH],
                  ] as [string, React.ReactNode][])
                : []),
              [t('svc.config'), <span className="font-mono">{d.unit.fragmentPath ?? DASH}</span>],
              ...(d.dropInPaths.length
                ? ([
                    [
                      t('svc.dropIns'),
                      <span className="font-mono">{d.dropInPaths.join('\n')}</span>,
                    ],
                  ] as [string, React.ReactNode][])
                : []),
              ...(d.statusText
                ? ([[t('svc.status'), d.statusText]] as [string, React.ReactNode][])
                : []),
            ]}
          />
        ) : tab === 'deps' ? (
          <Deps detail={d} />
        ) : tab === 'file' ? (
          <div className="flex flex-col gap-2">
            {d.statusOutput && (
              <pre className="rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap">
                {d.statusOutput}
              </pre>
            )}
            <pre className="rounded-md bg-muted p-2 font-mono text-xs whitespace-pre">
              {d.unitFile || t('svc.noFile')}
            </pre>
            {d.unitFileTruncated && <Note>{t('svc.fileTruncated')}</Note>}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <Note>{t('svc.journalNote')}</Note>
            {d.journal.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t('svc.journalEmpty')}</p>
            ) : (
              <pre className="rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap">
                {d.journal.join('\n')}
              </pre>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const DEP_GROUPS: [keyof ServiceDetail['deps'], MessageKey][] = [
  ['requires', 'svc.deps.requires'],
  ['wants', 'svc.deps.wants'],
  ['bindsTo', 'svc.deps.bindsTo'],
  ['partOf', 'svc.deps.partOf'],
  ['after', 'svc.deps.after'],
  ['before', 'svc.deps.before'],
  ['requiredBy', 'svc.deps.requiredBy'],
  ['wantedBy', 'svc.deps.wantedBy'],
  ['conflicts', 'svc.deps.conflicts'],
  ['triggeredBy', 'svc.deps.triggeredBy'],
];

function Deps({ detail }: { detail: ServiceDetail }) {
  const groups = DEP_GROUPS.filter(([k]) => detail.deps[k].length > 0);
  if (groups.length === 0)
    return <p className="text-xs text-muted-foreground">{t('svc.noDeps')}</p>;
  return (
    <div className="flex flex-col gap-3">
      {groups.map(([k, label]) => (
        <div key={k}>
          <div className="mb-1 text-xs font-medium text-muted-foreground">
            {t(label)} · {detail.deps[k].length}
          </div>
          <ul className="flex flex-wrap gap-1">
            {detail.deps[k].map((n) => (
              <li key={n} className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-xs">
                {n}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
