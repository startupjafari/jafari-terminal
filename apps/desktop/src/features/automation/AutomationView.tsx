import { useEffect, useMemo, useState } from 'react';
import { Copy, History, ListChecks, Pencil, Play, Plus, Trash2, Workflow } from 'lucide-react';
import type { AutoRun, AutoRunbook, AutoRunbookInput } from '@jafari-terminal/shared-types';

import { confirmDestructive } from '../../app/confirm';
import { Button } from '../../components/Button';
import { ListSkeleton } from '../../components/ListSkeleton';
import { PageHeader } from '../../components/PageHeader';
import { describeError } from '../../ipc/errors';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { Badge } from '../../shared/ui/badge';
import { EmptyState } from '../../shared/ui/empty-state';
import { SegmentedTabs } from '../../shared/ui/segmented-tabs';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { toast } from '../../stores/toasts';
import { commandLabel, fieldLabel } from './labels';
import {
  connectedServers,
  emptyInput,
  formatValue,
  rerunTargets,
  toInput,
  typedFromArgs,
} from './model';
import { RunDialog } from './RunDialog';
import { RunbookEditor } from './RunbookEditor';
import { RunProgress } from './RunProgress';
import { RunsList } from './RunsList';
import { sortedRuns, useAutomationRuns } from './runs';
import { useAutomation } from './store';
import { RunStatusBadge, formatTime } from './parts';

type Tab = 'runbooks' | 'runs';

interface RunRequest {
  runbook: AutoRunbook;
  preselect?: string[];
  args?: Record<string, string>;
}

/**
 * «Автоматизация» (ТЗ §30 «Этап 7», ADR-0032): runbooks — named sequences
 * of server actions and checks — and their runs on one or several servers.
 * An app-level page because a runbook spans servers; every server's
 * workspace also has a section that runs them on that server.
 */
