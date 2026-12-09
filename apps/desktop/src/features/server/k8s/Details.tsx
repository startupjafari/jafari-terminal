import { lazy, Suspense, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  FileDiff,
  RefreshCw,
  RotateCcw,
  Undo2,
  Upload,
  WrapText,
  X,
} from 'lucide-react';
import type {
  K8sKind,
  K8sRolloutRevision,
  K8sSecretValue,
  K8sTarget,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { Dialog, DialogActions } from '../../../components/Dialog';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Panel } from '../../../shared/ui/panel';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { ControlSizeProvider } from '../../../shared/ui/control-size-context';
import { ListSkeleton, TextSkeleton } from '../../../shared/ui/skeletons';
import { ToggleSwitch } from '../../../shared/ui/toggle-switch';
import { toast } from '../../../stores/toasts';
import type { CodeEditorHandle } from '../../files/editor/CodeEditor';
import type { EditorLanguage } from '../../files/editor/languages';
import { runConfirmed } from '../ConfirmOperation';
import type { K8sActions } from './actions';
import { k8sApi } from './api';
import { bytes } from './format';
import { problemLine } from './format';
import { kindInfo, objectRef } from './kinds';
import { useLoad, type Load } from './load';
import type { Row } from './ResourcePane';

const CodeEditor = lazy(() => import('../../files/editor/CodeEditor'));

export type DetailTab = 'describe' | 'yaml' | 'logs' | 'history' | 'keys';

/** The tabs an object of `kind` has (none: the kind opens no details). */
export function detailTabs(kind: K8sKind): DetailTab[] {
  const info = kindInfo(kind);
  if (!info.inspect) return [];
  const tabs: DetailTab[] = ['describe', 'yaml'];
  if (kind === 'pods') tabs.push('logs');
  if (info.rollout) tabs.push('history');
  if (kind === 'secrets') tabs.push('keys');
  return tabs;
}

/** Kinds whose YAML the section edits (`K8sKind` has `edit_name` in the core). */
export function editable(kind: K8sKind): boolean {
  return kindInfo(kind).inspect && kind !== 'secrets';
}

interface DetailsProps {
  sessionId: string;
  target: K8sTarget;
  kind: K8sKind;
  row: Row;
  tab: DetailTab;
  onTab: (tab: DetailTab) => void;
  onClose: () => void;
  /** The object changed (edited, rolled back): the list reloads. */
  onChanged: () => void;
  actions: K8sActions;
  compact?: boolean;
}

/** The chosen object: describe, YAML (view and edit), logs, rollouts, secret keys. */
export function Details(props: DetailsProps) {
  const { kind, row, tab, onTab, onClose } = props;
  if (!('name' in row)) return null;
  const tabs = detailTabs(kind);
  return (
    <Panel
      aria-label={t('k8s.details', { name: row.name })}
      className="min-h-0 flex-1"
      title={<span title={row.name}>{row.name}</span>}
      actions={
        <>
          <SegmentedTabs
            compact
            aria-label={t('k8s.detailTabs')}
            items={tabs.map((x) => ({ value: x, label: t(`k8s.tab.${x}`) }))}
            value={tab}
            onChange={onTab}
            className="min-w-0"
          />
          {/* Clears the selection: the details follow it (ADR-0035 §8). */}
          <IconButton
            label={t('k8s.closeDetails')}
            icon={<X className="size-(--icon)" />}
            onClick={onClose}
          />
        </>
      }
    >
      {tab === 'describe' && <DescribeTab {...props} />}
      {tab === 'yaml' && <YamlTab {...props} />}
      {tab === 'logs' && <LogsTab {...props} />}
      {tab === 'history' && <HistoryTab {...props} />}
      {tab === 'keys' && <KeysTab {...props} />}
    </Panel>
  );
}

const nameOf = (row: Row) => ('name' in row ? row.name : '');
const nsOf = (row: Row) => ('namespace' in row ? row.namespace : undefined);
const refOf = (kind: K8sKind, row: Row) =>
  objectRef(kind, { name: nameOf(row), namespace: nsOf(row) });

