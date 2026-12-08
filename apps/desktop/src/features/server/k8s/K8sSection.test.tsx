import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type {
  K8sItems,
  K8sOverview,
  K8sPodRow,
  K8sSecretRow,
  SessionInfo,
} from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../../shared/ui/tooltip';
import { useSessions } from '../../../stores/sessions';
import { Details } from './Details';
import K8sSection from './K8sSection';
import { k8sActions } from './actions';
import { useK8sView } from './store';
// ── s7d: the cluster overview is cached per connection ──
import { clearCache } from '../perf/cache';
// ── end s7d ──

const SSH: SessionInfo = {
  id: 's1',
  kind: {
    type: 'ssh',
    profileId: 'p1',
    profileName: 'k3s',
    host: 'k3s',
    port: 22,
    username: 'deploy',
    viaJump: false,
  },
  title: 'k3s',
  state: 'connected',
  exit: null,
  error: null,
  createdAt: 1,
  revision: 1,
  logging: null,
};

const OVERVIEW: K8sOverview = {
  kubectlPath: '/usr/local/bin/kubectl',
  contexts: [
    {
      name: 'default',
      cluster: 'default',
      user: 'default',
      namespace: null,
      server: 'https://127.0.0.1:6443',
    },
  ],
  currentContext: 'default',
  context: 'default',
  defaultNamespace: null,
  clientVersion: 'v1.31.4+k3s1',
  serverVersion: 'v1.31.4+k3s1',
  problem: null,
  namespaces: ['default', 'demo', 'kube-system'],
  namespacesProblem: null,
  helm: false,
  at: 1,
};

const pod = (name: string, over: Partial<K8sPodRow> = {}): K8sPodRow => ({
  name,
  namespace: 'default',
  phase: 'Running',
  status: 'Running',
  ready: 1,
  total: 1,
  restarts: 0,
  node: 'k3s',
  ip: null,
  containers: ['app'],
  initContainers: [],
  owner: null,
  created: Date.now() - 60_000,
  health: 'ok',
  ...over,
});

type Handler = (args: Record<string, unknown>) => unknown;

function core(handlers: Record<string, Handler>) {
  const calls: { cmd: string; args: Record<string, unknown> }[] = [];
  mockIPC((cmd, args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    calls.push({ cmd, args: a });
    const h = handlers[cmd];
    if (!h) throw { code: 'test.unexpected', message: cmd };
    return h(a);
  });
  return calls;
}

function renderSection() {
  return render(
    <TooltipProvider>
      <div style={{ height: 600 }}>
        <K8sSection sessionId="s1" tabId="t1" />
      </div>
    </TooltipProvider>,
  );
}

