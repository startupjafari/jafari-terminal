import type {
  K8sConfigMapRow,
  K8sCronJobRow,
  K8sEventRow,
  K8sHealth,
  K8sHelmRelease,
  K8sIngressRow,
  K8sJobRow,
  K8sNamespaceRow,
  K8sNodeRow,
  K8sPodRow,
  K8sPvcRow,
  K8sPvRow,
  K8sSecretRow,
  K8sServiceRow,
  K8sUsageRow,
  K8sWorkloadRow,
} from '@jafari-terminal/shared-types';

import type { DataTableColumn } from '../../../components/DataTable';
import { t } from '../../../shared/i18n';
import { StatusIndicator } from '../../../shared/ui/status-indicator';
import { age, bytes, cpu, duration } from './format';
import { HEALTH_LABEL, HEALTH_STATUS } from './kinds';

type Col<T> = DataTableColumn<T>;

/** A health mark (shape + colour) with the status text next to it. */
export function Health({ health, text }: { health: K8sHealth; text: string }) {
  return (
    <span className="flex min-w-0" title={t(HEALTH_LABEL[health])}>
      <StatusIndicator status={HEALTH_STATUS[health]} label={text} />
    </span>
  );
}

const list = (v: readonly string[]) => (v.length ? v.join(', ') : '—');

function name<T extends { name: string }>(): Col<T> {
  return {
    id: 'name',
    header: t('k8s.col.name'),
    width: 240,
    // Grows, but stops: the status, ready and age columns keep their room.
    grow: true,
    maxWidth: 440,
    pinned: true,
    cell: (r) => <span className="truncate font-medium">{r.name}</span>,
    cellTitle: (r) => r.name,
    sortValue: (r) => r.name,
    selectable: true,
  };
}

function namespace<T extends { namespace: string }>(): Col<T> {
  return {
    id: 'namespace',
    header: t('k8s.col.namespace'),
    width: 140,
    optional: true,
    cell: (r) => <span className="truncate text-muted-foreground">{r.namespace}</span>,
    sortValue: (r) => r.namespace,
  };
}

function created<T extends { created: number | null }>(now: number): Col<T> {
  return {
    id: 'age',
    header: t('k8s.col.age'),
    width: 72,
    align: 'end',
    descFirst: false,
    cell: (r) => age(r.created, now),
    // Newest first when sorted «up»: by negative creation time.
    sortValue: (r) => (r.created == null ? null : -r.created),
  };
}

function text<T>(
  id: string,
  header: string,
  width: number,
  get: (r: T) => string | null,
  opts: Partial<Col<T>> = {},
): Col<T> {
  return {
    id,
    header,
    width,
    cell: (r) => <span className="truncate">{get(r) ?? '—'}</span>,
    cellTitle: (r) => get(r) ?? undefined,
    sortValue: (r) => get(r),
    ...opts,
  };
}

function num<T>(id: string, header: string, get: (r: T) => number, width = 80): Col<T> {
  return { id, header, width, align: 'end', cell: (r) => get(r), sortValue: (r) => get(r) };
}

function usageCols<T extends { name: string; namespace?: string }>(
  usage: ReadonlyMap<string, K8sUsageRow> | null,
  key: (r: T) => string,
): Col<T>[] {
  if (!usage) return [];
  const u = (r: T) => usage.get(key(r));
  return [
    {
      id: 'cpuUse',
      header: t('k8s.col.cpuUse'),
      width: 80,
      align: 'end',
      descFirst: true,
      cell: (r) => {
        const x = u(r);
        if (!x) return '—';
        return x.cpuPercent != null ? `${cpu(x.cpuMillis)} · ${x.cpuPercent}%` : cpu(x.cpuMillis);
      },
      sortValue: (r) => u(r)?.cpuMillis ?? null,
    },
    {
      id: 'memUse',
      header: t('k8s.col.memUse'),
      width: 96,
      align: 'end',
      descFirst: true,
      cell: (r) => {
        const x = u(r);
        if (!x) return '—';
        return x.memoryPercent != null
          ? `${bytes(x.memoryBytes)} · ${x.memoryPercent}%`
          : bytes(x.memoryBytes);
      },
      sortValue: (r) => u(r)?.memoryBytes ?? null,
    },
  ];
}