// ---- shared pieces ------------------------------------------------------------------

/** First load of a tab: the shape of what comes — text lines, or a list. */
function Loading({ list = false }: { list?: boolean }) {
  return list ? <ListSkeleton rows={6} /> : <TextSkeleton lines={16} />;
}

function Failed({
  load,
  onRetry,
}: {
  load: Extract<Load<unknown>, { status: 'error' }>;
  onRetry: () => void;
}) {
  return (
    <ErrorState
      variant="inline"
      title={load.error.title}
      message={load.error.detail}
      onRetry={onRetry}
      retryLabel={t('caps.retry')}
      className="m-3"
    />
  );
}

/** Text in the app's editor (search, virtualized lines): read-only or editable. */
function TextView({
  text,
  version,
  language = 'plain',
  readOnly = true,
  wrap = false,
  label,
  handleRef,
  onChange,
  onSave,
}: {
  text: string;
  /** A new value remounts the editor with `text`. */
  version: string | number;
  language?: EditorLanguage;
  readOnly?: boolean;
  wrap?: boolean;
  label: string;
  handleRef?: React.RefObject<CodeEditorHandle | null>;
  onChange?: () => void;
  onSave?: () => void;
}) {
  const own = useRef<CodeEditorHandle | null>(null);
  return (
    <div className="min-h-0 flex-1">
      <Suspense fallback={<TextSkeleton lines={16} />}>
        <CodeEditor
          key={version}
          initial={text}
          language={language}
          lineSeparator={'\n'}
          readOnly={readOnly}
          wrap={wrap}
          label={label}
          onChange={onChange ?? (() => undefined)}
          onSave={onSave ?? (() => undefined)}
          handleRef={handleRef ?? own}
        />
      </Suspense>
    </div>
  );
}

function Bar({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex min-h-(--h-toolbar) shrink-0 flex-wrap items-center gap-2 border-b border-border px-(--pad-x) py-1 text-body">
      {children}
    </div>
  );
}

function Truncated({ on }: { on: boolean }) {
  if (!on) return null;
  return <span className="text-caption text-warning">{t('k8s.truncated')}</span>;
}

// ---- describe --------------------------------------------------------------------

function DescribeTab({ sessionId, target, kind, row }: DetailsProps) {
  const [tick, setTick] = useState(0);
  const obj = refOf(kind, row);
  const key = `${obj.namespace}/${obj.name}`;
  const load = useLoad(() => k8sApi.describe(sessionId, target, obj), key, tick);
  return (
    <>
      <Bar>
        <span className="text-muted-foreground">kubectl describe</span>
        {load.data && <Truncated on={load.data.truncated} />}
        <span className="flex-1" />
        <IconButton
          label={t('k8s.refresh')}
          busy={load.status === 'loading' && !!load.data}
          icon={<RefreshCw className="size-(--icon)" />}
          onClick={() => setTick((n) => n + 1)}
        />
      </Bar>
      {load.status === 'error' && !load.data ? (
        <Failed load={load} onRetry={() => setTick((n) => n + 1)} />
      ) : !load.data ? (
        <Loading />
      ) : (
        <TextView text={load.data.text} version={tick} label={t('k8s.tab.describe')} />
      )}
    </>
  );
}

// ---- YAML: view and edit -------------------------------------------------------------

