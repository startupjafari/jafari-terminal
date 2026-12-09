import type { KeyboardEvent, ReactNode } from 'react';
import { Copy, History, Pencil, Play, Trash2 } from 'lucide-react';
import type {
  AutoCommand,
  AutoFactCheck,
  AutoRun,
  AutoRunbook,
  AutoStep,
} from '@jafari-terminal/shared-types';

import { Button } from '../../components/Button';
import { t } from '../../shared/i18n';
import { Badge } from '../../shared/ui/badge';
import { EmptyState } from '../../shared/ui/empty-state';
import { ListRow } from '../../shared/ui/list-row';
import { Panel } from '../../shared/ui/panel';
import { PanelGrid } from '../../shared/ui/panel-grid';
import { ListSkeleton } from '../../shared/ui/skeletons';
import { StatusIndicator } from '../../shared/ui/status-indicator';
import { Toolbar, ToolbarActions, type ToolbarAction } from '../../shared/ui/toolbar';
import {
  commandLabel,
  dangerLabel,
  factLabel,
  fieldLabel,
  moduleLabel,
  opLabel,
  runStatusLabel,
} from './labels';
import { commandOf, formatValue, runCounts } from './model';
import { formatTime } from './runParts';
import { RUN_STATUS } from './RunsList';
import { useAutomation } from './store';

/**
 * The selected runbook (automation layout v5): a header card — the name, the actions in
 * their hierarchy and a one-line summary — over two equal columns: the ordered steps,
 * and the parameters over this runbook's runs. One column when the pane is narrow
 * (`PanelGrid`); every card scrolls its own body.
 */
export function RunbookDetails({
  rb,
  runs,
  runsLoading,
  onRun,
  onEdit,
  onCopy,
  onDelete,
  onOpenRun,
  onAllRuns,
}: {
  rb: AutoRunbook;
  /** This runbook's runs, newest first. */
  runs: readonly AutoRun[];
  runsLoading: boolean;
  onRun: () => void;
  onEdit: () => void;
  onCopy: () => void;
  onDelete: () => void;
  /** Opens one run (on the «Запуски» tab). */
  onOpenRun: (id: string) => void;
  /** The «Запуски» tab filtered to this runbook. */
  onAllRuns: () => void;
}) {
  const catalog = useAutomation((s) => s.catalog);
  const actions: ToolbarAction[] = [
    {
      id: 'run',
      label: t('auto.run'),
      icon: <Play className="size-(--icon)" />,
      variant: 'primary',
      pinned: true,
      onSelect: onRun,
    },
    {
      id: 'edit',
      label: t('auto.edit'),
      icon: <Pencil className="size-(--icon)" />,
      onSelect: onEdit,
    },
    {
      id: 'copy',
      label: t('auto.duplicate'),
      icon: <Copy className="size-(--icon)" />,
      onSelect: onCopy,
    },
    {
      id: 'delete',
      label: t('auto.delete'),
      icon: <Trash2 className="size-(--icon)" />,
      iconOnly: true,
      variant: 'danger',
      separatorBefore: true,
      onSelect: onDelete,
    },
  ];
  const last = runs[0] ?? null;
  return (
    <div
      data-slot="runbook-details"
      className="flex min-h-0 min-w-0 flex-1 flex-col gap-(--panel-gap)"
    >
      <Panel
        aria-label={rb.name}
        className="shrink-0"
        toolbar={
          <Toolbar label={t('ui3.modules.auto.runbookToolbar', { name: rb.name })} bordered={false}>
            <h2 className="min-w-0 shrink truncate text-heading" title={rb.name}>
              {rb.name}
            </h2>
            <ToolbarActions align="end" actions={actions} className="min-w-(--h-md)" />
          </Toolbar>
        }
        bodyClassName="gap-1 px-(--pad-x) py-2"
      >
        {rb.description && (
          <p className="line-clamp-3 whitespace-pre-wrap" title={rb.description}>
            {rb.description}
          </p>
        )}
        <dl
          aria-label={t('auto5.page.summary')}
          className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption"
        >
          <Fact label={t('auto5.page.fact.steps')}>{rb.steps.length}</Fact>
          <Fact label={t('auto5.page.fact.params')}>{rb.params.length}</Fact>
          <Fact label={t('auto5.page.fact.order')}>
            {rb.parallel === 1 ? t('auto.sequential') : t('auto.parallelN', { n: rb.parallel })}
          </Fact>
          <Fact label={t('auto.lastRun')}>
            {last ? (
              <button
                type="button"
                className="inline-flex items-center gap-2 rounded-sm hover:underline"
                onClick={() => onOpenRun(last.id)}
              >
                <StatusIndicator
                  status={RUN_STATUS[last.status]}
                  label={runStatusLabel(last.status)}
                />
                <span className="text-muted-foreground tabular-nums">
                  {formatTime(last.startedAt)}
                </span>
              </button>
            ) : (
              <span className="text-muted-foreground">{t('ui3.modules.auto.neverRun')}</span>
            )}
          </Fact>
          <Fact label={t('auto5.page.fact.updated')}>
            <span className="tabular-nums">{formatTime(rb.updatedAt)}</span>
          </Fact>
        </dl>
      </Panel>
      <PanelGrid cols={2}>
        <Panel
          title={t('auto.steps')}
          description={rb.steps.length}
          aria-label={t('auto.steps')}
          scroll
        >
          <StepList steps={rb.steps} params={rb.params} catalog={catalog} />
        </Panel>
        <div className="flex min-h-0 min-w-0 flex-col gap-(--panel-gap)">
          <Panel
            title={t('auto.params')}
            description={rb.params.length || undefined}
            aria-label={t('auto.params')}
            // As tall as its rows, at most half the column: the runs take the rest.
            className="max-h-1/2 shrink-0"
            scroll
          >
            <ParamList params={rb.params} />
          </Panel>
          <Panel
            title={t('auto5.page.runs')}
            description={runs.length || undefined}
            aria-label={t('auto5.page.runs')}
            className="flex-1"
            actions={
              runs.length > 0 ? (
                <Button
                  variant="ghost"
                  icon={<History className="size-(--icon)" />}
                  onClick={onAllRuns}
                >
                  {t('auto5.page.allRuns')}
                </Button>
              ) : undefined
            }
            scroll
          >
            <RecentRuns runs={runs} loading={runsLoading} onOpen={onOpenRun} />
          </Panel>
        </div>
      </PanelGrid>
    </div>
  );
}

