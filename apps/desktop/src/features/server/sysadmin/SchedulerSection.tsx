import { useEffect, useMemo, useState } from 'react';
import {
  CalendarClock,
  Pause,
  Pencil,
  Play,
  Plus,
  Power,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import type {
  CalendarRuns,
  CommandOutput,
  CronCheck,
  CronEntry,
  CronTable,
  SchedulerOverview,
  TimerUnit,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { Dialog, DialogActions } from '../../../components/Dialog';
import { Field, TextInput } from '../../../components/Field';
import { t, type MessageKey } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Badge } from '../../../shared/ui/badge';
import { EmptyState } from '../../../shared/ui/empty-state';
import { DetailsSplit } from '../../../shared/ui/details-split';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import { SearchInput } from '../../../shared/ui/search-input';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { ChartSkeleton } from '../../../shared/ui/skeletons';
import { StatusIndicator, type Status } from '../../../shared/ui/status-indicator';
import { ToolbarSpacer } from '../../../shared/ui/toolbar';
import type { SectionViewProps } from '../sections';
import { sysadminApi } from './api';
import { describeCron, describeTimerRule, presetExpression, type Preset } from './cronText';
import {
  Detail,
  ErrorPanel,
  Notice,
  SudoControl,
  Toolbar,
  formatTime,
  runAction,
  useRemote,
  useServer,
} from './common';
// ── s7a: links ──
import type { CtxItem } from '../../../app/contextMenu';
import { linkItem, useIntent } from '../links/links';
// ── end s7a ──

type View = 'table' | 'calendar';

/** One row of the table: a cron job or a systemd timer. */
export interface JobRow {
  id: string;
  kind: 'cron' | 'timer';
  source: string;
  name: string;
  schedule: string;
  description: string;
  command: string;
  user: string;
  /** The schedule in words ('' when it cannot be put in words: the raw text is shown). */
  human: string;
  /** The next run, only when the server computes it reliably (else null, shown «—»). */
  next: number | null;
  /** Why there is no next run (shown in the cell's tooltip / instead of «—»). */
  nextNote: string | null;
  last: number | null;
  enabled: boolean;
  /** Raw state words (systemd `active · enabled`, cron enabled/disabled). */
  state: string;
  status: Status;
  /** The last run's result (systemd only; cron keeps none). */
  result: { status: Status; text: string } | null;
  table?: CronTable;
  entry?: CronEntry;
  timer?: TimerUnit;
}

function sourceLabel(table: CronTable): string {
  switch (table.source.kind) {
    case 'user':
      return t('sched.src.user', { owner: table.source.owner });
    case 'system':
      return table.source.path;
    case 'periodic':
      return table.source.path;
  }
}

function timerStatus(tm: TimerUnit, enabled: boolean): Status {
  if (tm.activeState === 'failed' || tm.lastResult === 'failed') return 'error';
  if (!enabled) return 'stopped';
  if (tm.activeState === 'active') return 'ok';
  if (tm.activeState === 'activating' || tm.activeState === 'reloading') return 'connecting';
  return 'stopped';
}

function timerResult(tm: TimerUnit): JobRow['result'] {
  if (!tm.lastRun || !tm.lastResult) return null;
  return tm.lastResult === 'success'
    ? { status: 'ok', text: t('ui3.security.sched.result.success') }
    : { status: 'error', text: tm.lastResult };
}

/**
 * Cron tables and timers as one list (ТЗ §17, §32: name, command, schedule in
 * words and raw, user, state, last run and result, next run). The next run is
 * shown only when it is known for sure: cron's from the core (an enabled entry
 * and a cron daemon present), a timer's from systemd while the timer is active.
 */
export function jobRows(ov: SchedulerOverview): JobRow[] {
  const rows: JobRow[] = [];
  for (const table of ov.tables) {
    for (const e of table.entries) {
      const next = e.enabled && ov.cronAvailable ? (e.nextRuns[0] ?? null) : null;
      rows.push({
        id: `cron|${JSON.stringify(table.source)}|${e.line}`,
        kind: 'cron',
        source: sourceLabel(table),
        name: e.comment ?? e.command.split(/\s+/)[0]?.split('/').pop() ?? '',
        schedule: e.schedule,
        description: describeCron(e.schedule),
        human: describeCron(e.schedule),
        command: e.command,
        user: e.user,
        next,
        nextNote: !e.enabled
          ? t('ui3.security.sched.next.disabled')
          : e.atBoot
            ? t('ui3.security.sched.next.atBoot')
            : !ov.cronAvailable
              ? t('ui3.security.sched.next.noCron')
              : next === null
                ? t('ui3.security.sched.next.unknown')
                : null,
        last: null,
        enabled: e.enabled,
        state: e.enabled ? t('sched.enabled') : t('sched.disabled'),
        status: e.enabled ? 'ok' : 'stopped',
        result: null,
        table,
        entry: e,
      });
    }
  }
  for (const tm of ov.timers) {
    const enabled = tm.unitFileState !== 'disabled' && tm.unitFileState !== 'masked';
    const next = tm.activeState === 'active' ? tm.nextRun : null;
    rows.push({
      id: `timer|${tm.name}`,
      kind: 'timer',
      source: 'systemd',
      name: tm.name,
      schedule: tm.schedule.join('; '),
      description: tm.description,
      human: tm.schedule.map(describeTimerRule).filter(Boolean).join('; '),
      command: tm.command,
      user: tm.user || 'root',
      next,
      nextNote:
        next !== null
          ? null
          : tm.activeState !== 'active'
            ? t('ui3.security.sched.next.inactive')
            : t('ui3.security.sched.next.unknown'),
      last: tm.lastRun,
      enabled,
      state: `${tm.activeState} · ${tm.unitFileState}${tm.lastResult && tm.lastResult !== 'success' ? ` · ${tm.lastResult}` : ''}`,
      status: timerStatus(tm, enabled),
      result: timerResult(tm),
      timer: tm,
    });
  }
  return rows;
}

/**
 * Scheduler (ТЗ §17): cron (user crontabs, /etc/crontab, cron.d, periodic
 * directories) and systemd timers in a table and a week calendar, with the
 * cron builder, edit, enable/disable, delete and «run now».
 */
export default function SchedulerSection({ sessionId, tabId }: SectionViewProps) {
  const [view, setView] = useState<View>('table');
  // ── s7a: links ── a timer (from its service) or a kind of jobs to show
  const [seed, setSeed] = useState<{ n: number; filter?: string; select?: string }>({ n: 0 });
  useIntent(tabId, 'scheduler', (i) => {
    setView(i.tab === 'calendar' ? 'calendar' : 'table');
    if (i.timer) {
      const name = i.timer.endsWith('.timer') ? i.timer : `${i.timer}.timer`;
      setSeed((s) => ({ n: s.n + 1, select: `timer|${name}` }));
    } else if (i.tab === 'timers' || i.tab === 'cron') {
      setSeed((s) => ({ n: s.n + 1, filter: i.tab === 'timers' ? '.timer' : '' }));
    }
  });
  /** A job's links: a timer → its service and journal; cron → the cron journal. */
  const jobLinks = (r: JobRow): CtxItem[] =>
    r.kind === 'timer' && r.timer
      ? [
          linkItem(
            tabId,
            sessionId,
            { section: 'services', unit: r.timer.service },
            t('links.openService', { unit: r.timer.service }),
          ),
          linkItem(
            tabId,
            sessionId,
            {
              section: 'logs',
              source: { type: 'journal', unit: r.timer.service },
              title: r.timer.service,
            },
            t('links.liveJournal'),
          ),
        ]
      : [
          linkItem(
            tabId,
            sessionId,
            { section: 'logs', source: { type: 'journal', unit: cronUnit(caps) }, title: 'cron' },
            t('links.cronJournal'),
          ),
        ];
  // ── end s7a ──
  const { caps, sudo, sudoKey } = useServer(sessionId);
  const data = useRemote(caps ? `${sessionId}|${sudoKey}` : null, () =>
    sysadminApi.sched(sessionId, sudo),
  );
  const ov = data.data;
  const rows = useMemo(() => (ov ? jobRows(ov) : []), [ov]);
  const [editing, setEditing] = useState<null | { table?: CronTable; entry?: CronEntry }>(null);
  const [output, setOutput] = useState<null | { title: string; out: CommandOutput }>(null);
  const editable = ov?.tables.filter((tb) => tb.editable) ?? [];
  const reload = () => void data.reload();

  const cronEdit = async (
    table: CronTable,
    edit: Parameters<typeof sysadminApi.cronEdit>[3],
    done: string,
  ) => {
    if (table.source.kind !== 'user') return false;
    const owner = table.source.owner;
    const r = await runAction(
      (c) => sysadminApi.cronEdit(sessionId, owner, table.checksum, edit, sudo, c),
      done,
    );
    if (r !== null) reload();
    return r !== null;
  };
  const run = async (row: JobRow) => {
    if (row.kind === 'timer' && row.timer) {
      const unit = row.timer.service;
      const r = await runAction(
        (c) => sysadminApi.timerAction(sessionId, unit, 'run', sudo, c),
        t('sched.started'),
      );
      if (r !== null) reload();
      return;
    }
    if (!row.table || !row.entry) return;
    const target = {
      source: row.table.source,
      checksum: row.table.checksum,
      line: row.entry.line,
      command: row.entry.command,
    };
    const out = await runAction((c) => sysadminApi.cronRun(sessionId, target, sudo, c));
    if (out) setOutput({ title: row.command, out });
  };
  const toggle = async (row: JobRow) => {
    if (row.kind === 'timer' && row.timer) {
      const name = row.timer.name;
      const action = row.enabled ? 'disable' : 'enable';
      const r = await runAction(
        (c) => sysadminApi.timerAction(sessionId, name, action, sudo, c),
        t(row.enabled ? 'sched.timerDisabled' : 'sched.timerEnabled'),
      );
      if (r !== null) reload();
    } else if (row.table && row.entry) {
      await cronEdit(
        row.table,
        { op: 'setEnabled', line: row.entry.line, enabled: !row.enabled },
        t(row.enabled ? 'sched.jobDisabled' : 'sched.jobEnabled'),
      );
    }
  };
  const remove = (row: JobRow) => {
    if (row.table && row.entry) {
      void cronEdit(row.table, { op: 'delete', line: row.entry.line }, t('sched.jobDeleted'));
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <Toolbar label={t('section.scheduler')}>
        <SegmentedTabs<View>
          compact
          aria-label={t('section.scheduler')}
          value={view}
          onChange={setView}
          items={[
            { value: 'table', label: t('sched.view.table'), count: ov ? rows.length : undefined },
            { value: 'calendar', label: t('sched.view.calendar') },
          ]}
        />
        <ToolbarSpacer />
        <SudoControl sessionId={sessionId} />
        <Button
          variant="primary"
          icon={<Plus size={16} />}
          disabled={editable.length === 0}
          title={editable.length === 0 ? t('sched.noEditable') : undefined}
          onClick={() => setEditing({})}
        >
          {t('sched.newJob')}
        </Button>
        <IconButton
          label={t('sa.refresh')}
          icon={<RefreshCw />}
          busy={data.status === 'loading'}
          onClick={reload}
        />
      </Toolbar>
      <PanelLayout>
        {data.status === 'error' && !ov ? (
          <Panel className="flex-1">
            <ErrorPanel error={data.error} onRetry={reload} />
          </Panel>
        ) : (
          <>
            {ov && data.status === 'error' && (
              <ErrorPanel variant="inline" error={data.error} onRetry={reload} />
            )}
            {ov && <Notes ov={ov} />}
            {view === 'table' ? (
              <JobsTable
                key={seed.n}
                initialFilter={seed.filter}
                initialSelect={seed.select}
                links={jobLinks}
                rows={rows}
                loading={!ov}
                onRun={(r) => void run(r)}
                onToggle={(r) => void toggle(r)}
                onEdit={(r) => setEditing({ table: r.table, entry: r.entry })}
                onDelete={remove}
              />
            ) : ov ? (
              <CalendarView sessionId={sessionId} ov={ov} rows={rows} />
            ) : (
              <Panel className="flex-1">
                <ChartSkeleton />
              </Panel>
            )}
          </>
        )}
      </PanelLayout>
      {editing && ov && (
        <CronDialog
          ov={ov}
          tables={editable}
          table={editing.table}
          entry={editing.entry}
          onClose={() => setEditing(null)}
          onSave={(table, edit, done) => cronEdit(table, edit, done)}
        />
      )}
      {output && (
        <Dialog
          open
          width={640}
          title={t('sched.runOutput')}
          description={output.title}
          onClose={() => setOutput(null)}
          footer={
            <DialogActions
              primary={{ label: t('sa.close'), onClick: () => setOutput(null) }}
              cancel={() => setOutput(null)}
            />
          }
        >
          <p className="mb-2 text-body">
            {t('sched.exitCode', { code: output.out.exitCode ?? '—', ms: output.out.durationMs })}
          </p>
          <pre className="rounded-lg bg-muted p-2 font-mono text-mono break-all whitespace-pre-wrap select-text">
            {output.out.stdout || output.out.stderr
              ? `${output.out.stdout}${output.out.stderr}`
              : t('sched.noOutput')}
          </pre>
          {output.out.truncated && <Notice tone="warn">{t('sa.truncated')}</Notice>}
        </Dialog>
      )}
    </div>
  );
}

function Notes({ ov }: { ov: SchedulerOverview }) {
  const errors = ov.tables.filter((tb) => tb.error);
  if (ov.cronAvailable && ov.timersAvailable && errors.length === 0 && !ov.truncated) return null;
  return (
    <div className="flex shrink-0 flex-col gap-1">
      {!ov.cronAvailable && <Notice>{t('sched.noCron')}</Notice>}
      {!ov.timersAvailable && <Notice>{t('sched.noTimers')}</Notice>}
      {errors.map((tb) => (
        <Notice key={JSON.stringify(tb.source)} tone="warn">
          {t('sched.tableError', { table: sourceLabel(tb), error: tb.error ?? '' })}
        </Notice>
      ))}
      {ov.truncated && <Notice tone="warn">{t('sa.truncated')}</Notice>}
    </div>
  );
}

function JobsTable({
  rows,
  loading,
  onRun,
  onToggle,
  onEdit,
  onDelete,
  // ── s7a: links ──
  initialFilter,
  initialSelect,
  links,
  // ── end s7a ──
}: {
  // ── s7a: links ──
  initialFilter?: string;
  /** A row id to select (`timer|apt-daily.timer`). */
  initialSelect?: string;
  links?: (r: JobRow) => CtxItem[];
  // ── end s7a ──
  rows: JobRow[];
  /** The first load: skeleton rows under the real header. */
  loading: boolean;
  onRun: (r: JobRow) => void;
  onToggle: (r: JobRow) => void;
  onEdit: (r: JobRow) => void;
  onDelete: (r: JobRow) => void;
}) {
  const [filter, setFilter] = useState(initialFilter ?? '');
  // ── s7a: links ──
  const [selected, setSelected] = useState<string[]>(initialSelect ? [initialSelect] : []);
  const [focused, setFocused] = useState<string | null>(initialSelect ?? null);
  // ── end s7a ──
  const columns = useMemo<DataTableColumn<JobRow>[]>(
    () => [
      {
        id: 'name',
        header: t('sched.col.name'),
        width: 200,
        grow: 0.5,
        maxWidth: 320,
        pinned: true,
        cell: (r) => (
          <span className="flex min-w-0 items-center gap-1">
            <Badge variant="secondary" className="shrink-0">
              {r.kind === 'timer' ? 'timer' : 'cron'}
            </Badge>
            <span className={cn('truncate', !r.enabled && 'text-muted-foreground')}>{r.name}</span>
          </span>
        ),
        sortValue: (r) => r.name,
        filterValue: (r) => `${r.name} ${r.source} ${r.description}`,
        cellTitle: (r) => `${r.name} — ${r.source}`,
      },
      {
        id: 'when',
        header: t('ui3.security.sched.col.when'),
        width: 200,
        grow: 0.5,
        maxWidth: 340,
        cell: (r) => r.human || <span className="font-mono text-mono">{r.schedule}</span>,
        sortValue: (r) => r.human || r.schedule,
        cellTitle: (r) => (r.human ? `${r.human}\n${r.schedule}` : r.schedule),
      },
      {
        id: 'schedule',
        header: t('ui3.security.sched.col.raw'),
        width: 140,
        maxWidth: 280,
        className: 'font-mono text-mono',
        selectable: true,
        cell: (r) => r.schedule,
        sortValue: (r) => r.schedule,
      },
      {
        id: 'command',
        header: t('sched.col.command'),
        width: 240,
        grow: 1,
        maxWidth: 560,
        className: 'font-mono text-mono',
        selectable: true,
        cell: (r) => r.command,
        sortValue: (r) => r.command,
        cellTitle: (r) => r.command,
      },
      {
        id: 'user',
        header: t('sched.col.user'),
        width: 90,
        cell: (r) => r.user,
        sortValue: (r) => r.user,
      },
      {
        id: 'state',
        header: t('sched.col.state'),
        width: 150,
        cell: (r) => <StatusIndicator status={r.status} label={r.state} />,
        sortValue: (r) => r.state,
      },
      {
        id: 'last',
        header: t('sched.col.last'),
        width: 150,
        optional: true,
        cell: (r) => formatTime(r.last),
        cellTitle: (r) =>
          r.last === null && r.kind === 'cron' ? t('ui3.security.sched.last.cron') : undefined,
        sortValue: (r) => r.last ?? 0,
        descFirst: true,
      },
      {
        id: 'result',
        header: t('ui3.security.sched.col.result'),
        width: 120,
        optional: true,
        cell: (r) =>
          r.result ? (
            <StatusIndicator status={r.result.status} label={r.result.text} />
          ) : (
            <span className="text-subtle-foreground">—</span>
          ),
        cellTitle: (r) =>
          r.result
            ? undefined
            : r.kind === 'cron'
              ? t('ui3.security.sched.last.cron')
              : t('ui3.security.sched.result.never'),
        sortValue: (r) => r.result?.text ?? '',
      },
      {
        id: 'next',
        header: t('sched.col.next'),
        width: 150,
        cell: (r) =>
          r.next !== null ? (
            formatTime(r.next)
          ) : (
            <span className="text-subtle-foreground">
              {r.entry?.atBoot && r.enabled ? t('ui3.security.sched.next.atBootShort') : '—'}
            </span>
          ),
        cellTitle: (r) => r.nextNote ?? undefined,
        sortValue: (r) => r.next ?? Number.MAX_SAFE_INTEGER,
      },
      {
        id: 'source',
        header: t('sched.col.source'),
        width: 160,
        optional: true,
        defaultHidden: true,
        cell: (r) => r.source,
        sortValue: (r) => r.source,
      },
      {
        id: 'actions',
        header: '',
        width: 132,
        resizable: false,
        cell: (r) => (
          <span className="flex items-center gap-0.5">
            <IconButton label={t('sched.runNow')} icon={<Play />} onClick={() => onRun(r)} />
            {(r.kind === 'timer' || r.table?.editable) && (
              <IconButton
                label={r.enabled ? t('sched.disable') : t('sched.enable')}
                icon={r.enabled ? <Pause /> : <Power />}
                onClick={() => onToggle(r)}
              />
            )}
            {r.table?.editable && (
              <>
                <IconButton label={t('sched.edit')} icon={<Pencil />} onClick={() => onEdit(r)} />
                <IconButton
                  label={t('sched.delete')}
                  icon={<Trash2 />}
                  variant="danger"
                  onClick={() => onDelete(r)}
                />
              </>
            )}
          </span>
        ),
      },
    ],
    [onRun, onToggle, onEdit, onDelete],
  );
  const menu = (rs: JobRow[]): CtxItem[] => {
    const r = rs[0];
    if (!r || rs.length !== 1) return [];
    const editable = !!r.table?.editable;
    return [
      { label: t('sched.runNow'), action: () => onRun(r) },
      (r.kind === 'timer' || editable) && {
        label: r.enabled ? t('sched.disable') : t('sched.enable'),
        action: () => onToggle(r),
      },
      editable && { label: t('sched.edit'), action: () => onEdit(r) },
      ...(links ? ['separator' as const, ...links(r)] : []),
      editable && 'separator',
      editable && { label: t('sched.delete'), action: () => onDelete(r) },
    ];
  };
  // The details follow the selection: one job selected — its pane; none or several — none.
  const current = selected.length === 1 ? (rows.find((r) => r.id === selected[0]) ?? null) : null;
  const clear = () => {
    setSelected([]);
    setFocused(null);
  };
  const table = (
    <Panel
      className="flex-1"
      toolbar={
        <Toolbar label={t('sched.view.table')} bordered={false}>
          <SearchInput
            value={filter}
            onValueChange={setFilter}
            placeholder={t('sa.filter')}
            className="w-64 min-w-32 shrink"
          />
        </Toolbar>
      }
    >
      <DataTable
        className="min-h-0 flex-1"
        label={t('sched.view.table')}
        tableId="sysadmin-jobs"
        rows={rows}
        columns={columns}
        getRowId={(r) => r.id}
        filterText={filter}
        // ── s7a: links ──
        selected={selected}
        focused={focused}
        onSelectionChange={(sel, f) => {
          setSelected(sel);
          setFocused(f);
        }}
        contextMenu={menu}
        // ── end s7a ──
        typeahead={(r) => r.name}
        loading={loading}
        empty={
          filter ? (
            <EmptyState
              icon={<CalendarClock />}
              title={t('ui4.admin.noMatch')}
              action={
                <Button variant="secondary" onClick={() => setFilter('')}>
                  {t('ui4.admin.resetFilter')}
                </Button>
              }
            />
          ) : (
            <EmptyState icon={<CalendarClock />} title={t('sched.noJobs')} />
          )
        }
      />
    </Panel>
  );
  return (
    <DetailsSplit
      direction="horizontal"
      id="sysadmin-job-details"
      defaultSize={340}
      minSize={280}
      maxSize={560}
      minOtherSize={420}
      details={
        current && (
          <JobDetails
            key={current.id}
            row={current}
            onRun={onRun}
            onToggle={onToggle}
            onEdit={onEdit}
            onDelete={onDelete}
            onClose={clear}
          />
        )
      }
    >
      {table}
    </DetailsSplit>
  );
}

/** One job in full: when, what, as whom, the last and next runs, and its actions. */
function JobDetails({
  row,
  onRun,
  onToggle,
  onEdit,
  onDelete,
  onClose,
}: {
  row: JobRow;
  onRun: (r: JobRow) => void;
  onToggle: (r: JobRow) => void;
  onEdit: (r: JobRow) => void;
  onDelete: (r: JobRow) => void;
  onClose: () => void;
}) {
  const editable = !!row.table?.editable;
  const toggleable = row.kind === 'timer' || editable;
  return (
    <Panel
      className="flex-1"
      aria-label={t('ui3.security.sched.details')}
      title={row.name}
      description={<Badge variant="secondary">{row.kind === 'timer' ? 'timer' : 'cron'}</Badge>}
      actions={<IconButton label={t('sa.close')} icon={<X />} onClick={onClose} />}
      padded
      scroll
      bodyClassName="gap-3"
    >
      <StatusIndicator status={row.status} label={row.state} />
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" icon={<Play size={16} />} onClick={() => onRun(row)}>
          {t('sched.runNow')}
        </Button>
        {editable && (
          <Button icon={<Pencil size={16} />} onClick={() => onEdit(row)}>
            {t('sched.edit')}
          </Button>
        )}
        {toggleable && (
          <Button
            variant={row.enabled ? 'danger' : 'secondary'}
            icon={row.enabled ? <Pause size={16} /> : <Power size={16} />}
            onClick={() => onToggle(row)}
          >
            {row.enabled ? t('sched.disable') : t('sched.enable')}
          </Button>
        )}
        {editable && (
          <Button
            variant="danger"
            icon={<Trash2 size={16} />}
            onClick={() => onDelete(row)}
          >
            {t('sched.delete')}
          </Button>
        )}
      </div>
      <dl className="flex flex-col gap-1">
        <Detail k={t('ui3.security.sched.col.when')}>{row.human || '—'}</Detail>
        <Detail k={t('ui3.security.sched.col.raw')}>
          <span className="font-mono text-mono">{row.schedule}</span>
        </Detail>
        <Detail k={t('sched.col.command')}>
          <span className="font-mono text-mono">{row.command}</span>
        </Detail>
        <Detail k={t('sched.col.user')}>{row.user || '—'}</Detail>
        <Detail k={t('sched.col.last')}>
          {row.last === null && row.kind === 'cron'
            ? t('ui3.security.sched.last.cron')
            : formatTime(row.last)}
        </Detail>
        <Detail k={t('ui3.security.sched.col.result')}>
          {row.result ? (
            <StatusIndicator status={row.result.status} label={row.result.text} />
          ) : row.kind === 'cron' ? (
            '—'
          ) : (
            t('ui3.security.sched.result.never')
          )}
        </Detail>
        <Detail k={t('sched.col.next')}>
          {row.next !== null ? formatTime(row.next) : (row.nextNote ?? '—')}
        </Detail>
        <Detail k={t('sched.col.source')}>{row.source}</Detail>
        {row.description && row.description !== row.name && (
          <Detail k={t('ui3.security.sched.description')}>{row.description}</Detail>
        )}
      </dl>
    </Panel>
  );
}

// ---- calendar ------------------------------------------------------------------------------

const HOURS = Array.from({ length: 24 }, (_, i) => i);

/** Hours (0 = the hour the server read started in) of the next week with runs, per job. */
export function weekCells(
  ov: SchedulerOverview,
  rows: JobRow[],
  calendars: CalendarRuns[],
): Map<number, JobRow[]> {
  const hour0 = Math.floor(ov.serverNow / 3_600_000);
  const cells = new Map<number, JobRow[]>();
  const add = (h: number, r: JobRow) => {
    if (h < 0 || h >= 168) return;
    const list = cells.get(h) ?? [];
    if (!list.includes(r)) list.push(r);
    cells.set(h, list);
  };
  const runsOf = new Map(calendars.map((c) => [c.expression, c.runs]));
  for (const r of rows) {
    if (!r.enabled) continue;
    if (r.entry) r.entry.weekHours.forEach((h) => add(h, r));
    if (r.timer) {
      const runs = r.timer.schedule.flatMap((s) => runsOf.get(s) ?? []);
      const all = runs.length > 0 ? runs : r.timer.nextRun ? [r.timer.nextRun] : [];
      all.forEach((ms) => add(Math.floor(ms / 3_600_000) - hour0, r));
    }
  }
  return cells;
}

function CalendarView({
  sessionId,
  ov,
  rows,
}: {
  sessionId: string;
  ov: SchedulerOverview;
  rows: JobRow[];
}) {
  const exprs = useMemo(
    () => [...new Set(ov.timers.flatMap((tm) => tm.schedule.filter((s) => !/^On\w+Sec=/.test(s))))],
    [ov],
  );
  const cal = useRemote(exprs.length > 0 ? `${sessionId}|${exprs.join('\n')}` : null, () =>
    sysadminApi.calendar(sessionId, exprs),
  );
  const cells = useMemo(() => weekCells(ov, rows, cal.data ?? []), [ov, rows, cal.data]);
  const [picked, setPicked] = useState<number | null>(null);
  const offsetMs = ov.utcOffsetMinutes * 60_000;
  const hour0 = Math.floor(ov.serverNow / 3_600_000);
  // Server-local midnight of today, as an absolute hour index.
  const localNow = new Date(ov.serverNow + offsetMs);
  const dayStart = hour0 - localNow.getUTCHours();
  const days = Array.from({ length: 8 }, (_, d) => dayStart + d * 24);
  const max = Math.max(1, ...[...cells.values()].map((l) => l.length));
  const inHour = picked !== null ? (cells.get(picked) ?? []) : [];
  return (
    <>
      <Panel className="flex-1" padded scroll bodyClassName="gap-3 overflow-auto">
        <p className="text-caption text-muted-foreground">
          {t('sched.calendarNote', { offset: formatOffset(ov.utcOffsetMinutes) })}
        </p>
        {cal.status === 'error' && <Notice tone="warn">{t('sched.calendarTimersFailed')}</Notice>}
        <table
          // The hour grid fills the panel's width (fixed layout: 24 equal columns).
          className="w-full min-w-[calc(var(--s-10)*18)] table-fixed border-separate border-spacing-0.5 text-caption"
          aria-label={t('sched.view.calendar')}
        >
          <thead>
            <tr>
              <th className="w-28" />
              {HOURS.map((h) => (
                <th key={h} className="font-normal text-muted-foreground tabular-nums">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {days.map((start) => {
              const date = new Date(start * 3_600_000);
              return (
                <tr key={start}>
                  <th className="truncate pr-2 text-left font-normal whitespace-nowrap text-muted-foreground">
                    {date.toLocaleDateString(undefined, {
                      weekday: 'short',
                      day: 'numeric',
                      month: 'short',
                      timeZone: 'UTC',
                    })}
                  </th>
                  {HOURS.map((h) => {
                    const idx = start + h - hour0;
                    const list = cells.get(idx) ?? [];
                    const past = idx < 0 || idx >= 168;
                    return (
                      <td key={h}>
                        <button
                          type="button"
                          disabled={list.length === 0}
                          aria-label={`${h}:00 — ${list.length}`}
                          title={list.map((r) => r.name).join('\n')}
                          onClick={() => setPicked(idx)}
                          className={cn(
                            'block h-6 w-full rounded-sm',
                            past
                              ? 'bg-transparent'
                              : list.length === 0
                                ? 'bg-muted'
                                : 'bg-primary text-primary-foreground',
                            picked === idx && 'ring-2 ring-ring',
                          )}
                          style={
                            list.length > 0
                              ? { opacity: 0.35 + (0.65 * list.length) / max }
                              : undefined
                          }
                        >
                          {list.length > 1 ? list.length : ''}
                        </button>
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </Panel>
      {/* The hour's jobs: only while an hour is picked. */}
      {picked !== null && (
        <Panel
          aria-label={t('sched.inThisHour')}
          className="max-h-60 shrink-0"
          title={t('sched.inThisHour')}
          description={String(inHour.length)}
          actions={
            <IconButton label={t('sa.close')} icon={<X />} onClick={() => setPicked(null)} />
          }
          padded
          scroll
        >
          <ul className="flex flex-col gap-1 text-body">
            {inHour.map((r) => (
              <li key={r.id} className="flex gap-2">
                <span className="font-medium">{r.name}</span>
                <span className="truncate font-mono text-mono text-muted-foreground">
                  {r.command}
                </span>
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </>
  );
}

function formatOffset(min: number): string {
  const s = min < 0 ? '-' : '+';
  const a = Math.abs(min);
  return `UTC${s}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

// ---- the cron builder --------------------------------------------------------------------

const PRESETS: Preset[] = ['minute', 'hourly', 'daily', 'weekly', 'monthly', 'custom'];

function CronDialog({
  ov,
  tables,
  table,
  entry,
  onClose,
  onSave,
}: {
  ov: SchedulerOverview;
  tables: CronTable[];
  table?: CronTable;
  entry?: CronEntry;
  onClose: () => void;
  onSave: (
    table: CronTable,
    edit: Parameters<typeof sysadminApi.cronEdit>[3],
    done: string,
  ) => Promise<boolean>;
}) {
  const owners = tables.flatMap((tb) => (tb.source.kind === 'user' ? [tb.source.owner] : []));
  const [owner, setOwner] = useState(
    table?.source.kind === 'user'
      ? table.source.owner
      : (owners.find((o) => o === ov.user) ?? owners[0] ?? ''),
  );
  const [preset, setPreset] = useState<Preset>(entry ? 'custom' : 'daily');
  const [opts, setOpts] = useState({ every: 1, hour: 3, minute: 0, weekday: 1, day: 1 });
  const [custom, setCustom] = useState(entry?.schedule ?? '0 3 * * *');
  const [command, setCommand] = useState(entry?.command ?? '');
  const [comment, setComment] = useState('');
  const [check, setCheck] = useState<CronCheck | null>(null);
  const [busy, setBusy] = useState(false);
  const expr = presetExpression(preset, opts) ?? custom;
  useEffect(() => {
    let live = true;
    const id = setTimeout(() => {
      void sysadminApi
        .cronCheck(expr, Date.now(), ov.utcOffsetMinutes)
        .then((c) => live && setCheck(c))
        .catch(() => live && setCheck(null));
    }, 150);
    return () => {
      live = false;
      clearTimeout(id);
    };
  }, [expr, ov.utcOffsetMinutes]);
  const target = tables.find((tb) => tb.source.kind === 'user' && tb.source.owner === owner);
  const num = (v: string, max: number) =>
    Math.min(max, Math.max(0, Number(v.replace(/\D/g, '')) || 0));
  const save = async () => {
    if (!target) return;
    setBusy(true);
    const ok = entry
      ? await onSave(
          target,
          { op: 'update', line: entry.line, schedule: expr, command },
          t('sched.jobSaved'),
        )
      : await onSave(
          target,
          { op: 'add', schedule: expr, command, comment: comment || null },
          t('sched.jobAdded'),
        );
    setBusy(false);
    if (ok) onClose();
  };
  return (
    <Dialog
      open
      width={600}
      title={entry ? t('sched.editJob') : t('sched.newJob')}
      onClose={onClose}
      footer={
        <DialogActions
          primary={{
            label: t('sa.save'),
            busy,
            disabled: !target || !command.trim() || !check?.valid,
            onClick: () => void save(),
          }}
          cancel={onClose}
        />
      }
    >
      <div className="flex flex-col gap-3">
        {!entry && (
          <Field label={t('sched.crontabOf')}>
            {(id) => (
              <Choice
                id={id}
                value={owner}
                onChange={setOwner}
                options={owners.map((o) => ({ value: o, label: o }))}
              />
            )}
          </Field>
        )}
        <Field label={t('sched.when')}>
          {(id) => (
            <Choice
              id={id}
              value={preset}
              onChange={setPreset}
              options={PRESETS.map((p) => ({
                value: p,
                label: t(`sched.preset.${p}` as MessageKey),
              }))}
            />
          )}
        </Field>
        {preset === 'custom' ? (
          <Field label={t('sched.expression')} hint={t('sched.expressionHint')}>
            {(id) => (
              <TextInput
                id={id}
                className="font-mono"
                value={custom}
                onChange={(e) => setCustom(e.target.value)}
              />
            )}
          </Field>
        ) : (
          <div className="flex flex-wrap gap-3">
            {(preset === 'minute' || preset === 'hourly') && (
              <Field label={t(preset === 'minute' ? 'sched.everyMinutes' : 'sched.everyHours')}>
                {(id) => (
                  <TextInput
                    id={id}
                    className="w-20"
                    inputMode="numeric"
                    value={opts.every}
                    onChange={(e) =>
                      setOpts({
                        ...opts,
                        every: Math.max(1, num(e.target.value, preset === 'minute' ? 59 : 23)),
                      })
                    }
                  />
                )}
              </Field>
            )}
            {preset === 'weekly' && (
              <Field label={t('sched.weekday')}>
                {(id) => (
                  <Choice
                    id={id}
                    value={String(opts.weekday)}
                    onChange={(v) => setOpts({ ...opts, weekday: Number(v) })}
                    options={[1, 2, 3, 4, 5, 6, 0].map((d) => ({
                      value: String(d),
                      label: t(`sched.dowLong.${d}` as MessageKey),
                    }))}
                  />
                )}
              </Field>
            )}
            {preset === 'monthly' && (
              <Field label={t('sched.dayOfMonth')}>
                {(id) => (
                  <TextInput
                    id={id}
                    className="w-20"
                    inputMode="numeric"
                    value={opts.day}
                    onChange={(e) =>
                      setOpts({ ...opts, day: Math.max(1, num(e.target.value, 31)) })
                    }
                  />
                )}
              </Field>
            )}
            {(preset === 'daily' || preset === 'weekly' || preset === 'monthly') && (
              <Field label={t('sched.hour')}>
                {(id) => (
                  <TextInput
                    id={id}
                    className="w-20"
                    inputMode="numeric"
                    value={opts.hour}
                    onChange={(e) => setOpts({ ...opts, hour: num(e.target.value, 23) })}
                  />
                )}
              </Field>
            )}
            {preset !== 'minute' && (
              <Field label={t('sched.minute')}>
                {(id) => (
                  <TextInput
                    id={id}
                    className="w-20"
                    inputMode="numeric"
                    value={opts.minute}
                    onChange={(e) => setOpts({ ...opts, minute: num(e.target.value, 59) })}
                  />
                )}
              </Field>
            )}
          </div>
        )}
        <div className="rounded-lg bg-muted p-2 text-body" aria-live="polite">
          <div className="font-mono text-mono">{expr}</div>
          {check && !check.valid ? (
            <div className="text-destructive">{check.error}</div>
          ) : (
            <>
              <div>{describeCron(expr)}</div>
              {check && check.nextRuns.length > 0 && (
                <div className="text-caption text-muted-foreground">
                  {t('sched.nextRuns')}:{' '}
                  {check.nextRuns
                    .slice(0, 5)
                    .map((ms) => new Date(ms).toLocaleString())
                    .join(' · ')}
                </div>
              )}
            </>
          )}
        </div>
        <Field label={t('sched.col.command')}>
          {(id) => (
            <TextInput
              id={id}
              className="font-mono"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
            />
          )}
        </Field>
        {!entry && (
          <Field label={t('sched.comment')}>
            {(id) => (
              <TextInput id={id} value={comment} onChange={(e) => setComment(e.target.value)} />
            )}
          </Field>
        )}
      </div>
    </Dialog>
  );
}

// ── s7a: links ──
/** The cron daemon's unit: `cron` on Debian/Ubuntu, `crond` elsewhere. */
function cronUnit(caps: { distroId?: string | null } | null | undefined): string {
  const id = caps?.distroId ?? '';
  return /debian|ubuntu|mint|raspbian/i.test(id) ? 'cron' : 'crond';
}
// ── end s7a ──