function YamlTab({ sessionId, target, kind, row, actions, onChanged }: DetailsProps) {
  const [tick, setTick] = useState(0);
  const obj = refOf(kind, row);
  const key = `${obj.namespace}/${obj.name}`;
  const load = useLoad(() => k8sApi.manifest(sessionId, target, obj), key, tick);
  const handle = useRef<CodeEditorHandle | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<'diff' | 'apply' | null>(null);
  const [diff, setDiff] = useState<string | null>(null);
  const canEdit = editable(kind) && load.data?.format === 'yaml';

  const reload = () => {
    setDirty(false);
    setTick((n) => n + 1);
  };
  const text = () => handle.current?.getText() ?? load.data?.text ?? '';

  const showDiff = async () => {
    setBusy('diff');
    try {
      const d = await k8sApi.diff(sessionId, target, obj, text());
      setDiff(d.text);
    } catch (e) {
      toast.error(problemLine(e));
    } finally {
      setBusy(null);
    }
  };
  const apply = async () => {
    setDiff(null);
    setBusy('apply');
    try {
      if (await actions.replace(obj, text())) {
        reload();
        onChanged();
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <Bar>
        {load.data?.masked ? (
          <span className="text-muted-foreground">{t('k8s.yaml.masked')}</span>
        ) : canEdit ? (
          <span className="text-muted-foreground">
            {dirty ? t('k8s.yaml.edited') : t('k8s.yaml.editHint')}
          </span>
        ) : (
          <span className="text-muted-foreground">{t('k8s.yaml.readOnly')}</span>
        )}
        <span className="flex-1" />
        {canEdit && (
          <>
            <Button
              icon={<FileDiff className="size-(--icon)" />}
              busy={busy === 'diff'}
              disabled={!dirty || busy !== null}
              onClick={() => void showDiff()}
            >
              {t('k8s.yaml.diff')}
            </Button>
            <Button
              variant="primary"
              icon={<Upload className="size-(--icon)" />}
              busy={busy === 'apply'}
              disabled={!dirty || busy !== null}
              onClick={() => void apply()}
            >
              {t('k8s.yaml.apply')}
            </Button>
          </>
        )}
        <IconButton
          label={dirty ? t('k8s.yaml.discard') : t('k8s.refresh')}
          busy={load.status === 'loading' && !!load.data}
          icon={
            dirty ? (
              <RotateCcw className="size-(--icon)" />
            ) : (
              <RefreshCw className="size-(--icon)" />
            )
          }
          onClick={reload}
        />
      </Bar>
      {load.status === 'error' && !load.data ? (
        <Failed load={load} onRetry={reload} />
      ) : !load.data ? (
        <Loading />
      ) : (
        <TextView
          text={load.data.text}
          version={`${tick}`}
          language={load.data.format === 'json' ? 'json' : 'yaml'}
          readOnly={!canEdit}
          label={t('k8s.tab.yaml')}
          handleRef={handle}
          onChange={() => !dirty && setDirty(true)}
          onSave={() => dirty && busy === null && void showDiff()}
        />
      )}
      {diff !== null && (
        <Dialog
          open
          width={820}
          title={t('k8s.yaml.diffTitle', { name: obj.name })}
          description={diff.trim() ? t('k8s.yaml.diffHint') : t('k8s.yaml.noDiff')}
          onClose={() => setDiff(null)}
          footer={
            <DialogActions
              primary={{
                label: t('k8s.yaml.apply'),
                disabled: !diff.trim(),
                onClick: () => void apply(),
              }}
              cancel={{ label: t('confirm.cancel'), onClick: () => setDiff(null) }}
            />
          }
        >
          {diff.trim() && (
            <pre className="max-h-[50vh] overflow-auto rounded-md bg-muted p-2 font-mono text-mono leading-5">
              {diff.split('\n').map((line, i) => (
                <span
                  key={i}
                  className={cn(
                    'block whitespace-pre',
                    line.startsWith('+') && !line.startsWith('+++') && 'bg-success/15',
                    line.startsWith('-') && !line.startsWith('---') && 'bg-destructive/15',
                  )}
                >
                  {line || ' '}
                </span>
              ))}
            </pre>
          )}
        </Dialog>
      )}
    </>
  );
}

// ---- logs --------------------------------------------------------------------------

const TAILS = ['100', '500', '1000', '5000', '20000'] as const;

function LogsTab({ sessionId, target, row }: DetailsProps) {
  const containers =
    'containers' in row ? [...row.containers, ...row.initContainers] : ([] as string[]);
  const [container, setContainer] = useState(containers[0] ?? '');
  const [tail, setTail] = useState<(typeof TAILS)[number]>('500');
  const [previous, setPrevious] = useState(false);
  const [timestamps, setTimestamps] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [tick, setTick] = useState(0);
  const ns = nsOf(row) ?? '';
  const pod = nameOf(row);
  const key = `${ns}/${pod}|${container}|${tail}|${previous}|${timestamps}`;
  const load = useLoad(
    () =>
      k8sApi.logs(sessionId, target, {
        namespace: ns,
        pod,
        container: container || null,
        tail: Number(tail),
        previous,
        timestamps,
      }),
    key,
    tick,
  );
  return (
    <>
      <Bar>
        {containers.length > 1 && (
          <Choice
            label={t('k8s.logs.container')}
            className="w-44"
            value={container}
            options={containers.map((c) => ({ value: c, label: c }))}
            onChange={setContainer}
          />
        )}
        <Choice
          label={t('k8s.logs.tail')}
          className="w-36"
          value={tail}
          options={TAILS.map((n) => ({ value: n, label: t('k8s.logs.lines', { n }) }))}
          onChange={setTail}
        />
        <label className="flex items-center gap-2 text-muted-foreground">
          {t('k8s.logs.previous')}
          <ToggleSwitch label={t('k8s.logs.previous')} checked={previous} onChange={setPrevious} />
        </label>
        <label className="flex items-center gap-2 text-muted-foreground">
          {t('k8s.logs.timestamps')}
          <ToggleSwitch
            label={t('k8s.logs.timestamps')}
            checked={timestamps}
            onChange={setTimestamps}
          />
        </label>
        {load.data && <Truncated on={load.data.truncated} />}
        <span className="flex-1" />
        <IconButton
          label={wrap ? t('k8s.logs.noWrap') : t('k8s.logs.wrap')}
          aria-pressed={wrap}
          icon={<WrapText className="size-(--icon)" />}
          onClick={() => setWrap(!wrap)}
        />
        <IconButton
          label={t('k8s.refresh')}
          busy={load.status === 'loading' && !!load.data}
          icon={<RefreshCw className="size-(--icon)" />}
          onClick={() => setTick((n) => n + 1)}
        />
      </Bar>
      {load.status === 'error' && !load.data ? (
        <Failed load={load} onRetry={() => setTick((n) => n + 1)} />
      ) : !load.data ? (
        <Loading />
      ) : load.data.text.length === 0 ? (
        <EmptyState title={t('k8s.logs.empty')} />
      ) : (
        <TextView
          text={load.data.text}
          version={`${key}|${tick}|${load.status}`}
          wrap={wrap}
          label={t('k8s.tab.logs')}
        />
      )}
    </>
  );
}

// ---- rollout history and rollback ----------------------------------------------------

function HistoryTab({ sessionId, target, kind, row, actions, onChanged }: DetailsProps) {
  const [tick, setTick] = useState(0);
  const obj = refOf(kind, row);
  const key = `${obj.namespace}/${obj.name}`;
  const load = useLoad(() => k8sApi.history(sessionId, target, obj), key, tick);
  const revisions: K8sRolloutRevision[] = [...(load.data ?? [])].sort(
    (a, b) => b.revision - a.revision,
  );
  const current = revisions[0]?.revision;
  const rollback = async (revision: number) => {
    if (await actions.undo(obj, revision)) {
      setTick((n) => n + 1);
      onChanged();
    }
  };
  return (
    <>
      <Bar>
        <span className="text-muted-foreground">{t('k8s.history.hint')}</span>
        <span className="flex-1" />
        <IconButton
          label={t('k8s.refresh')}
          busy={load.status === 'loading' && !!load.data}
          icon={<RefreshCw className="size-(--icon)" />}
          onClick={() => setTick((n) => n + 1)}
        />
      </Bar>
      {load.status === 'error' && !load.data ? (
        <Failed load={load} onRetry={() => setTick((n) => n + 1)} />
      ) : !load.data ? (
        <Loading list />
      ) : revisions.length === 0 ? (
        <EmptyState title={t('k8s.history.empty')} />
      ) : (
        // Rows of the list: the table row's height and row-sized controls.
        <ControlSizeProvider size="sm">
          <ul className="min-h-0 flex-1 overflow-auto" aria-label={t('k8s.tab.history')}>
            {revisions.map((r) => (
              <li
                key={r.revision}
                className="flex h-(--table-row-height) items-center gap-3 border-b border-border px-(--pad-x) text-body hover:bg-accent"
              >
                <span className="w-12 shrink-0 text-right font-mono tabular-nums">
                  {r.revision}
                </span>
                <span className="min-w-0 flex-1 truncate" title={r.changeCause ?? undefined}>
                  {r.changeCause ?? <span className="text-muted-foreground">—</span>}
                </span>
                {r.revision === current ? (
                  <span className="flex items-center gap-1 text-caption text-muted-foreground">
                    <Check className="size-(--icon)" aria-hidden />
                    {t('k8s.history.current')}
                  </span>
                ) : (
                  <Button
                    icon={<Undo2 className="size-(--icon)" />}
                    onClick={() => void rollback(r.revision)}
                  >
                    {t('k8s.history.rollback')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </ControlSizeProvider>
      )}
    </>
  );
}

// ---- secret keys: values only on request ---------------------------------------------------

function KeysTab({ sessionId, target, row }: DetailsProps) {
  const keys = 'secretType' in row ? row.keys : [];
  // Revealed values live only in this component: gone when it closes.
  const [shown, setShown] = useState<Record<string, K8sSecretValue>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const ns = nsOf(row) ?? '';
  const name = nameOf(row);
  const reveal = async (key: string) => {
    setBusy(key);
    try {
      const v = await runConfirmed((c) => k8sApi.revealSecret(sessionId, target, ns, name, key, c));
      if (v) setShown((s) => ({ ...s, [key]: v }));
    } catch (e) {
      toast.error(problemLine(e));
    } finally {
      setBusy(null);
    }
  };
  const hide = (key: string) =>
    setShown((s) => {
      const next = { ...s };
      delete next[key];
      return next;
    });
  return (
    <>
      <Bar>
        <span className="text-muted-foreground">{t('k8s.keys.hint')}</span>
      </Bar>
      {keys.length === 0 ? (
        <EmptyState title={t('k8s.keys.empty')} />
      ) : (
        <ControlSizeProvider size="sm">
          <ul className="min-h-0 flex-1 overflow-auto" aria-label={t('k8s.tab.keys')}>
            {keys.map((k) => {
              const v = shown[k.name];
              return (
                <li key={k.name} className="flex flex-col border-b border-border px-(--pad-x)">
                  <div className="flex h-(--table-row-height) items-center gap-3 text-body">
                    <span className="min-w-0 flex-1 truncate font-mono">{k.name}</span>
                    <span className="text-caption text-muted-foreground tabular-nums">
                      {bytes(k.size)}
                    </span>
                    {v ? (
                      <>
                        {v.text !== null && (
                          <IconButton
                            label={t('k8s.keys.copy')}
                            icon={<Copy className="size-(--icon)" />}
                            onClick={() =>
                              void navigator.clipboard
                                .writeText(v.text ?? '')
                                .then(() => toast.success(t('k8s.keys.copied')))
                            }
                          />
                        )}
                        <Button
                          icon={<EyeOff className="size-(--icon)" />}
                          onClick={() => hide(k.name)}
                        >
                          {t('k8s.keys.hide')}
                        </Button>
                      </>
                    ) : (
                      <Button
                        icon={<Eye className="size-(--icon)" />}
                        busy={busy === k.name}
                        onClick={() => void reveal(k.name)}
                      >
                        {t('k8s.keys.reveal')}
                      </Button>
                    )}
                  </div>
                  {v && (
                    <pre className="mb-2 rounded-md bg-muted p-2 font-mono text-mono break-all whitespace-pre-wrap select-text">
                      {v.text ?? t('k8s.keys.binary', { size: bytes(v.size) })}
                    </pre>
                  )}
                </li>
              );
            })}
          </ul>
        </ControlSizeProvider>
      )}
    </>
  );
}