/** One «label: value» pair of the summary line. */
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <dt className="text-muted-foreground">{label}:</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

const checkText = (c: AutoFactCheck) =>
  `${factLabel(c.fact)} ${opLabel(c.op)} ${formatValue(c.value) || '—'}`;

/**
 * The steps in their order: number, name (the note, else the action) and module, safety
 * badges (danger, read-only, sudo), the field values — a bound parameter as `{name}` —
 * and the flow: condition, expected result, continue on failure.
 */
function StepList({
  steps,
  params,
  catalog,
}: {
  steps: readonly AutoStep[];
  params: AutoRunbook['params'];
  catalog: readonly AutoCommand[];
}) {
  if (steps.length === 0) return <EmptyState title={t('auto.noSteps')} />;
  return (
    <ol className="flex flex-col divide-y divide-border">
      {steps.map((s, i) => {
        const command = commandOf(catalog, s.command);
        const action = commandLabel(s.command, catalog);
        const title = s.note || action;
        // Fields in the catalog's order; one the catalog no longer has comes last.
        const names = command
          ? [
              ...command.fields.map((f) => f.name).filter((n) => n in s.fields),
              ...Object.keys(s.fields).filter((n) => !command.fields.some((f) => f.name === n)),
            ]
          : Object.keys(s.fields);
        const fields = names.flatMap((n) => {
          const b = s.fields[n];
          return b ? [[n, b] as const] : [];
        });
        const flow = s.when.type !== 'always' || s.expect !== null || s.continueOnFailure;
        return (
          <li
            key={s.id}
            aria-label={t('auto.stepN', { n: i + 1, name: title })}
            className="flex gap-3 px-(--pad-x) py-2"
          >
            <span
              aria-hidden
              className="flex size-(--h-xs) shrink-0 items-center justify-center rounded-full bg-muted text-caption text-muted-foreground tabular-nums"
            >
              {i + 1}
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <div className="flex min-h-(--h-xs) min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <span className="min-w-0 truncate font-medium" title={title}>
                  {title}
                </span>
                <span className="min-w-0 truncate text-caption text-muted-foreground">
                  {s.note ? `${action} · ` : ''}
                  {command ? moduleLabel(command.module) : s.command}
                </span>
                {command && command.danger !== 'safe' && (
                  <Badge variant={command.danger === 'destructive' ? 'destructive' : 'warning'}>
                    {dangerLabel(command.danger)}
                  </Badge>
                )}
                {command?.kind === 'read' && !command.local && (
                  <Badge variant="secondary">{t('auto.read')}</Badge>
                )}
                {s.sudo && <Badge variant="secondary">sudo</Badge>}
              </div>
              {!command && catalog.length > 0 && (
                <p className="text-caption text-destructive">{t('auto.unknownStep')}</p>
              )}
              {fields.length > 0 && (
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-0.5 text-caption">
                  {fields.map(([name, b]) => (
                    <div key={name} className="contents">
                      <dt className="text-muted-foreground">{fieldLabel(name)}</dt>
                      <dd className="flex min-w-0">
                        {b.type === 'param' ? (
                          <Badge
                            variant="info"
                            className="font-mono"
                            title={t('auto5.page.boundParam', {
                              name: params.find((p) => p.name === b.name)?.label || b.name,
                            })}
                          >
                            {`{${b.name}}`}
                          </Badge>
                        ) : (
                          <span
                            className="truncate font-mono text-mono"
                            title={formatValue(b.value)}
                          >
                            {formatValue(b.value) || '—'}
                          </span>
                        )}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
              {flow && (
                <div className="flex flex-wrap gap-1">
                  {s.when.type === 'fact' ? (
                    <Badge variant="info">
                      {t('auto5.page.whenFact', { check: checkText(s.when.check) })}
                    </Badge>
                  ) : (
                    s.when.type !== 'always' && (
                      <Badge variant="info">{t(`auto.when.${s.when.type}`)}</Badge>
                    )
                  )}
                  {s.expect && (
                    <Badge variant="info">
                      {t('auto5.page.expectCheck', { check: checkText(s.expect) })}
                    </Badge>
                  )}
                  {s.continueOnFailure && (
                    <Badge variant="outline">{t('auto.continueOnFailure')}</Badge>
                  )}
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** The run-time parameters: label, name, type and default, one row each. */
function ParamList({ params }: { params: AutoRunbook['params'] }) {
  if (params.length === 0) {
    return (
      <p className="px-(--pad-x) py-2 text-caption text-muted-foreground">
        {t('auto5.page.noParams')}
      </p>
    );
  }
  return (
    <ul className="flex flex-col">
      {params.map((p) => (
        <li key={p.name}>
          <ListRow
            className="hover:bg-transparent"
            trailing={<Badge variant="secondary">{t(`auto.kind.${p.kind}`)}</Badge>}
          >
            <span className="shrink-0 font-medium">{p.label || p.name}</span>
            {p.label && (
              <span className="shrink-0 font-mono text-mono text-muted-foreground">{p.name}</span>
            )}
            {p.default !== null && p.default !== undefined && (
              <span
                className="ml-auto min-w-0 truncate text-caption text-muted-foreground"
                title={formatValue(p.default)}
              >
                {t('auto5.page.paramDefault', { value: formatValue(p.default) || '—' })}
              </span>
            )}
          </ListRow>
        </li>
      ))}
    </ul>
  );
}

/** This runbook's runs, newest first: state, start, servers, result. A row opens the run. */
function RecentRuns({
  runs,
  loading,
  onOpen,
}: {
  runs: readonly AutoRun[];
  loading: boolean;
  onOpen: (id: string) => void;
}) {
  if (runs.length === 0) {
    if (loading) return <ListSkeleton rows={4} icon={false} trailing />;
    return <EmptyState icon={<History />} title={t('ui3.modules.auto.neverRun')} />;
  }
  const open = (id: string) => (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    onOpen(id);
  };
  return (
    <ul className="flex flex-col" aria-label={t('auto5.page.runs')}>
      {runs.map((r) => {
        const c = runCounts(r);
        return (
          <li key={r.id}>
            <ListRow
              role="button"
              tabIndex={0}
              className="cursor-default"
              onClick={() => onOpen(r.id)}
              onKeyDown={open(r.id)}
              title={t('auto.counts', { ok: c.ok, failed: c.failed, total: c.total })}
              trailing={
                <span className="text-caption tabular-nums">
                  <span className="text-success">{c.ok}</span>
                  {' / '}
                  <span className={c.failed > 0 ? 'text-destructive' : undefined}>{c.failed}</span>
                  <span className="text-muted-foreground"> / {c.total}</span>
                </span>
              }
            >
              <span className="w-28 shrink-0">
                <StatusIndicator status={RUN_STATUS[r.status]} label={runStatusLabel(r.status)} />
              </span>
              <span className="min-w-0 truncate text-muted-foreground tabular-nums">
                {formatTime(r.startedAt)}
              </span>
            </ListRow>
          </li>
        );
      })}
    </ul>
  );
}
