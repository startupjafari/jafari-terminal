import { useMemo, useState } from 'react';
import { CircleSlash, Inbox, RefreshCw, Search } from 'lucide-react';
import type { K8sItems, K8sKind, K8sUsageRow } from '@jafari-terminal/shared-types';

import type { CtxItem } from '../../../app/contextMenu';
import { Button, IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { EmptyState } from '../../../shared/ui/empty-state';
import { Input } from '../../../shared/ui/input';
import { Skeleton } from '../../../shared/ui/skeleton';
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
// ── s7a: links ──
import { toast } from '../../../stores/toasts';
import { linkItem, useWhenFound } from '../links/links';
import { k8sKindOf } from '../links/model';
import { k8sLinks } from './links';
// ── end s7a ──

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
  const [detail, setDetail] = useState<{ id: string; tab: DetailTab } | null>(null);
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
  const detailRow = detail ? byId(detail.id) : undefined;

  const open = (r: Row, tab?: DetailTab) => {
    const tabs = detailTabs(kind);
    if (tabs.length === 0) return;
    setDetail({ id: rowKey(r), tab: tab ?? tabs[0]! });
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
      setSelected([rowKey(r)]);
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
            if (detail?.id === rowKey(r)) setDetail(null);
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
    <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5">
      <div className="relative w-56 max-w-full">
        <Search
          size={14}
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          aria-label={t('k8s.filter')}
          placeholder={t('k8s.filter')}
          className="h-(--control-sm) pl-7"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      </div>
      <span className="text-xs text-muted-foreground tabular-nums">
        {items ? t('k8s.count', { n: rows.length, total: items.items.length }) : ''}
      </span>
      {wantsTop && top.status === 'error' && (
        <span className="truncate text-xs text-muted-foreground" title={top.error.detail}>
          {t('k8s.noUsage', { why: top.error.title })}
        </span>
      )}
      <span className="flex-1" />
      <IconButton
        label={t('k8s.refresh')}
        busy={list.status === 'loading' && !!items}
        icon={<RefreshCw size={16} />}
        onClick={reload}
      />
    </div>
  );

  let body;
  if (list.status === 'error' && !items) {
    body = (
      <div className="flex min-h-0 flex-1 p-4">
        <EmptyState
          icon={<CircleSlash size={24} />}
          title={list.error.title}
          description={list.error.detail}
          action={
            <Button icon={<RefreshCw size={16} />} onClick={reload}>
              {t('caps.retry')}
            </Button>
          }
        />
      </div>
    );
  } else if (!items) {
    body = (
      <div className="flex min-h-0 flex-1 flex-col gap-2 p-3" aria-busy="true">
        <Skeleton className="h-6" />
        <Skeleton className="h-6" />
        <Skeleton className="h-6" />
      </div>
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
          <div className="flex flex-col items-center gap-2 p-8 text-sm text-muted-foreground">
            <Inbox size={20} aria-hidden />
            {filter
              ? t('k8s.emptyFilter')
              : info.namespaced && namespace
                ? t('k8s.emptyIn', { ns: namespace })
                : t('k8s.empty')}
          </div>
        }
      />
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {toolbar}
      {list.status === 'error' && items && (
        <p
          role="alert"
          className="shrink-0 border-b border-warning/40 bg-warning/10 px-3 py-1 text-sm"
          title={list.error.detail}
        >
          {list.error.title}: {list.error.detail}
        </p>
      )}
      <div
        className={cn(
          'flex min-h-0 flex-1 flex-col',
          detailRow && !compact && 'basis-1/2',
          detailRow && compact && 'hidden',
        )}
      >
        {body}
      </div>
      {detailRow && detail && (
        <Details
          key={detail.id}
          sessionId={sessionId}
          target={target}
          kind={kind}
          row={detailRow}
          tab={detail.tab}
          onTab={(tab) => setDetail({ ...detail, tab })}
          onClose={() => setDetail(null)}
          onChanged={reload}
          actions={actions}
          compact={compact}
        />
      )}
    </div>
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
