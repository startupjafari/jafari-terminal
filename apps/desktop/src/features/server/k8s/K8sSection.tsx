import { useEffect, useMemo, useRef, useState } from 'react';
import { Boxes, CircleSlash, RefreshCw, ShieldCheck } from 'lucide-react';
import type { K8sKind, K8sOverview } from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { EmptyState } from '../../../shared/ui/empty-state';
import { Input } from '../../../shared/ui/input';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import { ListSkeleton, TableSkeleton } from '../../../shared/ui/skeletons';
import { ToggleSwitch } from '../../../shared/ui/toggle-switch';
import { Toolbar, ToolbarSpacer } from '../../../shared/ui/toolbar';
import type { SectionViewProps } from '../sections';
import { PortForwardDialogHost, ScaleDialogHost } from './actions';
import { k8sApi } from './api';
import { explainProblem, type Problem } from './format';
import { availableKinds, GROUPS, kindInfo } from './kinds';
import { useLoad } from './load';
import { ResourcePane } from './ResourcePane';
import { DEFAULT_VIEW, targetOf, useK8sView } from './store';
// ── s7d ──
import { cached } from '../perf/cache';
// ── end s7d ──
// ── s7a: links ──
import { useIntent } from '../links/links';
import { asK8sKind } from '../links/model';
import type { K8sFocus } from './ResourcePane';
// ── end s7a ──

/** «Все пространства имён» in the namespace choice. */
const ALL = '*';

// ── s7d ──
/** Contexts and namespaces change rarely: asked again after this, or on «Обновить». */
const OVERVIEW_TTL_MS = 5 * 60_000;
// ── end s7d ──

/**
 * Kubernetes Manager (ТЗ §19, ADR-0028): the clusters the server's own
 * kubectl reaches — its kubeconfig contexts, RBAC and credentials exactly as
 * the login user (or root, with sudo) has them there.
 */
