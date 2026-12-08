import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DockerContainer, K8sOverview, SessionInfo } from '@jafari-terminal/shared-types';

import { TooltipProvider } from '../../../shared/ui/tooltip';
import { useFiles } from '../../../stores/files';
import { useLayout } from '../../../stores/layout';
import { useSessions } from '../../../stores/sessions';
import { fakeCapabilities } from '../../../test/fakeCore';
import { docsOf, useServerEditor } from '../../files/editor/store';
import { useProfiles } from '../../../stores/profiles';
import { installFakeCore } from '../../../test/fakeCore';
import { profile } from '../../sidebar/fixtures';
import type { TerminalTab } from '../../workspace/layout';
import { serverFilesView } from '../files';
import { ServerWorkspace } from '../ServerWorkspace';
import { useEditorJump } from '../../files/editor/jump';
import { useCapabilities } from '../capabilities';
import { ConfirmOperationHost } from '../ConfirmOperation';
import { forgetTabIntents, openServerSection, pendingIntent } from '../navigate';
import type { SectionViewProps } from '../sections';
import { useK8sView } from '../k8s/store';
import { useNetUi } from '../net/store';
import { useSudoStore } from '../sudo';

// Intent consumption of every other section (ТЗ §32, ADR-0030): what a link
// (or Smart Command Visualization, §23) asks for is applied once, then gone.

vi.mock('@tauri-apps/api/menu', () => import('../../../test/nativeMenu'));

const SSH: SessionInfo = {
  id: 's1',
  kind: {
    type: 'ssh',
    profileId: 'p1',
    profileName: 'web',
    host: 'web1',
    port: 22,
    username: 'deploy',
    viaJump: false,
  },
  title: 'web',
  state: 'connected',
  exit: null,
  error: null,
  createdAt: 1,
  revision: 1,
  logging: null,
};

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

function show(View: React.ComponentType<SectionViewProps>) {
  return render(
    <TooltipProvider>
      <div style={{ height: 600 }}>
        <View sessionId="s1" tabId="t1" />
      </div>
      <ConfirmOperationHost />
    </TooltipProvider>,
  );
}

/** The whole server tab (Files and Editor live on its SFTP browser). */
function workspace(section: string) {
  const tab: TerminalTab = {
    id: 't1',
    kind: 'terminal',
    title: null,
    color: null,
    pinned: false,
    root: { type: 'leaf', paneId: 'p' },
    activePane: 'p',
    server: { section, mode: 'visual' },
  };
  useLayout.setState({
    layout: {
      tabs: [tab],
      activeTab: 't1',
      panes: { p: { id: 'p', spec: { type: 'ssh', profileId: 'p1' }, sessionId: 's1' } },
    },
  });
  useProfiles.setState({ profiles: [profile({ id: 'p1', name: 'web' })] });
  const Host = () => {
    const tab = useLayout((s) => s.layout.tabs[0] as TerminalTab);
    return (
      <TooltipProvider>
        <ServerWorkspace tab={tab}>
          <div data-testid="terminal" />
        </ServerWorkspace>
      </TooltipProvider>
    );
  };
  return render(<Host />);
}

const tabSection = () => (useLayout.getState().layout.tabs[0] as TerminalTab).server?.section;

const rowOf = (text: string) =>
  screen
    .getAllByText(text)
    .map((e) => e.closest('[role="row"]'))
    .find(Boolean) ?? null;

beforeEach(() => {
  useSessions.setState({ sessions: { s1: SSH } });
  useCapabilities.setState({
    bySession: {
      s1: {
        status: 'ready',
        caps: fakeCapabilities({ tools: ['kubectl', 'git', 'psql', 'crontab'] }),
      },
    },
  });
  useSudoStore.setState({ bySession: {} });
  useFiles.setState({ views: {}, transfers: {}, transfersOpen: false, policy: 'ask' });
  useServerEditor.setState({ bySession: {} });
  useEditorJump.setState({ byKey: {} });
  localStorage.clear();
});
afterEach(() => {
  clearMocks();
  forgetTabIntents('t1');
});