describe('Kubernetes section', () => {
  beforeEach(() => {
    // ── s7d ──
    clearCache();
    // ── end s7d ──
    useSessions.setState({ sessions: { s1: SSH } });
    useK8sView.setState({ bySession: {} });
    localStorage.clear();
  });
  afterEach(() => clearMocks());

  it('lists pods of the default namespace with CPU and memory', async () => {
    const calls = core({
      k8s_overview: () => OVERVIEW,
      k8s_list: (a) => {
        expect(a.namespace).toBe('default');
        return {
          kind: 'pods',
          items: [pod('web-1'), pod('crasher', { status: 'CrashLoopBackOff', health: 'failed' })],
        } satisfies K8sItems;
      },
      k8s_top: () => [
        {
          namespace: 'default',
          name: 'web-1',
          cpuMillis: 3,
          memoryBytes: 8 * 1024 * 1024,
          cpuPercent: null,
          memoryPercent: null,
        },
      ],
    });
    renderSection();
    expect(await screen.findByText('web-1')).toBeInTheDocument();
    expect(screen.getByText('CrashLoopBackOff')).toBeInTheDocument();
    expect(await screen.findByText('3m')).toBeInTheDocument();
    expect(screen.getByText('8Mi')).toBeInTheDocument();
    expect(screen.getByText('Кластер v1.31.4+k3s1')).toBeInTheDocument();
    // The navigation has every kind but Helm (no helm on this server).
    const nav = screen.getByRole('navigation', { name: 'Ресурсы кластера' });
    expect(within(nav).getByRole('button', { name: 'Deployments' })).toBeInTheDocument();
    expect(within(nav).queryByRole('button', { name: 'Helm Releases' })).toBeNull();
    // Only typed parameters cross the IPC: no command line anywhere.
    const list = calls.find((c) => c.cmd === 'k8s_list')!;
    expect(list.args).toEqual({
      sessionId: 's1',
      target: { context: null, sudo: false },
      kind: 'pods',
      namespace: 'default',
    });
  });

  it('switches kinds and reports RBAC refusals as such', async () => {
    core({
      k8s_overview: () => OVERVIEW,
      k8s_list: (a) => {
        if (a.kind === 'secrets') {
          throw {
            code: 'k8s.forbidden',
            message: 'secrets is forbidden: User "viewer" cannot list resource "secrets"',
          };
        }
        return { kind: 'pods', items: [] };
      },
      k8s_top: () => [],
    });
    renderSection();
    expect(await screen.findByText('В пространстве «default» объектов нет')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Secrets' }));
    expect(await screen.findByText('Нет прав (RBAC)')).toBeInTheDocument();
    expect(screen.getByText(/cannot list resource "secrets"/)).toBeInTheDocument();
  });

  it('explains a cluster it cannot use and offers sudo for a root-only kubeconfig', async () => {
    const calls = core({
      k8s_overview: (a) =>
        (a.target as { sudo: boolean }).sudo
          ? OVERVIEW
          : {
              ...OVERVIEW,
              contexts: [],
              serverVersion: null,
              namespaces: [],
              problem: {
                kind: 'kubeconfigDenied',
                message: 'error loading config file "/etc/rancher/k3s/k3s.yaml": permission denied',
              },
            },
      k8s_list: () => ({ kind: 'pods', items: [pod('db-0')] }),
      k8s_top: () => [],
    });
    renderSection();
    expect(
      await screen.findByText('kubeconfig есть, но пользователю его не прочитать'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Попробовать через sudo' }));
    expect(await screen.findByText('db-0')).toBeInTheDocument();
    expect(calls.filter((c) => c.cmd === 'k8s_overview').at(-1)!.args.target).toEqual({
      context: null,
      sudo: true,
    });
  });
});

describe('Kubernetes object details', () => {
  const secret: K8sSecretRow = {
    name: 'db-credentials',
    namespace: 'demo',
    secretType: 'Opaque',
    keys: [
      { name: 'password', size: 11 },
      { name: 'username', size: 5 },
    ],
    created: 0,
  };
  const target = { context: null, sudo: false };

  beforeEach(() => useSessions.setState({ sessions: { s1: SSH } }));
  afterEach(() => clearMocks());

  function details(tab: 'keys' | 'yaml' | 'logs', row: K8sSecretRow | K8sPodRow) {
    return render(
      <TooltipProvider>
        <Details
          sessionId="s1"
          target={target}
          kind={'secretType' in row ? 'secrets' : 'pods'}
          row={row}
          tab={tab}
          onTab={() => undefined}
          onClose={() => undefined}
          onChanged={() => undefined}
          actions={k8sActions('s1', target)}
        />
      </TooltipProvider>,
    );
  }

  it('shows a secret value only when asked, and hides it again', async () => {
    const calls = core({
      k8s_secret_reveal: (a) => {
        expect(a.key).toBe('password');
        return { text: 's3cr3t-P@ss', size: 11 };
      },
    });
    details('keys', secret);
    expect(screen.queryByText('s3cr3t-P@ss')).toBeNull();
    const row = screen.getByText('password').closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Показать' }));
    expect(await screen.findByText('s3cr3t-P@ss')).toBeInTheDocument();
    expect(calls.map((c) => c.cmd)).toEqual(['k8s_secret_reveal']);
    fireEvent.click(within(row).getByRole('button', { name: 'Скрыть' }));
    expect(screen.queryByText('s3cr3t-P@ss')).toBeNull();
  });

  it('shows a secret manifest masked and read-only', async () => {
    core({
      k8s_manifest: () => ({ format: 'json', text: '{"data":{"password":"***"}}', masked: true }),
    });
    details('yaml', secret);
    expect(await screen.findByText(/Значения секрета скрыты/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Применить' })).toBeNull();
  });

  it('reads bounded logs of the chosen container', async () => {
    const calls = core({
      k8s_logs: () => ({ text: 'tick 1\ntick 2\n', truncated: false }),
    });
    details('logs', pod('web-1', { containers: ['nginx', 'sidecar'], namespace: 'demo' }));
    await waitFor(() => expect(calls.some((c) => c.cmd === 'k8s_logs')).toBe(true));
    expect(calls[0]!.args.request).toEqual({
      namespace: 'demo',
      pod: 'web-1',
      container: 'nginx',
      tail: 500,
      previous: false,
      timestamps: false,
    });
  });
});
