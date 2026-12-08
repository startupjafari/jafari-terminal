import type { K8sHealth, K8sKind, K8sObjectRef } from '@jafari-terminal/shared-types';

import type { MessageKey } from '../../../shared/i18n';
import type { Status } from '../../../shared/ui/status-indicator';

/** The navigation groups of the section (ТЗ §19 «Разделы»). */
export type KindGroup = 'cluster' | 'workloads' | 'network' | 'config' | 'storage' | 'helm';

export interface KindInfo {
  kind: K8sKind;
  label: MessageKey;
  group: KindGroup;
  /** Lives in a namespace (the namespace filter applies). */
  namespaced: boolean;
  /** `kubectl describe` and `get -o yaml` work on a row. */
  inspect: boolean;
  /** `kubectl scale`. */
  scale: boolean;
  /** `rollout restart|history|undo`. */
  rollout: boolean;
  /** `kubectl delete` from the section (mirrors `K8sKind::deletable`). */
  remove: boolean;
}

const k = (
  kind: K8sKind,
  label: MessageKey,
  group: KindGroup,
  opts: Partial<Omit<KindInfo, 'kind' | 'label' | 'group'>> = {},
): KindInfo => ({
  kind,
  label,
  group,
  namespaced: true,
  inspect: true,
  scale: false,
  rollout: false,
  remove: true,
  ...opts,
});

export const KINDS: readonly KindInfo[] = [
  k('namespaces', 'k8s.kind.namespaces', 'cluster', { namespaced: false, remove: false }),
  k('nodes', 'k8s.kind.nodes', 'cluster', { namespaced: false, remove: false }),
  k('events', 'k8s.kind.events', 'cluster', { inspect: false, remove: false }),
  k('pods', 'k8s.kind.pods', 'workloads'),
  k('deployments', 'k8s.kind.deployments', 'workloads', { scale: true, rollout: true }),
  k('statefulSets', 'k8s.kind.statefulSets', 'workloads', { scale: true, rollout: true }),
  k('daemonSets', 'k8s.kind.daemonSets', 'workloads', { rollout: true }),
  k('jobs', 'k8s.kind.jobs', 'workloads'),
  k('cronJobs', 'k8s.kind.cronJobs', 'workloads'),
  k('services', 'k8s.kind.services', 'network'),
  k('ingresses', 'k8s.kind.ingresses', 'network'),
  k('configMaps', 'k8s.kind.configMaps', 'config'),
  k('secrets', 'k8s.kind.secrets', 'config'),
  k('persistentVolumes', 'k8s.kind.persistentVolumes', 'storage', {
    namespaced: false,
    remove: false,
  }),
  k('persistentVolumeClaims', 'k8s.kind.persistentVolumeClaims', 'storage'),
  k('helmReleases', 'k8s.kind.helmReleases', 'helm', { inspect: false, remove: false }),
];

export const GROUPS: readonly { id: KindGroup; label: MessageKey }[] = [
  { id: 'cluster', label: 'k8s.group.cluster' },
  { id: 'workloads', label: 'k8s.group.workloads' },
  { id: 'network', label: 'k8s.group.network' },
  { id: 'config', label: 'k8s.group.config' },
  { id: 'storage', label: 'k8s.group.storage' },
  { id: 'helm', label: 'k8s.group.helm' },
];

export function kindInfo(kind: K8sKind): KindInfo {
  return KINDS.find((x) => x.kind === kind) ?? KINDS[3]!;
}

/** Kinds offered on this cluster: Helm only when `helm` is installed. */
export function availableKinds(helm: boolean): KindInfo[] {
  return KINDS.filter((x) => x.kind !== 'helmReleases' || helm);
}

/** What every row has: enough to name the object to the core. */
export interface NamedRow {
  name: string;
  namespace?: string;
}

export function objectRef(kind: K8sKind, row: NamedRow): K8sObjectRef {
  const info = kindInfo(kind);
  return {
    kind,
    namespace: info.namespaced ? (row.namespace ?? null) : null,
    name: row.name,
  };
}

/** A stable row id within one list. */
export function rowId(row: NamedRow & { id?: string }): string {
  return row.id ?? (row.namespace ? `${row.namespace}/${row.name}` : row.name);
}

/** Tone of a health dot, in the app's palette. */
/** An object's health as a `StatusIndicator` mark (shape + colour). */
export const HEALTH_STATUS: Record<K8sHealth, Status> = {
  ok: 'ok',
  pending: 'connecting',
  warning: 'warning',
  failed: 'error',
  done: 'stopped',
};

export const HEALTH_LABEL: Record<K8sHealth, MessageKey> = {
  ok: 'k8s.health.ok',
  pending: 'k8s.health.pending',
  warning: 'k8s.health.warning',
  failed: 'k8s.health.failed',
  done: 'k8s.health.done',
};
