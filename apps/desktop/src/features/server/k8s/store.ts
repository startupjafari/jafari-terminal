import { create } from 'zustand';
import type { K8sKind, K8sTarget } from '@jafari-terminal/shared-types';

/** What the section shows for one connection. */
export interface K8sView {
  /** A kubeconfig context; null — the current one. */
  context: string | null;
  /** kubectl through `sudo -n` (a root-only kubeconfig such as k3s's). */
  sudo: boolean;
  /**
   * The namespace filter: a name, `null` for all namespaces, `undefined`
   * until the cluster answered (then the context's default namespace).
   */
  namespace?: string | null;
  kind: K8sKind;
}

export const DEFAULT_VIEW: K8sView = { context: null, sudo: false, kind: 'pods' };

interface K8sViewState {
  bySession: Record<string, K8sView>;
  patch: (sessionId: string, patch: Partial<K8sView>) => void;
}

/**
 * The section's choices per connection: they survive switching sections and
 * modes (the view unmounts), and go with the session.
 */
export const useK8sView = create<K8sViewState>((set) => ({
  bySession: {},
  patch: (sessionId, patch) =>
    set((s) => ({
      bySession: {
        ...s.bySession,
        [sessionId]: { ...(s.bySession[sessionId] ?? DEFAULT_VIEW), ...patch },
      },
    })),
}));

export function targetOf(view: K8sView): K8sTarget {
  return { context: view.context, sudo: view.sudo };
}
