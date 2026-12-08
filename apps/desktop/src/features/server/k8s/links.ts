import type { K8sKind } from '@jafari-terminal/shared-types';

import type { CtxCommand, CtxItem } from '../../../app/contextMenu';
import { t } from '../../../shared/i18n';
import { linkItem } from '../links/links';
import { useSudoStore } from '../sudo';
import type { Row } from './ResourcePane';
import type { K8sView } from './store';

/**
 * Where a Kubernetes object leads (ТЗ §32, ADR-0028 «Связи»): a pod's live
 * log in the Log Viewer and its node, a node's container (kind, k3d), a
 * claim's volume, a CronJob's Jobs, a Service or an Ingress to the network
 * check. Only navigation: every action stays behind its own confirmation.
 */
export function k8sLinks(
  tabId: string,
  sessionId: string,
  kind: K8sKind,
  r: Row,
  view: Pick<K8sView, 'context' | 'sudo'>,
): CtxItem[] {
  const out: CtxItem[] = [];
  const context = view.context ?? undefined;
  if (kind === 'pods' && 'containers' in r) {
    const log = (container: string | null, label: string): CtxCommand => {
      const item = linkItem(
        tabId,
        sessionId,
        {
          section: 'logs',
          source: {
            type: 'pod',
            namespace: r.namespace,
            pod: r.name,
            ...(context ? { context } : {}),
            ...(container ? { container } : {}),
          },
          title: container ? `${r.name}/${container}` : r.name,
        },
        label,
      );
      return { ...item, action: () => (withKubeSudo(sessionId, view.sudo), item.action()) };
    };
    out.push(
      r.containers.length > 1
        ? { label: t('links.podLogs'), items: r.containers.map((c) => log(c, c)) }
        : log(r.containers[0] ?? null, t('links.podLogs')),
    );
    if (r.node) {
      out.push(
        linkItem(
          tabId,
          sessionId,
          { section: 'k8s', kind: 'nodes', name: r.node, ...(context ? { context } : {}) },
          t('links.podNode', { node: r.node }),
        ),
      );
    }
  }
  if (kind === 'nodes' && 'name' in r) {
    // kind and k3d run every node as a Docker container named after it.
    out.push(
      linkItem(
        tabId,
        sessionId,
        { section: 'docker', tab: 'containers', container: r.name },
        t('links.nodeContainer'),
      ),
    );
  }
  if (kind === 'persistentVolumeClaims' && 'volume' in r && r.volume) {
    out.push(
      linkItem(
        tabId,
        sessionId,
        {
          section: 'k8s',
          kind: 'persistentVolumes',
          name: r.volume,
          ...(context ? { context } : {}),
        },
        t('links.pvcVolume', { pv: r.volume }),
      ),
    );
  }
  if (kind === 'cronJobs' && 'schedule' in r) {
    out.push(
      linkItem(
        tabId,
        sessionId,
        { section: 'k8s', kind: 'jobs', namespace: r.namespace, filter: r.name },
        t('links.cronJobJobs'),
      ),
    );
  }
  if (kind === 'jobs' && 'succeeded' in r && r.owner) {
    out.push(
      linkItem(
        tabId,
        sessionId,
        { section: 'k8s', kind: 'cronJobs', namespace: r.namespace, name: r.owner },
        t('links.jobCronJob', { name: r.owner }),
      ),
    );
  }
  if (kind === 'services' && 'clusterIp' in r && r.clusterIp && r.clusterIp !== 'None') {
    const port = Number(r.ports[0]?.split(/[:/]/)[0]);
    if (Number.isInteger(port) && port > 0) {
      out.push(
        linkItem(
          tabId,
          sessionId,
          { section: 'network', diag: { tool: 'ports', host: r.clusterIp, port } },
          t('links.checkReach', { target: `${r.clusterIp}:${port}` }),
        ),
      );
    }
  }
  if (kind === 'ingresses' && 'hosts' in r) {
    for (const host of r.hosts.filter((h) => h && h !== '*').slice(0, 5)) {
      out.push(
        linkItem(
          tabId,
          sessionId,
          r.tls
            ? { section: 'network', diag: { tool: 'tls', host, port: 443 } }
            : { section: 'network', diag: { tool: 'ports', host, port: 80 } },
          t('links.checkReach', { target: host }),
        ),
      );
    }
  }
  return out;
}

/**
 * The section reads through `sudo -n kubectl` (a root-only kubeconfig such
 * as k3s's): the pod's log stream needs the same, so the server's shared
 * choice becomes passwordless sudo if it was «none». A password choice is
 * left as the user set it.
 */
function withKubeSudo(sessionId: string, sudo: boolean) {
  if (!sudo) return;
  const cur = useSudoStore.getState().bySession[sessionId];
  if (!cur || cur.mode === 'none')
    useSudoStore.getState().set(sessionId, { mode: 'nonInteractive' });
}