export default function K8sSection({ sessionId, tabId, compact }: SectionViewProps) {
  const view = useK8sView((s) => s.bySession[sessionId] ?? DEFAULT_VIEW);
  const patch = useK8sView((s) => s.patch);
  const [tick, setTick] = useState(0);
  // ── s7a: links ── an object (pod → node, event → object …) or a kind
  const [focus, setFocus] = useState<K8sFocus | null>(null);
  useIntent(tabId, 'k8s', (i) => {
    const kind = asK8sKind(i.kind);
    const p: Partial<typeof view> = {};
    if (kind) p.kind = kind;
    if (i.context !== undefined && i.context !== (view.context ?? undefined)) {
      p.context = i.context;
      p.namespace = undefined;
    }
    // A namespaced object is looked for in its namespace (else all of them).
    if (i.namespace !== undefined) p.namespace = i.namespace;
    else if (i.name && kind && kindInfo(kind).namespaced) p.namespace = null;
    patch(sessionId, p);
    if (kind && (i.name || i.filter)) {
      setFocus({
        kind,
        name: i.name ?? null,
        namespace: i.namespace ?? null,
        filter: i.filter ?? '',
      });
    }
  });
  // ── end s7a ──
  const target = useMemo(() => targetOf(view), [view]);
  const key = `${view.context ?? ''}|${view.sudo}`;
  // ── s7d: the cluster overview is cached per connection; «Обновить» asks again ──
  const askedTick = useRef(0);
  const overview = useLoad(
    () => {
      // Only the load «Обновить» started skips the cache.
      const force = tick !== askedTick.current;
      askedTick.current = tick;
      return cached(
        sessionId,
        `k8s.overview|${key}`,
        OVERVIEW_TTL_MS,
        () => k8sApi.overview(sessionId, target),
        force,
      );
    },
    key,
    tick,
  );
  // ── end s7d ──
  const data = overview.data;

  // First answer of a cluster: its default namespace (else `default`).
  useEffect(() => {
    if (overview.status !== 'ready' || view.namespace !== undefined || data?.problem) return;
    const ns = data?.defaultNamespace ?? (data?.namespaces.includes('default') ? 'default' : null);
    patch(sessionId, { namespace: data?.namespaces.length ? ns : (ns ?? 'default') });
  }, [overview.status, data, view.namespace, patch, sessionId]);

  const header = (
    <Header
      sessionId={sessionId}
      overview={data}
      busy={overview.status === 'loading'}
      onRefresh={() => setTick((n) => n + 1)}
      compact={compact}
    />
  );

  let body;
  if (overview.status === 'error' && !data) {
    body = (
      <PanelLayout>
        <ProblemView problem={overview.error} onRetry={() => setTick((n) => n + 1)} />
      </PanelLayout>
    );
  } else if (!data) {
    // The browser's own shape: the kind list on the left, the resource table beside it.
    body = (
      <PanelLayout direction={compact ? 'column' : 'row'} aria-label={t('k8s.loading')}>
        {!compact && (
          <Panel className="w-48 shrink-0">
            <ListSkeleton rows={10} />
          </Panel>
        )}
        <Panel className="flex-1">
          <TableSkeleton columns={[{ grow: 2 }, { width: 120 }, { width: 96 }, { width: 120 }]} />
        </Panel>
      </PanelLayout>
    );
  } else if (data.problem) {
    const p = explainProblem(data.problem);
    const trySudo =
      !view.sudo && ['k8s.no_config', 'k8s.kubeconfig_denied'].includes(p.code)
        ? () => patch(sessionId, { sudo: true, namespace: undefined })
        : undefined;
    body = (
      <PanelLayout>
        <ProblemView problem={p} onRetry={() => setTick((n) => n + 1)} onSudo={trySudo} />
      </PanelLayout>
    );
  } else if (view.namespace !== undefined) {
    body = (
      <Browser
        sessionId={sessionId}
        overview={data}
        kind={view.kind}
        namespace={view.namespace}
        compact={compact}
        onKind={(kind) => patch(sessionId, { kind })}
        tabId={tabId}
        focus={focus}
        onFocusDone={() => setFocus(null)}
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {header}
      <div className="flex min-h-0 flex-1 flex-col">{body}</div>
      <ScaleDialogHost />
      <PortForwardDialogHost />
    </div>
  );
}

function Header({
  sessionId,
  overview,
  busy,
  onRefresh,
  compact,
}: {
  sessionId: string;
  overview: K8sOverview | undefined;
  busy: boolean;
  onRefresh: () => void;
  compact?: boolean;
}) {
  const view = useK8sView((s) => s.bySession[sessionId] ?? DEFAULT_VIEW);
  const patch = useK8sView((s) => s.patch);
  const contexts = overview?.contexts ?? [];
  const context = view.context ?? overview?.context ?? '';
  const ready = overview && !overview.problem;
  return (
    <Toolbar label={t('ui3.modules.k8s.toolbar')} className={cn(compact && 'px-2')}>
      <Boxes className="size-(--icon) shrink-0 text-muted-foreground" aria-hidden />
      {contexts.length > 1 ? (
        <Choice
          label={t('k8s.context')}
          className="w-48 min-w-24 shrink"
          value={context}
          options={contexts.map((c) => ({ value: c.name, label: c.name }))}
          onChange={(v) => patch(sessionId, { context: v, namespace: undefined })}
        />
      ) : (
        <span className="min-w-0 truncate text-body font-semibold" title={t('k8s.context')}>
          {context || t('section.k8s')}
        </span>
      )}
      {ready && view.namespace !== undefined && (
        <NamespacePicker
          namespaces={overview.namespaces}
          value={view.namespace}
          onChange={(ns) => patch(sessionId, { namespace: ns })}
        />
      )}
      <label className="flex shrink-0 items-center gap-2 text-body text-muted-foreground">
        <ShieldCheck className="size-(--icon)" aria-hidden />
        <span title={t('k8s.sudoHint')}>sudo</span>
        <ToggleSwitch
          label={t('k8s.sudo')}
          checked={view.sudo}
          onChange={(sudo) => patch(sessionId, { sudo, namespace: undefined })}
        />
      </label>
      <ToolbarSpacer />
      {!compact && overview?.serverVersion && (
        <span
          className="min-w-0 truncate text-caption text-muted-foreground tabular-nums"
          title={overview.contexts.find((c) => c.name === context)?.server ?? undefined}
        >
          {t('k8s.version', { v: overview.serverVersion })}
        </span>
      )}
      <IconButton
        label={t('k8s.refresh')}
        busy={busy}
        icon={<RefreshCw className="size-(--icon)" />}
        onClick={onRefresh}
      />
    </Toolbar>
  );
}

/**
 * The namespace filter. Without the right to list namespaces (RBAC) the
 * user types one: kubectl then shows what that namespace allows.
 */
function NamespacePicker({
  namespaces,
  value,
  onChange,
}: {
  namespaces: string[];
  value: string | null;
  onChange: (ns: string | null) => void;
}) {
  const [text, setText] = useState(value ?? '');
  if (namespaces.length === 0) {
    return (
      <form
        className="flex items-center"
        onSubmit={(e) => {
          e.preventDefault();
          const ns = text.trim();
          if (/^[a-z0-9-]{1,63}$/.test(ns)) onChange(ns);
        }}
      >
        <Input
          aria-label={t('k8s.namespace')}
          title={t('k8s.namespaceTyped')}
          placeholder={t('k8s.namespace')}
          className="w-40"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => {
            const ns = text.trim();
            if (/^[a-z0-9-]{1,63}$/.test(ns) && ns !== value) onChange(ns);
          }}
        />
      </form>
    );
  }
  const options = [
    { value: ALL, label: t('k8s.allNamespaces') },
    ...namespaces.map((n) => ({ value: n, label: n })),
  ];
  if (value && !namespaces.includes(value)) options.push({ value, label: value });
  return (
    <Choice
      label={t('k8s.namespace')}
      className="w-44 min-w-24 shrink"
      value={value ?? ALL}
      options={options}
      onChange={(v) => onChange(v === ALL ? null : v)}
    />
  );
}

