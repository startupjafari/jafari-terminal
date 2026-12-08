import type {
  K8sExecRequest,
  K8sItems,
  K8sKind,
  K8sLogsRequest,
  K8sManifest,
  K8sObjectRef,
  K8sOverview,
  K8sPortForwardRequest,
  K8sRolloutRevision,
  K8sSecretValue,
  K8sTarget,
  K8sText,
  K8sUsageRow,
} from '@jafari-terminal/shared-types';

import { call } from '../../../ipc/api';

/**
 * Kubernetes Manager IPC (ТЗ §19, ADR-0028): typed parameters only — the
 * core builds every kubectl line from them (crates/jafari-core/src/remote/k8s).
 * Actions take `confirmed`: use them through `runConfirmed`.
 */
export const k8sApi = {
  overview: (sessionId: string, target: K8sTarget) =>
    call<K8sOverview>('k8s_overview', { sessionId, target }),
  /** `namespace` null — every namespace the user may list. */
  list: (sessionId: string, target: K8sTarget, kind: K8sKind, namespace: string | null) =>
    call<K8sItems>('k8s_list', { sessionId, target, kind, namespace }),
  top: (sessionId: string, target: K8sTarget, nodes: boolean, namespace: string | null) =>
    call<K8sUsageRow[]>('k8s_top', { sessionId, target, nodes, namespace }),
  describe: (sessionId: string, target: K8sTarget, object: K8sObjectRef) =>
    call<K8sText>('k8s_describe', { sessionId, target, object }),
  manifest: (sessionId: string, target: K8sTarget, object: K8sObjectRef) =>
    call<K8sManifest>('k8s_manifest', { sessionId, target, object }),
  logs: (sessionId: string, target: K8sTarget, request: K8sLogsRequest) =>
    call<K8sText>('k8s_logs', { sessionId, target, request }),
  history: (sessionId: string, target: K8sTarget, object: K8sObjectRef) =>
    call<K8sRolloutRevision[]>('k8s_rollout_history', { sessionId, target, object }),
  scale: (
    sessionId: string,
    target: K8sTarget,
    object: K8sObjectRef,
    replicas: number,
    confirmed: boolean,
  ) => call<void>('k8s_scale', { sessionId, target, object, replicas, confirmed }),
  restart: (sessionId: string, target: K8sTarget, object: K8sObjectRef, confirmed: boolean) =>
    call<void>('k8s_rollout_restart', { sessionId, target, object, confirmed }),
  /** `revision` null — the previous one. */
  undo: (
    sessionId: string,
    target: K8sTarget,
    object: K8sObjectRef,
    revision: number | null,
    confirmed: boolean,
  ) => call<void>('k8s_rollout_undo', { sessionId, target, object, revision, confirmed }),
  remove: (sessionId: string, target: K8sTarget, object: K8sObjectRef, confirmed: boolean) =>
    call<void>('k8s_delete', { sessionId, target, object, confirmed }),
  revealSecret: (
    sessionId: string,
    target: K8sTarget,
    namespace: string,
    name: string,
    key: string,
    confirmed: boolean,
  ) =>
    call<K8sSecretValue>('k8s_secret_reveal', {
      sessionId,
      target,
      namespace,
      name,
      key,
      confirmed,
    }),
  /** Typed into `terminalId` (same server); null — only checks, returns the line. */
  exec: (
    sessionId: string,
    terminalId: string | null,
    target: K8sTarget,
    request: K8sExecRequest,
    confirmed: boolean,
  ) => call<string>('k8s_exec', { sessionId, terminalId, target, request, confirmed }),
  /** `kubectl port-forward` typed into `terminalId`, like `exec`. */
  portForward: (
    sessionId: string,
    terminalId: string | null,
    target: K8sTarget,
    request: K8sPortForwardRequest,
    confirmed: boolean,
  ) => call<string>('k8s_port_forward', { sessionId, terminalId, target, request, confirmed }),
  /** What the edited manifest would change (unified diff; empty — nothing). */
  diff: (sessionId: string, target: K8sTarget, object: K8sObjectRef, yaml: string) =>
    call<K8sText>('k8s_diff', { sessionId, target, object, yaml }),
  /** The edited manifest replaces the object (refused when it changed meanwhile). */
  replace: (
    sessionId: string,
    target: K8sTarget,
    object: K8sObjectRef,
    yaml: string,
    confirmed: boolean,
  ) => call<void>('k8s_replace', { sessionId, target, object, yaml, confirmed }),
};
