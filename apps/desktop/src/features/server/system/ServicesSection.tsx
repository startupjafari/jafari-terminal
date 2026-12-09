import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  CircleAlert,
  Cog,
  FilePen,
  Play,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Square,
  ToggleLeft,
  ToggleRight,
  Eraser,
  FileCog,
  FilterX,
} from 'lucide-react';
import type {
  ServiceAction,
  ServiceDetail,
  ServiceList,
  ServiceUnit,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import type { CtxItem } from '../../../app/contextMenu';
import { t, type MessageKey } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { EmptyState } from '../../../shared/ui/empty-state';
import { SearchInput } from '../../../shared/ui/search-input';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { DetailsSkeleton } from '../../../shared/ui/skeletons';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import { Toolbar, ToolbarActions, type ToolbarAction } from '../../../shared/ui/toolbar';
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
import { Counters, DetailsSplit, ErrorLine, Facts, NotConnected, Note, StateText } from './ui';
// ── s7d: configurable interval ──
import { useMonitorInterval } from '../perf/intervals';
// ── end s7d ──
// ── s7a: links ──
import { ScrollText } from 'lucide-react';
import { LinkButton } from '../links/LinkButton';
import { linkItem, useIntent, usePending } from '../links/links';
import { unitMatches } from '../links/model';
// ── end s7a ──
// ── s7c: «save as runbook» ──
import { offerRunbookStep } from '../../automation/offer';
import { useSudoStore } from '../sudo';
// ── end s7c ──

/** Default width of the details pane, px (the user's size is remembered). */
const DETAILS_W = 440;

/**
 * System Service Manager (ТЗ §8, UI v3 §22): toolbar (search, all/running/stopped/failed,
 * privilege mode, refresh, Daemon Reload), every service in a `DataTable` with its state,
 * resources and boot setting; problems apart; a details pane beside it (`SplitPane`)
 * with dependencies, the unit file and the last journal lines; actions in the pane and
 * in the row's context menu — always through the engine with its confirmation and sudo.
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
  const counts = useMemo(
    () => ({
      running: units.filter((u) => matches(u, 'running', '')).length,
      stopped: units.filter((u) => matches(u, 'stopped', '')).length,
    }),
    [units],
  );
  // The state filter here; the text one is the table's own (`filterText`).
  const rows = useMemo(() => units.filter((u) => matches(u, filter, '')), [units, filter]);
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

  /** One action on a unit (details pane, context menu): engine confirmation, sudo, toast. */
  const act = async (u: ServiceUnit, action: ServiceAction): Promise<boolean> => {
    const ok = await runner.act(
      (sudo, confirmed) => systemApi.serviceAction(sessionId, u.name, action, sudo, confirmed),
      t('svc.done', { action: t(`svc.action.${action}` as MessageKey), unit: u.name }),
    );
    if (ok) {
      refresh();
      // ── s7c: «save as runbook» ──
      offerRunbookStep({
        command: `services.${action === 'resetFailed' ? 'reset_failed' : action}`,
        fields: { unit: u.name },
        sudo: (useSudoStore.getState().bySession[sessionId]?.mode ?? 'none') !== 'none',
      });
      // ── end s7c ──
    }
    return ok;
  };

  const menu = (sel: ServiceUnit[]): CtxItem[] => {
    const u = sel.length === 1 ? sel[0]! : null;
    if (!u || !data) return [];
    const support = data.support;
    const on = isActive(u);
    const enabled = isEnabled(u);
    const item = (action: ServiceAction, show: boolean): CtxItem =>
      show && {
        label: t(`svc.action.${action}` as MessageKey),
        action: () => void act(u, action),
      };
    return [
      item('start', !on),
      item('stop', on),
      item('restart', true),
      item('reload', on && support.reload),
      'separator',
      item('enable', support.enable && !enabled && canToggleBoot(u)),
      item('disable', support.enable && enabled && canToggleBoot(u)),
      item('resetFailed', support.resetFailed && u.activeState === 'failed'),
      'separator',
      data.manager === 'systemd' &&
        linkItem(
          tabId,
          sessionId,
          { section: 'logs', source: { type: 'journal', unit: u.name }, title: u.name },
          t('links.liveJournal'),
        ),
      !!u.fragmentPath && {
        label: t('svc.editConfig'),
        action: () => void editUnitFile(tabId, sessionId, u.name, u.fragmentPath!),
      },
      {
        label: t('ui3.system.copyName'),
        action: () => navigator.clipboard.writeText(u.name),
      },
    ];
  };

  const actions: ToolbarAction[] = [
    ...(data?.support.daemonReload
      ? [
          {
            id: 'reload',
            label: t('svc.daemonReload'),
            icon: <FileCog />,
            onSelect: daemonReload,
          },
        ]
      : []),
    {
      id: 'refresh',
      label: t('caps.refresh'),
      icon: <RefreshCw className={cn(loading && 'animate-spin')} />,
      iconOnly: true,
      pinned: true,
      onSelect: refresh,
    },
  ];

  const table = (
    <DataTable
      label={t('svc.title')}
      tableId="server.services"
      rows={rows}
      columns={columns}
      getRowId={(u) => u.name}
      filterText={query}
      selected={selected ? [selected] : []}
      focused={selected}
      onSelectionChange={(sel, focused) => setSelected(focused ?? sel[0] ?? null)}
      typeahead={(u) => u.name}
      contextMenu={menu}
      defaultSort={{ column: 'name', direction: 'asc' }}
      loading={loading && !data}
      error={data ? null : error}
      onRetry={refresh}
      empty={
        // «No services» and «nothing by the filter» are different: the latter can be reset.
        units.length === 0 ? (
          <EmptyState icon={<Cog />} title={t('svc.none')} />
        ) : (
          <EmptyState
            icon={<Cog />}
            title={t('svc.noMatch')}
            action={
              filter !== 'all' || query ? (
                <Button
                  icon={<FilterX size={16} />}
                  onClick={() => {
                    setFilter('all');
                    setQuery('');
                  }}
                >
                  {t('ui4.logs.resetFilters')}
                </Button>
              ) : undefined
            }
          />
        )
      }
      className="min-h-0 flex-1"
    />
  );

  const toolbar = (
    <Toolbar label={t('svc.title')} bordered={false}>
      <SearchInput
        value={query}
        onValueChange={setQuery}
        placeholder={t('svc.search')}
        className="w-56 min-w-32 shrink"
      />
      <SegmentedTabs
        compact
        aria-label={t('svc.filter')}
        value={filter}
        onChange={setFilter}
        className="shrink-0"
        items={[
          { value: 'all', label: t('svc.filterAll'), count: data ? units.length : undefined },
          {
            value: 'running',
            label: t('svc.filterRunning'),
            count: data ? counts.running : undefined,
          },
          {
            value: 'stopped',
            label: t('svc.filterStopped'),
            count: data ? counts.stopped : undefined,
          },
          {
            value: 'problems',
            label: t('svc.filterProblems'),
            count: data ? problems.length : undefined,
            countTone: problems.length ? 'accent' : undefined,
          },
        ]}
      />
      <ToolbarActions align="end" actions={actions} />
      <div className="shrink-0">
        <SudoSwitch sessionId={sessionId} caps={caps} />
      </div>
    </Toolbar>
  );

  const list = (
    <Panel
      aria-label={t('svc.title')}
      toolbar={toolbar}
      footer={
        data ? (
          <Counters>
            <span>
              {t(`svc.manager.${data.manager}` as MessageKey)}
              {data.version ? ` ${data.version}` : ''}
            </span>
            <span className="ml-auto">
              {t('ui3.system.svc.shown', { shown: rows.length, total: units.length })}
            </span>
          </Counters>
        ) : undefined
      }
      className="flex-1"
    >
      {error && data && <ErrorLine text={error} onRetry={refresh} retrying={loading} />}
      {problems.length > 0 && filter !== 'problems' && (
        <button
          type="button"
          onClick={() => setFilter('problems')}
          className="flex h-(--h-md) shrink-0 items-center gap-2 border-b border-destructive/30 bg-destructive/5 px-(--pad-x) text-left text-body text-destructive hover:bg-destructive/10"
        >
          <CircleAlert className="size-(--icon) shrink-0" aria-hidden />
          <span className="min-w-0 flex-1 truncate">
            {t('svc.problemsBanner', { n: problems.length })}:{' '}
            <span className="font-mono">{problems.map((u) => u.name).join(', ')}</span>
          </span>
        </button>
      )}
      {table}
    </Panel>
  );

  const detail = unit && data && (
    <ServiceDetails
      key={unit.name}
      sessionId={sessionId}
      tabId={tabId}
      unit={unit}
      list={data}
      cpu={rates.get(unit.name) ?? null}
      onAction={(action) => act(unit, action)}
      onBack={compact ? () => setSelected(null) : undefined}
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <PanelLayout>
        {compact ? (
          detail || list
        ) : (
          // The details follow the selection: there while a service is selected, gone when not.
          <DetailsSplit
            id="server.services.details"
            label={t('svc.details')}
            defaultSize={DETAILS_W}
            open={!!detail}
          >
            {list}
            {detail}
          </DetailsSplit>
        )}
      </PanelLayout>
      {runner.dialog}
    </div>
  );
}