function ProblemView({
  problem,
  onRetry,
  onSudo,
}: {
  problem: Problem;
  onRetry: () => void;
  onSudo?: () => void;
}) {
  return (
    <Panel className="flex-1">
      <EmptyState
        icon={<CircleSlash />}
        title={problem.title}
        description={problem.detail}
        action={
          <div className="flex flex-wrap justify-center gap-2">
            <Button
              variant="primary"
              icon={<RefreshCw className="size-(--icon)" />}
              onClick={onRetry}
            >
              {t('caps.retry')}
            </Button>
            {onSudo && (
              <Button icon={<ShieldCheck className="size-(--icon)" />} onClick={onSudo}>
                {t('k8s.trySudo')}
              </Button>
            )}
          </div>
        }
      />
    </Panel>
  );
}

/** The kind navigation (ТЗ §19 «Разделы») and the list of the chosen kind. */
function Browser({
  sessionId,
  overview,
  kind,
  namespace,
  compact,
  onKind,
  // ── s7a: links ──
  tabId,
  focus,
  onFocusDone,
  // ── end s7a ──
}: {
  sessionId: string;
  overview: K8sOverview;
  kind: K8sKind;
  namespace: string | null;
  compact?: boolean;
  onKind: (kind: K8sKind) => void;
  // ── s7a: links ──
  tabId: string;
  focus: K8sFocus | null;
  onFocusDone: () => void;
  // ── end s7a ──
}) {
  const kinds = availableKinds(overview.helm);
  const current = kinds.some((k) => k.kind === kind) ? kind : 'pods';
  const nav = compact ? (
    <div className="flex h-(--h-toolbar) shrink-0 items-center border-b border-border px-(--pad-x)">
      <Choice
        label={t('k8s.kinds')}
        value={current}
        options={kinds.map((k) => ({ value: k.kind, label: t(k.label) }))}
        onChange={onKind}
      />
    </div>
  ) : (
    <Panel
      role="navigation"
      aria-label={t('k8s.kinds')}
      className="w-48 shrink-0"
      bodyClassName="gap-3 py-2"
      scroll
    >
      {GROUPS.map((g) => {
        const items = kinds.filter((k) => k.group === g.id);
        if (items.length === 0) return null;
        return (
          <div key={g.id} className="flex flex-col">
            <span className="px-(--pad-x) pb-1 text-caption font-medium text-muted-foreground">
              {t(g.label)}
            </span>
            {items.map((k) => (
              <button
                key={k.kind}
                type="button"
                aria-current={k.kind === current ? 'page' : undefined}
                // The ListRow look: row height, full-width selection, no gaps.
                className={cn(
                  'flex h-(--table-row-height) shrink-0 items-center truncate px-(--pad-x) text-left text-body outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
                  k.kind === current
                    ? 'bg-selection font-medium text-foreground'
                    : 'text-foreground hover:bg-accent',
                )}
                onClick={() => onKind(k.kind)}
              >
                {t(k.label)}
              </button>
            ))}
          </div>
        );
      })}
    </Panel>
  );
  const info = kindInfo(current);
  const pane = (
    <ResourcePane
      key={`${current}|${info.namespaced ? namespace : ''}`}
      sessionId={sessionId}
      kind={current}
      namespace={info.namespaced ? namespace : null}
      compact={compact}
      tabId={tabId}
      focus={focus?.kind === current ? focus : null}
      onFocusDone={onFocusDone}
    />
  );
  // Narrow: the kind choice is a strip above the cards; wide: a card on the left.
  return compact ? (
    <>
      {nav}
      <PanelLayout>{pane}</PanelLayout>
    </>
  ) : (
    <PanelLayout direction="row">
      {nav}
      {pane}
    </PanelLayout>
  );
}