describe('section intents', () => {
  it('overview: consumed (nothing to select)', async () => {
    core({ operations_list: () => [] });
    const { default: OverviewSection } = await import('../OverviewSection');
    openServerSection('t1', { section: 'overview' });
    show(OverviewSection);
    await waitFor(() => expect(pendingIntent('t1')).toBeNull());
  });

  it('docker: selects the container and its live load; a DB container prefills a connection', async () => {
    const c = (over: Partial<DockerContainer>): DockerContainer => ({
      id: 'a'.repeat(64),
      name: 'web',
      image: 'nginx:1.27',
      imageId: 'sha256:1',
      command: 'nginx',
      createdAt: '',
      state: 'running',
      status: 'Up',
      health: null,
      startedAt: null,
      restartPolicy: 'no',
      ports: '',
      networks: [],
      mounts: [],
      composeProject: null,
      composeService: null,
      ...over,
    });
    core({
      docker_info: () => {
        throw { code: 'test.unexpected', message: 'info' };
      },
      docker_containers: () => [
        c({}),
        c({
          id: 'b'.repeat(64),
          name: 'db',
          image: 'postgres:16',
          ports: '0.0.0.0:15432->5432/tcp',
        }),
      ],
      docker_stats: () => [],
    });
    const { default: DockerSection } = await import('../docker/DockerSection');
    openServerSection('t1', { section: 'docker', container: 'db', stats: true });
    show(DockerSection);
    await waitFor(() => expect(rowOf('db')).toHaveAttribute('aria-selected', 'true'));
    expect(rowOf('web')).toHaveAttribute('aria-selected', 'false');
    expect(pendingIntent('t1')).toBeNull();
    expect(screen.getByRole('button', { name: /нагрузк|load/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('docker: a tab', async () => {
    core({ docker_containers: () => [], docker_stats: () => [], docker_cleanup_plan: () => null });
    const { default: DockerSection } = await import('../docker/DockerSection');
    openServerSection('t1', { section: 'docker', tab: 'cleanup' });
    show(DockerSection);
    expect(await screen.findByRole('tabpanel', { name: 'Очистка' })).toBeInTheDocument();
    expect(pendingIntent('t1')).toBeNull();
  });

  it('network: a port opens the ports tab filtered; a diag intent prefills the form', async () => {
    const calls = core({
      net_ports: () => ({
        at: 1,
        tool: 'ss',
        sockets: [
          {
            protocol: 'tcp',
            ipv6: false,
            state: 'LISTEN',
            localAddress: '0.0.0.0',
            localPort: 5432,
            remoteAddress: '0.0.0.0',
            remotePort: null,
            recvQ: 0,
            sendQ: 0,
            processes: [{ pid: 900, name: 'postgres' }],
          },
        ],
        truncated: false,
        processesHidden: false,
        sudo: false,
      }),
      net_diag_history: () => [],
    });
    const { default: NetworkSection } = await import('../net/NetworkSection');
    openServerSection('t1', { section: 'network', port: 5432 });
    const view = show(NetworkSection);
    expect(await screen.findByDisplayValue('5432')).toBeInTheDocument();
    expect(useNetUi.getState().tab.t1).toBe('ports');
    expect(calls.some((c) => c.cmd === 'net_ports')).toBe(true);
    expect(pendingIntent('t1')).toBeNull();
    view.unmount();

    openServerSection('t1', {
      section: 'network',
      diag: { tool: 'tls', host: 'example.com', port: 8443 },
    });
    show(NetworkSection);
    await waitFor(() => expect(useNetUi.getState().tab.t1).toBe('diag'));
    expect(useNetUi.getState().diag.t1).toMatchObject({
      tool: 'tls',
      host: 'example.com',
      tlsPort: 8443,
    });
  });

  it('http: a URL is put in the request (not sent)', async () => {
    const calls = core({ http_history: () => [], http_saved: () => [] });
    const { default: HttpSection } = await import('../net/HttpSection');
    openServerSection('t1', { section: 'http', url: 'https://example.com/health' });
    show(HttpSection);
    await waitFor(() =>
      expect(useNetUi.getState().http.t1?.spec.url).toBe('https://example.com/health'),
    );
    expect(calls.some((c) => c.cmd === 'http_send')).toBe(false);
  });

  it('certs: a host is checked over TLS; a path opens the file', async () => {
    const calls = core({
      cert_env: () => ({ openssl: null, keytool: null, trustBundles: [] }),
      cert_tls: () => {
        throw { code: 'test.unexpected', message: 'no server' };
      },
      cert_scan: () => ({ files: [], bundles: [], truncated: false }),
      cert_inspect: () => {
        throw { code: 'test.unexpected', message: 'no file' };
      },
    });
    const { default: CertsSection } = await import('../certs/CertsSection');
    openServerSection('t1', { section: 'certs', host: 'example.com', port: 8443 });
    const view = show(CertsSection);
    await waitFor(() => expect(calls.find((c) => c.cmd === 'cert_tls')).toBeTruthy());
    expect(calls.find((c) => c.cmd === 'cert_tls')!.args).toMatchObject({
      host: 'example.com',
      port: 8443,
    });
    expect(screen.getByDisplayValue('example.com')).toBeInTheDocument();
    view.unmount();

    openServerSection('t1', { section: 'certs', path: '/etc/ssl/certs/site.pem' });
    show(CertsSection);
    expect(await screen.findByDisplayValue('/etc/ssl/certs/site.pem')).toBeInTheDocument();
    expect(pendingIntent('t1')).toBeNull();
  });

  it('firewall: the rules covering a port are selected', async () => {
    const rule = (id: string, ports: string | null) => ({
      id,
      position: Number(id),
      direction: 'in',
      action: 'allow',
      actionDetail: null,
      protocol: 'tcp',
      ports,
      source: null,
      destination: null,
      interface: null,
      family: 'ipv4',
      table: null,
      chain: null,
      zone: null,
      comment: `rule ${id}`,
      raw: `[ ${id}] ${ports} ALLOW IN`,
      editable: true,
      establishedOnly: false,
    });
    core({
      firewall_overview: () => ({
        backends: [{ backend: 'ufw', version: '0.36.2', active: true }],
        managing: 'ufw',
        ssh: { clientIp: '192.0.2.7', serverIp: '192.0.2.1', serverPort: 22 },
        root: true,
        systemdWatchdog: true,
        pending: null,
      }),
      firewall_rules: () => ({
        backend: 'ufw',
        enabled: true,
        policies: [],
        rules: [rule('1', '22'), rule('2', '80,443'), rule('3', '6000:6007')],
        targets: [],
        defaultZone: null,
        logging: 'low',
        raw: 'Status: active',
        truncated: false,
        readAt: 0,
      }),
      firewall_probe_ssh: () => 'reachable',
    });
    const { default: FirewallSection } = await import('../firewall/FirewallSection');
    openServerSection('t1', { section: 'firewall', port: 443 });
    show(FirewallSection);
    await waitFor(() => expect(rowOf('rule 2')).toHaveAttribute('aria-selected', 'true'));
    expect(rowOf('rule 1')).toHaveAttribute('aria-selected', 'false');
    expect(rowOf('rule 3')).toHaveAttribute('aria-selected', 'false');
    expect(pendingIntent('t1')).toBeNull();
  });

  it('kubernetes: an object is selected in its kind and namespace', async () => {
    const OVERVIEW: K8sOverview = {
      kubectlPath: '/usr/local/bin/kubectl',
      contexts: [
        { name: 'default', cluster: 'c', user: 'u', namespace: null, server: 'https://x:6443' },
      ],
      currentContext: 'default',
      context: 'default',
      defaultNamespace: null,
      clientVersion: 'v1.31',
      serverVersion: 'v1.31',
      problem: null,
      namespaces: ['default', 'kube-system'],
      namespacesProblem: null,
      helm: false,
      at: 1,
    };
    const calls = core({
      k8s_overview: () => OVERVIEW,
      k8s_list: () => ({
        kind: 'nodes',
        items: ['k3s-agent', 'k3s-server'].map((name) => ({
          name,
          ready: true,
          status: 'Ready',
          roles: [],
          version: 'v1.31',
          internalIp: null,
          osImage: '',
          kernel: '',
          runtime: '',
          arch: 'amd64',
          cpuMillis: null,
          memoryBytes: null,
          pods: null,
          taints: 0,
          unschedulable: false,
          created: null,
          health: 'ok',
        })),
      }),
      k8s_top: () => [],
      k8s_describe: () => ({ text: 'Name: k3s-server', truncated: false }),
    });
    useK8sView.setState({ bySession: {} });
    const { default: K8sSection } = await import('../k8s/K8sSection');
    openServerSection('t1', { section: 'k8s', kind: 'nodes', name: 'k3s-server' });
    show(K8sSection);
    await waitFor(() => expect(rowOf('k3s-server')).toHaveAttribute('aria-selected', 'true'));
    expect(calls.find((c) => c.cmd === 'k8s_list')!.args).toMatchObject({ kind: 'nodes' });
    expect(useK8sView.getState().bySession.s1?.kind).toBe('nodes');
    expect(pendingIntent('t1')).toBeNull();
  });

  it('users: a path opens the permissions of it', async () => {
    const calls = core({
      users_overview: () => ({
        users: [],
        groups: [],
        shells: [],
        sessions: [],
        lastLogins: [],
        lastAvailable: false,
        uidMin: 1000,
        passwordKnown: false,
        truncated: false,
      }),
      users_perms: () => {
        throw { code: 'test.unexpected', message: 'perms' };
      },
    });
    const { default: UsersSection } = await import('../sysadmin/UsersSection');
    openServerSection('t1', { section: 'users', path: '/srv/www' });
    show(UsersSection);
    await waitFor(() => expect(calls.find((c) => c.cmd === 'users_perms')).toBeTruthy());
    expect(calls.find((c) => c.cmd === 'users_perms')!.args).toMatchObject({ path: '/srv/www' });
    expect(pendingIntent('t1')).toBeNull();
  });

  it('scheduler: a timer is selected (from its service)', async () => {
    const timer = (name: string) => ({
      name,
      description: name,
      service: name.replace('.timer', '.service'),
      command: '/usr/bin/true',
      user: '',
      schedule: ['daily'],
      activeState: 'active',
      unitFileState: 'enabled',
      nextRun: null,
      lastRun: null,
      lastResult: 'success',
    });
    core({
      sched_overview: () => ({
        serverNow: Date.now(),
        utcOffsetMinutes: 0,
        user: 'deploy',
        cronAvailable: true,
        tables: [],
        timersAvailable: true,
        timers: [timer('apt-daily.timer'), timer('certbot.timer')],
        truncated: false,
      }),
      sched_calendar: () => [],
    });
    const { default: SchedulerSection } = await import('../sysadmin/SchedulerSection');
    openServerSection('t1', { section: 'scheduler', timer: 'certbot' });
    show(SchedulerSection);
    await waitFor(() => expect(rowOf('certbot.timer')).toHaveAttribute('aria-selected', 'true'));
    expect(rowOf('apt-daily.timer')).toHaveAttribute('aria-selected', 'false');
  });

  it('packages: a package opens its details', async () => {
    const calls = core({
      pkg_overview: () => ({
        manager: 'apt',
        installed: [{ name: 'nginx', version: '1.24', arch: 'amd64', summary: '', sizeKib: 1 }],
        updates: [],
        updatesError: null,
        canRefresh: true,
        canUpgradeSelected: true,
        truncated: false,
      }),
      pkg_details: () => {
        throw { code: 'test.unexpected', message: 'details' };
      },
    });
    const { default: PackagesSection } = await import('../sysadmin/PackagesSection');
    openServerSection('t1', { section: 'packages', name: 'nginx' });
    show(PackagesSection);
    await waitFor(() => expect(calls.find((c) => c.cmd === 'pkg_details')).toBeTruthy());
    expect(calls.find((c) => c.cmd === 'pkg_details')!.args).toMatchObject({ name: 'nginx' });
  });

  it('git: a file finds its repository; a path outside any is offered to add', async () => {
    const calls = core({
      git_discover: () => ({
        repos: [
          { path: '/srv/app', head: 'main', added: false, exists: true },
          { path: '/opt/site', head: 'main', added: false, exists: true },
        ],
        roots: ['/srv', '/opt'],
        truncated: false,
        gitVersion: '2.43.0',
      }),
      git_overview: () => {
        throw { code: 'test.unexpected', message: 'overview' };
      },
    });
    const { default: GitSection } = await import('../git/GitSection');
    openServerSection('t1', { section: 'git', path: '/opt/site/src/index.ts' });
    const view = show(GitSection);
    await waitFor(() =>
      expect(calls.filter((c) => c.cmd === 'git_overview').at(-1)?.args).toMatchObject({
        repo: '/opt/site',
      }),
    );
    expect(pendingIntent('t1')).toBeNull();
    view.unmount();

    // `repo` may be a folder inside the work tree: its root is chosen.
    openServerSection('t1', { section: 'git', repo: '/srv/app/src/lib' });
    const again = show(GitSection);
    await waitFor(() =>
      expect(calls.filter((c) => c.cmd === 'git_overview').at(-1)?.args).toMatchObject({
        repo: '/srv/app',
      }),
    );
    again.unmount();

    openServerSection('t1', { section: 'git', path: '/home/deploy/notes' });
    show(GitSection);
    expect(await screen.findByDisplayValue('/home/deploy/notes')).toBeInTheDocument();
  });

  it('db: a draft opens the form prefilled (nothing saved)', async () => {
    const calls = core({
      db_connections: () => ({ connections: [], environment: 'staging', readOnlyDefault: false }),
    });
    const { default: DbSection } = await import('../db/DbSection');
    openServerSection('t1', {
      section: 'db',
      draft: {
        engine: 'postgres',
        name: 'shop-db',
        host: '127.0.0.1',
        port: 15432,
        user: 'postgres',
      },
    });
    show(DbSection);
    expect(await screen.findByDisplayValue('shop-db')).toBeInTheDocument();
    expect(screen.getByDisplayValue('15432')).toBeInTheDocument();
    expect(calls.some((c) => c.cmd === 'db_connection_save')).toBe(false);
  });

  it('files: goes to the folder and puts the cursor on the file', async () => {
    const core = installFakeCore();
    workspace('overview');
    act(() => openServerSection('t1', { section: 'files', select: '/srv/nginx.conf' }));
    await waitFor(() => {
      const v = useFiles.getState().views[serverFilesView('s1')];
      expect(v?.remote.path).toBe('/srv');
      expect(v?.remote.cursor).toBe('/srv/nginx.conf');
    });
    expect(tabSection()).toBe('files');
    expect(core.calls.some((c) => c.cmd === 'sftp_open')).toBe(true);
    expect(pendingIntent('t1')).toBeNull();
  });

  it('files: a file given as the path (`ls -l FILE`) opens its folder with it selected', async () => {
    installFakeCore();
    workspace('overview');
    act(() => openServerSection('t1', { section: 'files', path: '/srv/nginx.conf' }));
    await waitFor(() =>
      expect(useFiles.getState().views[serverFilesView('s1')]?.remote).toMatchObject({
        path: '/srv',
        cursor: '/srv/nginx.conf',
      }),
    );
    expect(pendingIntent('t1')).toBeNull();
  });

  it('editor: opens the file at a line (SFTP opened on demand)', async () => {
    installFakeCore();
    workspace('overview');
    act(() => openServerSection('t1', { section: 'editor', path: '/etc/hosts', line: 2 }));
    expect(await screen.findByRole('tab', { name: 'hosts' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(docsOf(useServerEditor.getState(), 's1').docs[0]?.path).toBe('/etc/hosts');
    expect(Object.values(useEditorJump.getState().byKey)).toContainEqual({ line: 2, n: 1 });
    expect(tabSection()).toBe('editor');
  });
});

describe('link chains', () => {
  it('editor → files: the open file is shown in its folder', async () => {
    installFakeCore();
    workspace('overview');
    act(() => openServerSection('t1', { section: 'editor', path: '/srv/nginx.conf' }));
    expect(await screen.findByRole('tab', { name: 'nginx.conf' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Открыть в «Файлах»' }));
    expect(tabSection()).toBe('files');
    // Files consumes it once its panel is up.
    await waitFor(() => expect(pendingIntent('t1')).toBeNull());
    await waitFor(() =>
      expect(useFiles.getState().views[serverFilesView('s1')]?.remote).toMatchObject({
        path: '/srv',
        cursor: '/srv/nginx.conf',
      }),
    );
  });

  it('a link to a section the server cannot open stays visible, greyed, with the reason', async () => {
    installFakeCore();
    useCapabilities.setState({
      bySession: {
        s1: { status: 'ready', caps: fakeCapabilities({ tools: [], gitVersion: null }) },
      },
    });
    workspace('overview');
    act(() => openServerSection('t1', { section: 'editor', path: '/srv/nginx.conf' }));
    const git = await screen.findByRole('button', { name: /Изменения в Git — недоступно/ });
    expect(git).toBeDisabled();
    fireEvent.click(git);
    expect(tabSection()).toBe('editor');
    expect(pendingIntent('t1')).toBeNull();
  });
});