export const usageKey = (namespace: string, name: string) => `${namespace}/${name}`;

export function podColumns(
  now: number,
  usage: ReadonlyMap<string, K8sUsageRow> | null,
): Col<K8sPodRow>[] {
  return [
    name(),
    namespace(),
    {
      id: 'status',
      header: t('k8s.col.status'),
      width: 170,
      cell: (r) => <Health health={r.health} text={r.status} />,
      sortValue: (r) => r.status,
    },
    {
      id: 'ready',
      header: t('k8s.col.ready'),
      width: 64,
      align: 'end',
      cell: (r) => `${r.ready}/${r.total}`,
      sortValue: (r) => (r.total ? r.ready / r.total : 0),
    },
    num('restarts', t('k8s.col.restarts'), (r) => r.restarts),
    ...usageCols<K8sPodRow>(usage, (r) => usageKey(r.namespace, r.name)),
    text('node', t('k8s.col.node'), 140, (r) => r.node, { optional: true }),
    text('ip', 'IP', 110, (r) => r.ip, { optional: true, defaultHidden: true }),
    text('owner', t('k8s.col.owner'), 180, (r) => r.owner, {
      optional: true,
      defaultHidden: true,
    }),
    created(now),
  ];
}

export function nodeColumns(
  now: number,
  usage: ReadonlyMap<string, K8sUsageRow> | null,
): Col<K8sNodeRow>[] {
  return [
    name(),
    {
      id: 'status',
      header: t('k8s.col.status'),
      width: 170,
      cell: (r) => <Health health={r.health} text={r.status} />,
      sortValue: (r) => r.status,
    },
    text('roles', t('k8s.col.roles'), 140, (r) => list(r.roles)),
    text('version', t('k8s.col.version'), 120, (r) => r.version),
    ...usageCols<K8sNodeRow>(usage, (r) => usageKey('', r.name)),
    {
      id: 'capacity',
      header: t('k8s.col.capacity'),
      width: 120,
      align: 'end',
      cell: (r) => `${cpu(r.cpuMillis)} · ${bytes(r.memoryBytes)}`,
      sortValue: (r) => r.memoryBytes,
    },
    text('ip', 'IP', 110, (r) => r.internalIp, { optional: true }),
    text('os', t('k8s.col.os'), 180, (r) => r.osImage, { optional: true, defaultHidden: true }),
    text('runtime', t('k8s.col.runtime'), 160, (r) => r.runtime, {
      optional: true,
      defaultHidden: true,
    }),
    created(now),
  ];
}

export function namespaceColumns(now: number): Col<K8sNamespaceRow>[] {
  return [name(), text('phase', t('k8s.col.status'), 120, (r) => r.phase), created(now)];
}

export function workloadColumns(now: number, daemon: boolean): Col<K8sWorkloadRow>[] {
  return [
    name(),
    namespace(),
    {
      id: 'ready',
      header: daemon ? t('k8s.col.readyNodes') : t('k8s.col.ready'),
      width: 90,
      cell: (r) => (
        <Health health={r.health} text={`${r.ready}/${r.desired}${r.paused ? ' ⏸' : ''}`} />
      ),
      sortValue: (r) => (r.desired ? r.ready / r.desired : 1),
    },
    num('updated', t('k8s.col.updated'), (r) => r.updated),
    num('available', t('k8s.col.available'), (r) => r.available),
    text('images', t('k8s.col.images'), 240, (r) => list(r.images), { optional: true }),
    text('selector', t('k8s.col.selector'), 160, (r) => r.selector || null, {
      optional: true,
      defaultHidden: true,
    }),
    created(now),
  ];
}