export default function AutomationView() {
  const { catalog, runbooks, loaded, error, load, save, remove } = useAutomation();
  const runsById = useAutomationRuns((s) => s.byId);
  const runs = useMemo(() => sortedRuns(runsById), [runsById]);
  const [tab, setTab] = useState<Tab>('runbooks');
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; input: AutoRunbookInput } | null>(
    null,
  );
  const [running, setRunning] = useState<RunRequest | null>(null);
  const [selectedRun, setSelectedRun] = useState<string | null>(null);
  const sessions = useSessions((s) => s.sessions);
  const profiles = useProfiles((s) => s.profiles);

  useEffect(() => {
    void load();
    useAutomationRuns
      .getState()
      .load()
      .catch((e: unknown) => toast.error(describeError(e)));
  }, [load]);

  const current = runbooks.find((r) => r.id === selected) ?? null;
  const shownRun = runs.find((r) => r.id === selectedRun) ?? null;

  const rerun = (run: AutoRun) => {
    const rb = runbooks.find((r) => r.id === run.runbookId);
    if (!rb) {
      toast.error(t('auto.runbookGone'));
      return;
    }
    const { sessionIds, missing } = rerunTargets(run, connectedServers(sessions, profiles));
    if (missing.length) {
      toast.info(t('auto.notConnected', { names: missing.map((m) => m.profileName).join(', ') }));
    }
    setRunning({ runbook: rb, preselect: sessionIds, args: typedFromArgs(run.params) });
  };

  const del = async (rb: AutoRunbook) => {
    const ok = await confirmDestructive({
      title: t('auto.deleteTitle', { name: rb.name }),
      message: t('auto.deleteText'),
      action: t('auto.delete'),
    });
    if (!ok) return;
    try {
      await remove(rb.id);
      setSelected(null);
    } catch (e) {
      toast.error(describeError(e));
    }
  };

  const clearHistory = async () => {
    const ok = await confirmDestructive({
      title: t('auto.clearTitle'),
      message: t('auto.clearText'),
      action: t('auto.clear'),
    });
    if (!ok) return;
    try {
      await useAutomationRuns.getState().clear();
      setSelectedRun(null);
    } catch (e) {
      toast.error(describeError(e));
    }
  };

  const runningCount = runs.filter((r) => r.status === 'running').length;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title={t('auto.title')}
        subtitle={t('auto.subtitle')}
        tabs={
          <SegmentedTabs<Tab>
            aria-label={t('auto.title')}
            value={tab}
            onChange={setTab}
            items={[
              { value: 'runbooks', label: t('auto.tab.runbooks'), icon: ListChecks },
              { value: 'runs', label: t('auto.tab.runs'), icon: History, count: runningCount },
            ]}
          />
        }
        actions={
          tab === 'runbooks' ? (
            <Button
              size="sm"
              icon={<Plus size={16} />}
              disabled={!loaded || !!editing}
              onClick={() => setEditing({ id: null, input: emptyInput() })}
            >
              {t('auto.new')}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              icon={<Trash2 size={16} />}
              disabled={runs.length === 0}
              onClick={() => void clearHistory()}
            >
              {t('auto.clear')}
            </Button>
          )
        }
      />
      {!loaded ? (
        <ListSkeleton className="p-4" />
      ) : error ? (
        <EmptyState
          icon={<Workflow />}
          title={t('auto.loadFailed')}
          description={describeError(error)}
          action={<Button onClick={() => void load()}>{t('auto.retry')}</Button>}
        />
      ) : tab === 'runbooks' ? (
        <div className="flex min-h-0 flex-1">
          <aside
            aria-label={t('auto.tab.runbooks')}
            className="flex w-72 shrink-0 flex-col overflow-auto border-r border-border"
          >
            {runbooks.length === 0 && (
              <p className="p-4 text-caption text-muted-foreground">{t('auto.noRunbooks')}</p>
            )}
            <ul>
              {runbooks.map((rb) => (
                <li key={rb.id}>
                  <button
                    type="button"
                    aria-current={selected === rb.id ? 'true' : undefined}
                    onClick={() => {
                      setSelected(rb.id);
                      setEditing(null);
                    }}
                    className={cn(
                      'flex w-full flex-col gap-0.5 border-b border-border px-3 py-2 text-left hover:bg-muted',
                      selected === rb.id && 'bg-primary/10',
                    )}
                  >
                    <span className="truncate font-medium">{rb.name}</span>
                    <span className="text-caption text-muted-foreground">
                      {t('auto.stepsN', { n: rb.steps.length })}
                      {rb.params.length > 0 && ` · ${t('auto.paramsN', { n: rb.params.length })}`}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </aside>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {editing ? (
              <RunbookEditor
                key={editing.id ?? 'new'}
                catalog={catalog}
                initial={editing.input}
                onCancel={() => setEditing(null)}
                onSave={async (input) => {
                  const rb = await save(editing.id, input);
                  setEditing(null);
                  setSelected(rb.id);
                  toast.success(t('auto.saved'));
                }}
              />
            ) : current ? (
              <RunbookDetail
                rb={current}
                lastRun={runs.find((r) => r.runbookId === current.id) ?? null}
                onRun={() => setRunning({ runbook: current })}
                onEdit={() => setEditing({ id: current.id, input: toInput(current) })}
                onCopy={() =>
                  setEditing({
                    id: null,
                    input: {
                      ...toInput(current),
                      name: t('auto.copyName', { name: current.name }),
                    },
                  })
                }
                onDelete={() => void del(current)}
                onOpenRun={(id) => {
                  setTab('runs');
                  setSelectedRun(id);
                }}
              />
            ) : (
              <EmptyState
                icon={<Workflow />}
                title={runbooks.length ? t('auto.pickRunbook') : t('auto.emptyTitle')}
                description={t('auto.emptyText')}
              />
            )}
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <aside className="w-80 shrink-0 overflow-auto border-r border-border">
            <RunsList runs={runs} selected={selectedRun} onSelect={setSelectedRun} />
          </aside>
          <div className="min-h-0 min-w-0 flex-1 overflow-auto p-4">
            {shownRun ? (
              <RunProgress run={shownRun} onRerun={rerun} />
            ) : (
              <EmptyState icon={<History />} title={t('auto.pickRun')} />
            )}
          </div>
        </div>
      )}
      {running && (
        <RunDialog
          runbook={running.runbook}
          preselect={running.preselect}
          initialArgs={running.args}
          onClose={() => setRunning(null)}
          onStarted={(run) => {
            setRunning(null);
            setTab('runs');
            setSelectedRun(run.id);
          }}
        />
      )}
    </div>
  );
}

function RunbookDetail({
  rb,
  lastRun,
  onRun,
  onEdit,
  onCopy,
  onDelete,
  onOpenRun,
}: {
  rb: AutoRunbook;
  lastRun: AutoRun | null;
  onRun: () => void;
  onEdit: () => void;
  onCopy: () => void;
  onDelete: () => void;
  onOpenRun: (id: string) => void;
}) {
  const catalog = useAutomation((s) => s.catalog);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-title">{rb.name}</h2>
        <span className="ml-auto flex gap-2">
          <Button icon={<Play size={16} />} onClick={onRun}>
            {t('auto.run')}
          </Button>
          <Button variant="secondary" icon={<Pencil size={16} />} onClick={onEdit}>
            {t('auto.edit')}
          </Button>
          <Button variant="secondary" icon={<Copy size={16} />} onClick={onCopy}>
            {t('auto.duplicate')}
          </Button>
          <Button
            variant="ghost"
            aria-label={t('auto.delete')}
            title={t('auto.delete')}
            icon={<Trash2 size={16} />}
            onClick={onDelete}
          />
        </span>
      </div>
      {rb.description && <p className="whitespace-pre-wrap">{rb.description}</p>}
      {lastRun && (
        <button
          type="button"
          className="flex items-center gap-2 self-start text-caption text-muted-foreground hover:underline"
          onClick={() => onOpenRun(lastRun.id)}
        >
          {t('auto.lastRun')}: {formatTime(lastRun.startedAt)}{' '}
          <RunStatusBadge status={lastRun.status} />
        </button>
      )}
      {rb.params.length > 0 && (
        <section aria-label={t('auto.params')}>
          <h3 className="mb-1 text-label">{t('auto.params')}</h3>
          <ul className="flex flex-wrap gap-2">
            {rb.params.map((p) => (
              <li key={p.name}>
                <Badge variant="outline">
                  {p.label || p.name} ({t(`auto.kind.${p.kind}`)})
                  {p.default !== null && p.default !== undefined && ` = ${formatValue(p.default)}`}
                </Badge>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section aria-label={t('auto.steps')}>
        <h3 className="mb-1 text-label">
          {t('auto.steps')} ·{' '}
          {rb.parallel === 1 ? t('auto.sequential') : t('auto.parallelN', { n: rb.parallel })}
        </h3>
        <ol className="flex flex-col gap-1">
          {rb.steps.map((s, i) => (
            <li key={s.id} className="flex flex-wrap items-center gap-2">
              <span className="w-5 text-caption text-muted-foreground">{i + 1}</span>
              <span className="font-medium">{s.note || commandLabel(s.command, catalog)}</span>
              <span className="text-caption text-muted-foreground">
                {Object.entries(s.fields)
                  .map(([k, b]) =>
                    b
                      ? `${fieldLabel(k)}: ${b.type === 'param' ? `{${b.name}}` : formatValue(b.value)}`
                      : '',
                  )
                  .filter(Boolean)
                  .join(' · ')}
              </span>
              {s.sudo && <Badge variant="secondary">sudo</Badge>}
              {s.when.type !== 'always' && (
                <Badge variant="info">{t(`auto.when.${s.when.type}`)}</Badge>
              )}
              {s.expect && <Badge variant="info">{t('auto.expect')}</Badge>}
              {s.continueOnFailure && (
                <Badge variant="outline">{t('auto.continueOnFailure')}</Badge>
              )}
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
