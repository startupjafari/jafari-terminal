import { useEffect, useMemo, useState } from 'react';
import { Inbox, RefreshCw, SearchX } from 'lucide-react';
import type { K8sItems, K8sKind, K8sUsageRow } from '@jafari-terminal/shared-types';

import type { CtxItem } from '../../../app/contextMenu';
import { Button, IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { Panel } from '../../../shared/ui/panel';
import { SearchInput } from '../../../shared/ui/search-input';
import { TableSkeleton } from '../../../shared/ui/skeletons';
import { Toolbar, ToolbarSpacer } from '../../../shared/ui/toolbar';
import { askPortForward, askReplicas, k8sActions } from './actions';
import { k8sApi } from './api';
import {
  configMapColumns,
  cronJobColumns,
  eventColumns,
  helmColumns,
  ingressColumns,
  jobColumns,
  namespaceColumns,
  nodeColumns,
  podColumns,
  pvColumns,
  pvcColumns,
  secretColumns,
  serviceColumns,
  usageKey,
  workloadColumns,
} from './columns';
import { Details, detailTabs, type DetailTab } from './Details';
import { kindInfo, objectRef } from './kinds';
import { useLoad } from './load';
import { DEFAULT_VIEW, targetOf, useK8sView } from './store';
import { DetailsSplit } from '../../../shared/ui/details-split';
// ── s7a: links ──
import { toast } from '../../../stores/toasts';
import { linkItem, useWhenFound } from '../links/links';
import { k8sKindOf } from '../links/model';
import { k8sLinks } from './links';
// ── end s7a ──

/** How long the selection rests before its details load. */
const DETAILS_DELAY_MS = 200;

/** Any row of any list. */
export type Row = K8sItems['items'][number];
type Col = DataTableColumn<Row>;

export function rowKey(r: Row): string {
  if ('id' in r) return r.id;
  return 'namespace' in r ? `${r.namespace}/${r.name}` : r.name;
}

export function rowName(r: Row): string {
  return 'name' in r ? r.name : `${r.objectKind}/${r.objectName}`;
}

export function rowNamespace(r: Row): string | null {
  return 'namespace' in r ? r.namespace : null;
}

/** What the filter box matches. */
export function searchText(r: Row): string {
  const base = 'name' in r ? r.name : `${r.objectKind}/${r.objectName} ${r.reason} ${r.message}`;
  return `${base} ${rowNamespace(r) ?? ''}`.toLowerCase();
}

/** Ports a service lists (`80/TCP`, `8080:30080/TCP` → 80, 8080). */
export function servicePorts(ports: readonly string[]): number[] {
  return ports
    .map((p) => Number(p.split(/[:/]/)[0]))
    .filter((n) => Number.isInteger(n) && n > 0 && n <= 65535);
}

const cast = <T,>(cols: DataTableColumn<T>[]): Col[] => cols as unknown as Col[];

function columnsFor(
  items: K8sItems,
  now: number,
  usage: ReadonlyMap<string, K8sUsageRow> | null,
): Col[] {
  switch (items.kind) {
    case 'pods':
      return cast(podColumns(now, usage));
    case 'nodes':
      return cast(nodeColumns(now, usage));
    case 'namespaces':
      return cast(namespaceColumns(now));
    case 'deployments':
    case 'statefulSets':
      return cast(workloadColumns(now, false));
    case 'daemonSets':
      return cast(workloadColumns(now, true));
    case 'jobs':
      return cast(jobColumns(now));
    case 'cronJobs':
      return cast(cronJobColumns(now));
    case 'services':
      return cast(serviceColumns(now));
    case 'ingresses':
      return cast(ingressColumns(now));
    case 'configMaps':
      return cast(configMapColumns(now));
    case 'secrets':
      return cast(secretColumns(now));
    case 'persistentVolumes':
      return cast(pvColumns(now));
    case 'persistentVolumeClaims':
      return cast(pvcColumns(now));
    case 'events':
      return cast(eventColumns(now));
    case 'helmReleases':
      return cast(helmColumns(now));
  }
}

/**
 * One kind's list (namespace filter applied): sortable, filterable,
 * virtualized (DataTable), CPU/RAM from the Metrics API next to pods and
 * nodes, a context menu with the kind's actions, details below.
 */
export function ResourcePane({
  sessionId,
  kind,
  namespace,
  compact,
  // ── s7a: links ──
  tabId,
  focus = null,
  onFocusDone,
  // ── end s7a ──
}: {
  sessionId: string;
  kind: K8sKind;
  namespace: string | null;
  compact?: boolean;
  // ── s7a: links ──
  tabId?: string;
  /** An object a link asked for (selected and opened), or a filter. */
  focus?: K8sFocus | null;
  onFocusDone?: () => void;
  // ── end s7a ──
}) {
  const view = useK8sView((s) => s.bySession[sessionId] ?? DEFAULT_VIEW);
  const target = useMemo(() => targetOf(view), [view]);
  const info = kindInfo(kind);
  const [tick, setTick] = useState(0);
  const key = `${view.context ?? ''}|${view.sudo}|${kind}|${namespace ?? '*'}`;
  const list = useLoad(
    // Ages count from when the list arrived.
    () => k8sApi.list(sessionId, target, kind, namespace).then((l) => ({ l, at: Date.now() })),
    key,
    tick,
  );
  const wantsTop = kind === 'pods' || kind === 'nodes';
  const top = useLoad(
    () =>
      wantsTop ? k8sApi.top(sessionId, target, kind === 'nodes', namespace) : Promise.resolve(null),
    key,
    tick,
  );
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  // The details follow the selection (ADR-0035 §8): one selected object
  // shows them, none or several hide them. Only the tab is remembered.
  const [tab, setTab] = useState<DetailTab | null>(null);
  const tabs = detailTabs(kind);
  const one = selected.length === 1 && tabs.length > 0 ? selected[0]! : null;
  // Arrow keys walk the list: the details (a kubectl call each) wait until
  // the selection settles; clearing it hides them at once.
  const [shownId, setShownId] = useState<string | null>(one);
  // (`detailRow` below also needs `shownId === one`, so a cleared or changed
  // selection hides the old details at once.)
  useEffect(() => {
    if (one === null) return;
    const timer = setTimeout(() => setShownId(one), DETAILS_DELAY_MS);
    return () => clearTimeout(timer);
  }, [one]);
  const actions = useMemo(() => k8sActions(sessionId, target), [sessionId, target]);
  const reload = () => setTick((n) => n + 1);

  const items = list.data?.l;
  const now = list.data?.at ?? 0;
  const usage = useMemo(() => {
    if (!top.data) return null;
    return new Map(top.data.map((u) => [usageKey(u.namespace, u.name), u]));
  }, [top.data]);
  const columns = useMemo(
    () => (items ? columnsFor(items, now, wantsTop ? usage : null) : []),
    [items, now, usage, wantsTop],
  );
  const rows = useMemo(() => {
    const all: readonly Row[] = items?.items ?? [];
    const q = filter.trim().toLowerCase();
    return q ? all.filter((r) => searchText(r).includes(q)) : all;
  }, [items, filter]);

  const byId = (id: string) => items?.items.find((r) => rowKey(r) === id);
  const detailRow = shownId !== null && shownId === one ? byId(shownId) : undefined;
  const detailTab = tab && tabs.includes(tab) ? tab : (tabs[0] ?? null);

  /** Selects the object (its details show) on `tab`, at once. */
  const open = (r: Row, next?: DetailTab) => {
    if (tabs.length === 0) return;
    const id = rowKey(r);
    setSelected([id]);
    setShownId(id);
    if (next) setTab(next);
  };

  // ── s7a: links ──
  useWhenFound<K8sItems, K8sFocus>(
    items ? [items] : null,
    focus,
    () => true,
    (list, f) => {
      onFocusDone?.();
      setFilter(f.filter);
      if (!f.name) return;
      const r = list.items.find(
        (x) => rowName(x) === f.name && (!f.namespace || rowNamespace(x) === f.namespace),
      );
      if (!r) {
        toast.info(t('links.notFound.k8s', { name: f.name }));
        return;
      }
      open(r);
    },
  );
  // ── end s7a ──

  const menu = (sel: Row[]): CtxItem[] => {
    const r = sel[0];
    if (!r || !('name' in r)) {
      // ── s7a: links ── an event → its object
      if (r && 'objectKind' in r && tabId) {
        const kind = k8sKindOf(r.objectKind);
        return [
          kind
            ? linkItem(
                tabId,
                sessionId,
                {
                  section: 'k8s',
                  kind,
                  name: r.objectName,
                  ...(kindInfo(kind).namespaced ? { namespace: r.namespace } : {}),
                },
                t('links.eventObject', { name: `${r.objectKind}/${r.objectName}` }),
              )
            : false,
          'separator',
          { label: t('k8s.refresh'), action: reload },
        ];
      }
      // ── end s7a ──
      return [{ label: t('k8s.refresh'), action: reload }];
    }
    const obj = objectRef(kind, { name: r.name, namespace: rowNamespace(r) ?? undefined });
    const tabs = detailTabs(kind);
    const done = (ok: boolean) => ok && reload();
    const items: CtxItem[] = tabs.map((tab) => ({
      label: t(`k8s.tab.${tab}`),
      action: () => open(r, tab),
    }));
    if (kind === 'pods' && 'containers' in r) {
      const ns = r.namespace;
      if (r.containers.length > 1) {
        items.push({
          label: t('k8s.act.shell'),
          items: r.containers.map((c) => ({
            label: c,
            action: () => void actions.shell(ns, r.name, c),
          })),
        });
      } else {
        items.push({
          label: t('k8s.act.shell'),
          action: () => void actions.shell(ns, r.name, r.containers[0] ?? null),
        });
      }
    }
    if (['pods', 'services', 'deployments', 'statefulSets'].includes(kind) && obj.namespace) {
      const ports = 'ports' in r && Array.isArray(r.ports) ? servicePorts(r.ports) : [];
      const ns = obj.namespace;
      items.push({
        label: t('k8s.act.portForward'),
        action: async () => {
          const req = await askPortForward({ kind, namespace: ns, name: r.name }, ports);
          if (req) await actions.portForward(req);
        },
      });
    }
    if (info.scale && 'desired' in r) {
      items.push('separator', {
        label: t('k8s.act.scale'),
        action: async () => {
          const n = await askReplicas(obj, r.desired);
          if (n !== null) done(await actions.scale(obj, n));
        },
      });
    }
    if (info.rollout) {
      if (!info.scale) items.push('separator');
      items.push(
        { label: t('k8s.act.restart'), action: async () => done(await actions.restart(obj)) },
        { label: t('k8s.act.undo'), action: async () => done(await actions.undo(obj, null)) },
      );
    }
    if (info.remove) {
      items.push('separator', {
        label: t('k8s.act.delete'),
        action: async () => {
          if (await actions.remove(obj)) {
            setSelected((sel) => sel.filter((id) => id !== rowKey(r)));
            reload();
          }
        },
      });
    }
    // ── s7a: links ──
    if (tabId) items.push('separator', ...k8sLinks(tabId, sessionId, kind, r, view));
    // ── end s7a ──
    items.push('separator', { label: t('k8s.refresh'), action: reload });
    return items;
  };

  const toolbar = (
    <Toolbar label={t('ui3.modules.k8s.listToolbar', { kind: t(info.label) })} bordered={false}>
      <SearchInput
        aria-label={t('k8s.filter')}
        placeholder={t('k8s.filter')}
        className="w-56 min-w-32 shrink"
        value={filter}
        onValueChange={setFilter}
      />
      <span className="shrink-0 text-caption text-muted-foreground tabular-nums">
        {items ? t('k8s.count', { n: rows.length, total: items.items.length }) : ''}
      </span>
      {wantsTop && top.status === 'error' && (
        <span
          className="min-w-0 truncate text-caption text-muted-foreground"
          title={top.error.detail}
        >
          {t('k8s.noUsage', { why: top.error.title })}
        </span>
      )}
      <ToolbarSpacer />
      <IconButton
        label={t('k8s.refresh')}
        busy={list.status === 'loading' && !!items}
        icon={<RefreshCw className="size-(--icon)" />}
        onClick={reload}
      />
    </Toolbar>
  );

  let body;
  if (list.status === 'error' && !items) {
    body = (
      <ErrorState
        title={list.error.title}
        message={list.error.detail}
        onRetry={reload}
        retryLabel={t('caps.retry')}
      />
    );
  } else if (!items) {
    // The columns come with the answer (per kind): a generic table shape until then.
    body = (
      <TableSkeleton
        columns={[{ grow: 2 }, { width: 120 }, { width: 96 }, { width: 120 }, { width: 96 }]}
      />
    );
  } else {
    body = (
      <DataTable<Row>
        label={t(info.label)}
        tableId={`k8s.${kind}`}
        rows={rows}
        columns={columns}
        getRowId={rowKey}
        zebra
        className="min-h-0 flex-1"
        defaultSort={kind === 'events' ? { column: 'last', direction: 'asc' } : null}
        selected={selected}
        onSelectionChange={(sel) => setSelected(sel)}
        // A failed refresh: a strip under the header, the rows stay.
        error={list.status === 'error' ? `${list.error.title}: ${list.error.detail}` : null}
        onRetry={reload}
        onActivate={(rs) => rs[0] && open(rs[0])}
        onDelete={(rs) => {
          const r = rs[0];
          if (!r || !info.remove || !('name' in r)) return;
          const obj = objectRef(kind, { name: r.name, namespace: rowNamespace(r) ?? undefined });
          void actions.remove(obj).then((ok) => ok && reload());
        }}
        contextMenu={menu}
        typeahead={rowName}
        empty={
          filter ? (
            <EmptyState
              icon={<SearchX />}
              title={t('k8s.emptyFilter')}
              action={
                <Button variant="secondary" onClick={() => setFilter('')}>
                  {t('ui4.admin.resetFilter')}
                </Button>
              }
            />
          ) : (
            <EmptyState
              icon={<Inbox />}
              title={
                info.namespaced && namespace ? t('k8s.emptyIn', { ns: namespace }) : t('k8s.empty')
              }
            />
          )
        }
      />
    );
  }

  const listPanel = (
    <Panel aria-label={t(info.label)} toolbar={toolbar} className="min-h-0 flex-1">
      {body}
    </Panel>
  );
  const details = detailRow && detailTab && (
    <Details
      key={shownId}
      sessionId={sessionId}
      target={target}
      kind={kind}
      row={detailRow}
      tab={detailTab}
      onTab={setTab}
      onClose={() => setSelected([])}
      onChanged={reload}
      actions={actions}
      compact={compact}
    />
  );

  // Narrow (hybrid pane): the details take the place of the list.
  if (compact) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className={details ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>{listPanel}</div>
        {details}
      </div>
    );
  }
  return (
    <DetailsSplit
      direction="vertical"
      id="k8s.details"
      defaultSize={320}
      minSize={160}
      minOtherSize={140}
      label={t('ui3.modules.k8s.resizeDetails')}
      details={details}
    >
      {listPanel}
    </DetailsSplit>
  );
}

// ── s7a: links ──
/** What a link asked a kind's list to show. */
export interface K8sFocus {
  kind: K8sKind;
  name: string | null;
  namespace: string | null;
  /** The list's filter text. */
  filter: string;
}
// ── end s7a ──