export function jobColumns(now: number): Col<K8sJobRow>[] {
  return [
    name(),
    namespace(),
    {
      id: 'status',
      header: t('k8s.col.status'),
      width: 120,
      cell: (r) => <Health health={r.health} text={r.status} />,
      sortValue: (r) => r.status,
    },
    {
      id: 'completions',
      header: t('k8s.col.completions'),
      width: 90,
      align: 'end',
      cell: (r) => `${r.succeeded}/${r.completions}`,
      sortValue: (r) => r.succeeded,
    },
    num('failed', t('k8s.col.failed'), (r) => r.failed),
    {
      id: 'duration',
      header: t('k8s.col.duration'),
      width: 80,
      align: 'end',
      cell: (r) => duration(r.durationMs),
      sortValue: (r) => r.durationMs,
    },
    text('owner', t('k8s.col.cronJob'), 140, (r) => r.owner, { optional: true }),
    created(now),
  ];
}

export function cronJobColumns(now: number): Col<K8sCronJobRow>[] {
  return [
    name(),
    namespace(),
    text('schedule', t('k8s.col.schedule'), 130, (r) => r.schedule, {
      className: 'font-mono',
    }),
    text('tz', t('k8s.col.timeZone'), 110, (r) => r.timeZone, {
      optional: true,
      defaultHidden: true,
    }),
    {
      id: 'suspend',
      header: t('k8s.col.suspended'),
      width: 90,
      cell: (r) => (r.suspend ? t('k8s.yes') : t('k8s.no')),
      sortValue: (r) => (r.suspend ? 1 : 0),
    },
    num('active', t('k8s.col.active'), (r) => r.active),
    {
      id: 'last',
      header: t('k8s.col.lastSchedule'),
      width: 110,
      align: 'end',
      cell: (r) => (r.lastSchedule == null ? '—' : age(r.lastSchedule, now)),
      sortValue: (r) => (r.lastSchedule == null ? null : -r.lastSchedule),
    },
    created(now),
  ];
}

export function serviceColumns(now: number): Col<K8sServiceRow>[] {
  return [
    name(),
    namespace(),
    text('type', t('k8s.col.type'), 110, (r) => r.serviceType),
    text('clusterIp', 'Cluster IP', 120, (r) => r.clusterIp),
    text('external', t('k8s.col.external'), 140, (r) =>
      r.external.length ? list(r.external) : null,
    ),
    text('ports', t('k8s.col.ports'), 180, (r) => list(r.ports), { className: 'font-mono' }),
    text('selector', t('k8s.col.selector'), 160, (r) => r.selector || null, {
      optional: true,
      defaultHidden: true,
    }),
    created(now),
  ];
}

export function ingressColumns(now: number): Col<K8sIngressRow>[] {
  return [
    name(),
    namespace(),
    text('class', t('k8s.col.class'), 100, (r) => r.class),
    text('hosts', t('k8s.col.hosts'), 200, (r) => list(r.hosts)),
    text('backends', t('k8s.col.backends'), 220, (r) =>
      r.rules.length ? r.rules.map((x) => `${x.path} → ${x.backend}`).join(', ') : null,
    ),
    text('address', t('k8s.col.address'), 120, (r) =>
      r.addresses.length ? list(r.addresses) : null,
    ),
    {
      id: 'tls',
      header: 'TLS',
      width: 56,
      cell: (r) => (r.tls ? t('k8s.yes') : t('k8s.no')),
      sortValue: (r) => (r.tls ? 1 : 0),
    },
    created(now),
  ];
}

export function configMapColumns(now: number): Col<K8sConfigMapRow>[] {
  return [
    name(),
    namespace(),
    num('keys', t('k8s.col.keys'), (r) => r.keys.length),
    text('keyNames', t('k8s.col.keyNames'), 260, (r) => list(r.keys.map((k) => k.name)), {
      optional: true,
    }),
    created(now),
  ];
}