const isActive = (u: ServiceUnit) => u.activeState === 'active' || u.activeState === 'reloading';

/** Opens the unit file in the built-in editor over SFTP (starts the files view if needed). */
async function editUnitFile(tabId: string, sessionId: string, unitName: string, path: string) {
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
      where: unitName,
    });
  } catch (e) {
    toast.error(describeSystemError(e));
  }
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
        maxWidth: 360,
        pinned: true,
        cell: (u) => <span className="font-mono">{u.name}</span>,
        sortValue: (u) => u.name,
        filterValue: (u) => `${u.name} ${u.description}`,
        cellTitle: (u) => u.description || u.name,
      },
      {
        id: 'state',
        header: t('svc.col.active'),
        width: 120,
        cell: (u) => <StateText tone={stateTone(u)}>{u.activeState || DASH}</StateText>,
        sortValue: (u) => u.activeState,
        filterValue: () => '',
      },
    ];
    if (compact) return cols;
    cols.push(
      {
        id: 'description',
        header: t('svc.col.description'),
        width: 220,
        grow: 0.6,
        maxWidth: 480,
        optional: true,
        cell: (u) => u.description,
        sortValue: (u) => u.description,
        filterValue: () => '',
        cellTitle: (u) => u.description,
      },
      {
        id: 'sub',
        header: t('svc.col.sub'),
        width: 100,
        optional: true,
        cell: (u) => u.subState || DASH,
        sortValue: (u) => u.subState,
        filterValue: () => '',
      },
      {
        id: 'boot',
        header: t('svc.col.unitFile'),
        width: 110,
        optional: true,
        cell: (u) => u.unitFileState || DASH,
        sortValue: (u) => u.unitFileState,
        filterValue: () => '',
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
          filterValue: () => '',
        },
        {
          id: 'uptime',
          header: t('svc.col.uptime'),
          width: 110,
          align: 'end',
          optional: true,
          cell: (u) => (u.activeForSecs == null ? DASH : duration(u.activeForSecs)),
          sortValue: (u) => u.activeForSecs ?? -1,
          filterValue: () => '',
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
          filterValue: () => '',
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
          filterValue: () => '',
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
          filterValue: () => '',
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
  onAction,
  onBack,
}: {
  sessionId: string;
  tabId: string;
  unit: ServiceUnit;
  list: ServiceList;
  cpu: number | null;
  onAction: (action: ServiceAction) => Promise<boolean>;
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
    const ok = await onAction(action);
    setBusy(null);
    if (ok) load();
  };

  const active = isActive(unit);
  const enabled = isEnabled(unit);
  const path = detail?.unit.fragmentPath ?? unit.fragmentPath;

  const editConfig = () => path && editUnitFile(tabId, sessionId, unit.name, path);
  const d = detail;

  /** One button of the unit's actions (`ToolbarActions` folds what does not fit into «…»). */
  const op = (
    action: ServiceAction,
    icon: React.ReactNode,
    show: boolean,
    look: { variant?: 'primary' | 'danger'; separatorBefore?: boolean } = {},
  ): ToolbarAction[] =>
    show
      ? [
          {
            id: action,
            label: t(`svc.action.${action}` as MessageKey),
            icon,
            busy: busy === action,
            disabled: busy !== null,
            pinned: look.variant === 'primary',
            ...look,
            onSelect: () => void run(action),
          },
        ]
      : [];
  const canReload = active && support.reload && d?.canReload !== false;
  const canEnable = support.enable && !enabled && canToggleBoot(unit);
  const canDisable = support.enable && enabled && canToggleBoot(unit);
  // One main action: start a stopped unit, restart a running one. Stopping (and turning
  // off the boot start of a unit the access depends on) is apart, in the danger tone.
  const ops: ToolbarAction[] = [
    ...(active
      ? op('restart', <RotateCw />, true, { variant: 'primary' })
      : op('start', <Play />, true, { variant: 'primary' })),
    ...(active ? [] : op('restart', <RotateCw />, true)),
    ...op('reload', <RotateCcw />, canReload),
    ...op('enable', <ToggleRight />, canEnable),
    ...op('disable', <ToggleLeft />, canDisable && !unit.accessCritical),
    ...op('resetFailed', <Eraser />, support.resetFailed && unit.activeState === 'failed'),
    ...(path
      ? [
          {
            id: 'edit',
            label: t('svc.editConfig'),
            icon: <FilePen />,
            onSelect: () => void editConfig(),
          },
        ]
      : []),
    ...op('stop', <Square />, active, { variant: 'danger', separatorBefore: true }),
    ...op('disable', <ToggleLeft />, canDisable && unit.accessCritical, {
      variant: 'danger',
      separatorBefore: !active,
    }),
  ];

  const timers = d?.deps.triggeredBy.filter((n) => n.endsWith('.timer')) ?? [];
  return (
    <Panel
      aria-label={unit.name}
      title={
        <span className="flex min-w-0 items-center gap-2">
          {onBack && (
            <IconButton label={t('sys.back')} icon={<ArrowLeft size={16} />} onClick={onBack} />
          )}
          <span className="truncate font-mono" title={unit.name}>
            {unit.name}
          </span>
        </span>
      }
      description={
        <StateText tone={stateTone(unit)}>
          {unit.activeState}
          {unit.subState ? ` (${unit.subState})` : ''}
        </StateText>
      }
      actions={
        <IconButton
          label={t('caps.refresh')}
          icon={<RefreshCw size={16} className={cn(loading && 'animate-spin')} />}
          onClick={() => load()}
        />
      }
      toolbar={
        <Toolbar label={t('ui3.system.svc.actions')} bordered={false}>
          <ToolbarActions actions={ops} />
        </Toolbar>
      }
      className="flex-1"
    >
      <div className="flex shrink-0 flex-col gap-2 px-(--pad-x) pt-3">
        {unit.description && (
          <p className="text-caption text-muted-foreground">{unit.description}</p>
        )}
        {unit.accessCritical && <Note tone="warn">{t('svc.accessCritical')}</Note>}
        {/* ── s7a: links ── */}
        {(list.manager === 'systemd' || timers.length > 0) && (
          <div className="flex flex-wrap gap-1.5">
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
            {timers.map((timer) => (
              <LinkButton
                key={timer}
                tabId={tabId}
                sessionId={sessionId}
                label={t('links.openTimer', { timer })}
                intent={{ section: 'scheduler', timer }}
              />
            ))}
          </div>
        )}
        {/* ── end s7a ── */}
        <SegmentedTabs
          compact
          aria-label={t('svc.details')}
          value={tab}
          onChange={setTab}
          className="self-start"
          items={[
            { value: 'info', label: t('svc.tab.info') },
            ...(support.dependencies ? [{ value: 'deps' as const, label: t('svc.tab.deps') }] : []),
            { value: 'file', label: t('svc.tab.file') },
            ...(list.manager === 'systemd'
              ? [{ value: 'journal' as const, label: t('svc.tab.journal') }]
              : []),
          ]}
        />
      </div>
      {/* The details body is the one scroll area of the panel (long unit files scroll
          sideways inside their own block, not the whole pane). */}
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-(--pad-x) py-3">
        {error && (
          <ErrorLine
            text={error}
            onRetry={() => load()}
            retrying={loading}
            className="rounded-lg border"
          />
        )}
        {!d ? (
          // First load: the label/value rows' shape, not a spinner.
          !error && <DetailsSkeleton rows={10} className="p-0" />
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
              <pre className="rounded-lg bg-muted p-2 font-mono text-mono break-words whitespace-pre-wrap">
                {d.statusOutput}
              </pre>
            )}
            <pre className="overflow-x-auto rounded-lg bg-muted p-2 font-mono text-mono whitespace-pre">
              {d.unitFile || t('svc.noFile')}
            </pre>
            {d.unitFileTruncated && <Note>{t('svc.fileTruncated')}</Note>}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <Note>{t('svc.journalNote')}</Note>
            {d.journal.length === 0 ? (
              <p className="text-caption text-muted-foreground">{t('svc.journalEmpty')}</p>
            ) : (
              <pre className="rounded-lg bg-muted p-2 font-mono text-mono break-words whitespace-pre-wrap">
                {d.journal.join('\n')}
              </pre>
            )}
          </div>
        )}
      </div>
    </Panel>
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
    return <p className="text-caption text-muted-foreground">{t('svc.noDeps')}</p>;
  return (
    <div className="flex flex-col gap-3">
      {groups.map(([k, label]) => (
        <div key={k}>
          <div className="mb-1 text-caption font-medium text-muted-foreground">
            {t(label)} · {detail.deps[k].length}
          </div>
          <ul className="flex flex-wrap gap-1">
            {detail.deps[k].map((n) => (
              <li key={n} className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-mono">
                {n}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