export function secretColumns(now: number): Col<K8sSecretRow>[] {
  return [
    name(),
    namespace(),
    text('type', t('k8s.col.type'), 200, (r) => r.secretType),
    num('keys', t('k8s.col.keys'), (r) => r.keys.length),
    created(now),
  ];
}

export function pvColumns(now: number): Col<K8sPvRow>[] {
  return [
    name(),
    {
      id: 'status',
      header: t('k8s.col.status'),
      width: 110,
      cell: (r) => <Health health={r.health} text={r.status} />,
      sortValue: (r) => r.status,
    },
    {
      id: 'capacity',
      header: t('k8s.col.size'),
      width: 80,
      align: 'end',
      cell: (r) => bytes(r.capacity),
      sortValue: (r) => r.capacity,
    },
    text('claim', t('k8s.col.claim'), 180, (r) => r.claim),
    text('class', t('k8s.col.storageClass'), 120, (r) => r.storageClass),
    text('reclaim', t('k8s.col.reclaim'), 90, (r) => r.reclaimPolicy, { optional: true }),
    text('modes', t('k8s.col.accessModes'), 140, (r) => list(r.accessModes), {
      optional: true,
      defaultHidden: true,
    }),
    created(now),
  ];
}

export function pvcColumns(now: number): Col<K8sPvcRow>[] {
  return [
    name(),
    namespace(),
    {
      id: 'status',
      header: t('k8s.col.status'),
      width: 110,
      cell: (r) => <Health health={r.health} text={r.status} />,
      sortValue: (r) => r.status,
    },
    {
      id: 'capacity',
      header: t('k8s.col.size'),
      width: 80,
      align: 'end',
      cell: (r) => bytes(r.capacity ?? r.requested),
      sortValue: (r) => r.capacity ?? r.requested,
    },
    text('volume', t('k8s.col.volume'), 220, (r) => r.volume, { optional: true }),
    text('class', t('k8s.col.storageClass'), 120, (r) => r.storageClass),
    text('modes', t('k8s.col.accessModes'), 140, (r) => list(r.accessModes), {
      optional: true,
      defaultHidden: true,
    }),
    created(now),
  ];
}

export function eventColumns(now: number): Col<K8sEventRow>[] {
  return [
    {
      id: 'last',
      header: t('k8s.col.lastSeen'),
      width: 72,
      align: 'end',
      cell: (r) => age(r.lastSeen, now),
      sortValue: (r) => (r.lastSeen == null ? null : -r.lastSeen),
    },
    {
      id: 'type',
      header: t('k8s.col.type'),
      width: 90,
      cell: (r) => (
        <Health health={r.eventType === 'Warning' ? 'warning' : 'done'} text={r.eventType} />
      ),
      sortValue: (r) => r.eventType,
    },
    text('reason', t('k8s.col.reason'), 140, (r) => r.reason),
    text('object', t('k8s.col.object'), 200, (r) => `${r.objectKind}/${r.objectName}`),
    text('message', t('k8s.col.message'), 360, (r) => r.message, {
      grow: 1.5,
      maxWidth: 960,
      selectable: true,
    }),
    namespace(),
    num('count', t('k8s.col.count'), (r) => r.count, 64),
  ];
}

export function helmColumns(now: number): Col<K8sHelmRelease>[] {
  return [
    name(),
    namespace(),
    text('chart', t('k8s.col.chart'), 200, (r) => r.chart),
    text('appVersion', t('k8s.col.appVersion'), 110, (r) => r.appVersion || null),
    num('revision', t('k8s.col.revision'), (r) => r.revision),
    text('status', t('k8s.col.status'), 110, (r) => r.status),
    {
      id: 'updated',
      header: t('k8s.col.updatedAt'),
      width: 90,
      align: 'end',
      cell: (r) => age(r.updated, now),
      sortValue: (r) => (r.updated == null ? null : -r.updated),
    },
  ];
}
