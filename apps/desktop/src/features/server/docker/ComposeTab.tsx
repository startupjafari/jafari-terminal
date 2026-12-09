import { useMemo, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  Boxes,
  CheckCircle2,
  Download,
  GitFork,
  Hammer,
  Pencil,
  Play,
  RefreshCw,
  RotateCw,
  ScrollText,
  Square,
  SquareX,
  XCircle,
} from 'lucide-react';
import type {
  DockerComposeCommand,
  DockerComposeConfig,
  DockerComposeNode,
  DockerComposeProject,
  DockerComposeService,
  DockerComposeTarget,
  SudoChoice,
} from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { DataTable, type DataTableColumn } from '../../../components/DataTable';
import { describeError } from '../../../ipc/errors';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { ControlSizeProvider } from '../../../shared/ui/control-size-context';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ListRow } from '../../../shared/ui/list-row';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import { SearchInput } from '../../../shared/ui/search-input';
import { Skeleton } from '../../../shared/ui/skeleton';
import { TableSkeleton } from '../../../shared/ui/skeletons';
import { SplitPane } from '../../../shared/ui/split-pane';
import { StatusIndicator } from '../../../shared/ui/status-indicator';
import { Toolbar, ToolbarActions, type ToolbarAction } from '../../../shared/ui/toolbar';
import { toast } from '../../../stores/toasts';
import { DASH } from '../../metrics/format';
import { editInServer, useServerFiles } from '../files';
import { openLogs } from '../logs/store';
import { dockerApi } from './api';
import {
  composeCounts,
  composeLayers,
  composeStatus,
  containerStatus,
  healthStatus,
} from './model';
import {
  describeServerError,
  ListEmpty,
  LoadError,
  runAction,
  TabLoadError,
  TextDialog,
  useLoad,
  type Loaded,
} from './shared';
// ── s7c: «save as runbook» ──
import { offerRunbookStep } from '../../automation/offer';
// ── end s7c ──

/**
 * Docker Compose (ТЗ §19): the projects the daemon knows (`docker compose ls`)
 * on the left — search, state, service count — and the picked one on the
 * right: its compose files (opened in the server's editor, checked with
 * `docker compose config`), up/down/restart/stop/pull/build/logs/validate,
 * the services and, once the configuration is checked, the depends_on graph.
 * Both splits are resizable; no half-page void while there is no graph.
 */
export function ComposeTab({
  sessionId,
  tabId,
  sudo,
  list,
}: {
  sessionId: string;
  tabId: string;
  sudo: SudoChoice;
  list: Loaded<DockerComposeProject[]>;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const projects = useMemo(() => list.data ?? [], [list.data]);
  const project = projects.find((p) => p.name === picked) ?? projects[0] ?? null;
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? projects.filter((p) => p.name.toLowerCase().includes(q)) : projects;
  }, [projects, filter]);

  const toolbar = (
    <Toolbar label={t('docker.p.projects')} bordered={false}>
      <SearchInput
        className="min-w-0 flex-1"
        aria-label={t('ui3.docker.p.search')}
        placeholder={t('ui3.docker.p.search')}
        value={filter}
        onValueChange={setFilter}
      />
      <IconButton
        label={t('caps.refresh')}
        icon={<RefreshCw className={list.loading ? 'animate-spin' : undefined} />}
        onClick={list.reload}
      />
    </Toolbar>
  );

  if (list.error && !list.data) {
    return <TabLoadError error={list.error} onRetry={list.reload} sessionId={sessionId} />;
  }
  // First load: the same two cards, their bodies as placeholders.
  if (!list.data) return <ComposeSkeleton toolbar={toolbar} />;
  if (!projects.length) {
    return (
      <PanelLayout>
        <Panel className="flex-1">
          <EmptyState
            icon={<Boxes />}
            title={t('docker.p.none')}
            description={t('docker.p.noneHint')}
            action={
              <Button icon={<RefreshCw size={16} />} busy={list.loading} onClick={list.reload}>
                {t('caps.refresh')}
              </Button>
            }
          />
        </Panel>
      </PanelLayout>
    );
  }
  // One row in the Tab order (the open project, or the first shown); ↑/↓ move
  // between the projects, like rows of a table.
  const tabStop = shown.some((p) => p.name === project?.name) ? project?.name : shown[0]?.name;
  const step = (e: KeyboardEvent<HTMLElement>, i: number) => {
    const next = e.key === 'ArrowDown' ? i + 1 : e.key === 'ArrowUp' ? i - 1 : null;
    if (next !== null) {
      e.preventDefault();
      const p = shown[next];
      if (!p) return;
      setPicked(p.name);
      const rows = e.currentTarget
        .closest('ul')
        ?.querySelectorAll<HTMLElement>('[data-slot="list-row"]');
      rows?.[next]?.focus();
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      setPicked(shown[i]!.name);
    }
  };
  return (
    <PanelLayout>
      <SplitPane
        direction="horizontal"
        gap
        id="docker.compose.projects"
        defaultSize={240}
        minSize={180}
        maxSize={420}
        minOtherSize={420}
        label={t('docker.p.projects')}
        className="min-h-0 flex-1"
        firstClassName="flex flex-col"
        secondClassName="flex flex-col"
      >
        <Panel className="flex-1" toolbar={toolbar}>
          <nav aria-label={t('docker.p.projects')} className="flex min-h-0 flex-1 flex-col">
            {shown.length ? (
              <ul className="min-h-0 flex-1 overflow-auto">
                {shown.map((p, i) => {
                  const counts = composeCounts(p.status);
                  const current = p.name === project?.name;
                  return (
                    <li key={p.name}>
                      <ListRow
                        role="button"
                        tabIndex={p.name === tabStop ? 0 : -1}
                        aria-current={current ? 'true' : undefined}
                        selected={current}
                        title={p.status}
                        className="cursor-pointer"
                        onClick={() => setPicked(p.name)}
                        onKeyDown={(e) => step(e, i)}
                        icon={<StatusIndicator status={composeStatus(p.status)} />}
                        trailing={
                          <span className="text-caption text-muted-foreground tabular-nums">
                            {counts.total
                              ? t('ui3.docker.p.running', {
                                  running: counts.running,
                                  total: counts.total,
                                })
                              : DASH}
                          </span>
                        }
                      >
                        <span className="truncate font-medium">{p.name}</span>
                      </ListRow>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <ListEmpty
                icon={<Boxes />}
                title={t('docker.p.none')}
                filtered
                onReset={() => setFilter('')}
              />
            )}
          </nav>
        </Panel>
        {project ? (
          <ProjectView
            key={project.name}
            sessionId={sessionId}
            tabId={tabId}
            sudo={sudo}
            project={project}
            onChanged={list.reload}
          />
        ) : (
          <span />
        )}
      </SplitPane>
    </PanelLayout>
  );
}

/** The Compose tab before its first answer: the same two cards, bodies as placeholders. */
function ComposeSkeleton({ toolbar }: { toolbar: ReactNode }) {
  return (
    <PanelLayout>
      <SplitPane
        direction="horizontal"
        gap
        id="docker.compose.projects"
        defaultSize={240}
        minSize={180}
        maxSize={420}
        minOtherSize={420}
        label={t('docker.p.projects')}
        className="min-h-0 flex-1"
        firstClassName="flex flex-col"
        secondClassName="flex flex-col"
      >
        <Panel className="flex-1" toolbar={toolbar}>
          <TableSkeleton header={false} rows={8} columns={[{ grow: 1 }, { width: 56 }]} />
        </Panel>
        <Panel
          className="flex-1"
          title={<Skeleton className="h-3 w-32" />}
          toolbar={<Toolbar label={t('ui3.docker.p.actions')} bordered={false} />}
        >
          <TableSkeleton
            columns={[{ grow: 1 }, { width: 170 }, { width: 100 }, { width: 170 }, { grow: 1 }]}
          />
        </Panel>
      </SplitPane>
    </PanelLayout>
  );
}

/** What a Compose command will do to the project, for the confirmation. */
export function composeNotes(command: DockerComposeCommand, project: string): string[] {
  switch (command.type) {
    case 'up':
      return [t('ui3.docker.p.note.up', { project })];
    case 'down':
      return [
        t('ui3.docker.p.note.down', { project }),
        command.volumes
          ? t('ui3.docker.p.note.downVolumes')
          : t('ui3.docker.p.note.downKeepsVolumes'),
      ];
    case 'restart':
      return [t('ui3.docker.p.note.restart', { project })];
    case 'stop':
      return [t('ui3.docker.p.note.stop', { project })];
    case 'pull':
      return [t('ui3.docker.p.note.pull', { project })];
    case 'build':
      return [t('ui3.docker.p.note.build', { project })];
    default:
      return [];
  }
}

function ProjectView({
  sessionId,
  tabId,
  sudo,
  project,
  onChanged,
}: {
  sessionId: string;
  tabId: string;
  sudo: SudoChoice;
  project: DockerComposeProject;
  onChanged: () => void;
}) {
  const services = useLoad(sessionId, `compose:${project.name}:${sudo.mode}`, () =>
    dockerApi.composeServices(sessionId, project.name, sudo),
  );
  const target: DockerComposeTarget = { project: project.name, files: project.configFiles };
  const hasFiles = project.configFiles.length > 0;
  const [config, setConfig] = useState<DockerComposeConfig | null>(null);
  const [checking, setChecking] = useState(false);
  const [showYaml, setShowYaml] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const { view } = useServerFiles(sessionId);

  const validate = async () => {
    setChecking(true);
    try {
      const c = await dockerApi.composeConfig(sessionId, target, sudo);
      setConfig(c);
      if (c.valid) toast.success(t('docker.p.valid'));
    } catch (e) {
      toast.error(describeServerError(e));
    } finally {
      setChecking(false);
    }
  };

  const run = async (command: DockerComposeCommand, done: string) => {
    setBusy(command.type);
    try {
      const ok = await runAction(
        (confirmed) => dockerApi.composeAction(sessionId, target, command, sudo, confirmed),
        done,
        composeNotes(command, project.name),
      );
      // ── s7c: «save as runbook» ──
      if (ok) {
        offerRunbookStep({
          command: `docker.compose_${command.type}`,
          fields:
            command.type === 'down'
              ? { project: project.name, volumes: command.volumes }
              : { project: project.name },
          sudo: sudo.mode !== 'none',
        });
      }
      // ── end s7c ──
      services.reload();
      onChanged();
    } finally {
      setBusy(null);
    }
  };

  const edit = (path: string) => {
    const browserId = view.browser?.id;
    if (!browserId) {
      toast.error(view.error ? describeError(view.error) : t('docker.p.sftpNotReady'));
      return;
    }
    editInServer(tabId, sessionId, {
      side: 'remote',
      browserId,
      path,
      name: path.split('/').pop() ?? path,
      where: project.name,
    });
  };

  const columns = useMemo<DataTableColumn<DockerComposeService>[]>(
    () => [
      {
        id: 'service',
        header: t('docker.p.service'),
        width: 160,
        grow: 1,
        maxWidth: 280,
        pinned: true,
        sortValue: (s) => s.service,
        cell: (s) => <span className="truncate font-medium">{s.service}</span>,
      },
      {
        id: 'status',
        header: t('docker.c.status'),
        width: 170,
        grow: 0.3,
        maxWidth: 260,
        sortValue: (s) => s.state,
        filterValue: (s) => `${s.state} ${s.status}`,
        cellTitle: (s) => s.status,
        cell: (s) => (
          <StatusIndicator
            status={containerStatus(s.state, s.health)}
            label={<span className="truncate">{s.status || s.state}</span>}
            className="min-w-0"
          />
        ),
      },
      {
        id: 'health',
        header: t('docker.c.health'),
        width: 100,
        optional: true,
        sortValue: (s) => s.health ?? '',
        cell: (s) => {
          const h = healthStatus(s.health);
          return h ? <StatusIndicator status={h} label={s.health} tone /> : DASH;
        },
      },
      {
        id: 'container',
        header: t('docker.p.container'),
        width: 170,
        optional: true,
        sortValue: (s) => s.container,
        cell: (s) => <span className="truncate">{s.container || DASH}</span>,
      },
      {
        id: 'image',
        header: t('docker.c.image'),
        width: 180,
        grow: 0.5,
        maxWidth: 320,
        sortValue: (s) => s.image,
        cell: (s) => <span className="truncate">{s.image || DASH}</span>,
      },
      {
        id: 'ports',
        header: t('docker.c.ports'),
        width: 180,
        grow: 0.3,
        maxWidth: 320,
        optional: true,
        selectable: true,
        cell: (s) => <span className="truncate">{s.ports || DASH}</span>,
      },
    ],
    [],
  );

  // Without known files up/pull/build cannot run; the files line says why.
  const action = (
    command: DockerComposeCommand,
    label: string,
    done: string,
    icon: ReactNode,
    needsFiles = true,
  ): ToolbarAction => ({
    id: command.type,
    label,
    icon,
    busy: busy === command.type,
    disabled: !!busy || (needsFiles && !hasFiles),
    onSelect: () => void run(command, done),
  });
  // «Up» is the one main action; the destructive ones (stop, down) last, after a
  // rule, and they are the first to fold into «…» (ADR-0035 §8).
  const actions: ToolbarAction[] = [
    {
      ...action({ type: 'up' }, t('docker.p.up'), t('docker.p.upDone'), <Play />),
      variant: 'primary',
      pinned: true,
    },
    action(
      { type: 'restart' },
      t('docker.p.restart'),
      t('docker.p.restartDone'),
      <RotateCw />,
      false,
    ),
    action({ type: 'pull' }, t('docker.p.pull'), t('docker.p.pullDone'), <Download />),
    action({ type: 'build' }, t('docker.p.build'), t('docker.p.buildDone'), <Hammer />),
    {
      id: 'logs',
      label: t('docker.p.logs'),
      icon: <ScrollText />,
      separatorBefore: true,
      onSelect: () =>
        openLogs(tabId, sessionId, { type: 'compose', project: project.name }, project.name),
    },
    {
      id: 'validate',
      label: t('docker.p.validate'),
      icon: <CheckCircle2 />,
      busy: checking,
      disabled: !hasFiles,
      onSelect: () => void validate(),
    },
    {
      ...action({ type: 'stop' }, t('docker.p.stop'), t('docker.p.stopDone'), <Square />, false),
      variant: 'danger',
      separatorBefore: true,
    },
    {
      ...action(
        { type: 'down', volumes: false },
        t('docker.p.down'),
        t('docker.p.downDone'),
        <SquareX />,
        false,
      ),
      variant: 'danger',
    },
  ];

  const graphNodes = config?.valid ? config.services : null;
  const hasEdges = !!graphNodes && composeLayers(graphNodes).edges.length > 0;

  const servicesTable = (
    <section aria-label={t('docker.p.services')} className="flex min-h-0 flex-1 flex-col">
      {services.error && !services.data ? (
        <LoadError error={services.error} onRetry={services.reload} sessionId={sessionId} />
      ) : (
        <DataTable<DockerComposeService>
          className="min-h-0 flex-1"
          label={t('docker.p.services')}
          tableId="docker.compose.services"
          rows={services.data ?? []}
          columns={columns}
          getRowId={(s) => `${s.service}|${s.id}`}
          defaultSort={{ column: 'service', direction: 'asc' }}
          loading={services.loading}
          error={services.error ? describeServerError(services.error) : null}
          onRetry={services.reload}
          empty={<EmptyState icon={<Boxes />} title={t('docker.p.noServices')} />}
        />
      )}
    </section>
  );

  const projectPanel = (
    <Panel
      aria-label={project.name}
      className="flex-1"
      title={
        <span className="flex min-w-0 items-center gap-2" title={project.name}>
          <StatusIndicator status={composeStatus(project.status)} title={project.status} />
          <span className="truncate">{project.name}</span>
        </span>
      }
      description={project.status || undefined}
      toolbar={
        <Toolbar label={t('ui3.docker.p.actions')} bordered={false}>
          <ToolbarActions actions={actions} />
        </Toolbar>
      }
    >
      <ControlSizeProvider size="sm">
        <section
          aria-label={t('docker.p.files')}
          className="flex shrink-0 flex-col gap-1 border-b border-border px-(--pad-x) py-2"
        >
          {hasFiles ? (
            <ul className="flex flex-col gap-1">
              {project.configFiles.map((f) => (
                <li key={f} className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 text-caption text-muted-foreground">
                    {t('ui3.docker.p.file')}
                  </span>
                  <code
                    data-selectable=""
                    className="min-w-0 truncate font-mono text-mono"
                    title={f}
                  >
                    {f}
                  </code>
                  <IconButton
                    label={t('docker.p.edit')}
                    icon={<Pencil />}
                    onClick={() => edit(f)}
                  />
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-caption text-muted-foreground">{t('docker.p.noFiles')}</p>
          )}
          {config && (
            <div className="flex items-center gap-2">
              <span
                role="status"
                className={cn(
                  'flex items-center gap-1 text-caption',
                  config.valid ? 'text-success' : 'text-destructive',
                )}
              >
                {config.valid ? (
                  <CheckCircle2 className="size-(--icon-sm)" />
                ) : (
                  <XCircle className="size-(--icon-sm)" />
                )}
                {config.valid ? t('docker.p.valid') : t('docker.p.invalid')}
              </span>
              {config.valid && (
                <Button variant="ghost" onClick={() => setShowYaml(true)}>
                  {t('docker.p.showResolved')}
                </Button>
              )}
            </div>
          )}
          {config && !config.valid && config.error && (
            <pre
              data-selectable=""
              className="max-h-40 overflow-auto rounded-md bg-destructive/10 p-2 font-mono text-mono whitespace-pre-wrap text-destructive"
            >
              {config.error}
            </pre>
          )}
        </section>
      </ControlSizeProvider>
      {servicesTable}
    </Panel>
  );

  return (
    <>
      {graphNodes && hasEdges ? (
        <SplitPane
          direction="vertical"
          gap
          id="docker.compose.graph"
          primary="second"
          defaultSize={220}
          minSize={120}
          minOtherSize={200}
          label={t('docker.p.graph')}
          className="min-h-0 flex-1"
          firstClassName="flex flex-col"
          secondClassName="flex flex-col"
        >
          {projectPanel}
          <Panel aria-label={t('docker.p.graph')} title={t('docker.p.graph')} className="flex-1">
            <DependencyGraph nodes={graphNodes} />
          </Panel>
        </SplitPane>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col gap-(--panel-gap)">
          {projectPanel}
          {/* No graph yet: one compact card, not half a page of void (ТЗ §19). */}
          <Panel aria-label={t('docker.p.graph')} className="shrink-0">
            <p
              role="note"
              className="flex min-h-(--h-toolbar) items-center gap-2 px-(--pad-x) py-1 text-caption text-muted-foreground"
            >
              <GitFork aria-hidden className="size-(--icon) shrink-0" />
              <span className="min-w-0 flex-1">
                {graphNodes ? t('ui3.docker.p.noDeps') : t('docker.p.graphHint')}
              </span>
              {!graphNodes && (
                <Button busy={checking} disabled={!hasFiles} onClick={() => void validate()}>
                  {t('docker.p.validate')}
                </Button>
              )}
            </p>
          </Panel>
        </div>
      )}

      {showYaml && config && (
        <TextDialog
          title={`${t('docker.p.resolved')}: ${project.name}`}
          text={config.yaml}
          onClose={() => setShowYaml(false)}
        />
      )}
    </>
  );
}

const BOX_W = 168;
const BOX_H = 44;
const GAP_X = 72;
const GAP_Y = 16;

/** depends_on as layers left to right: a service starts after the ones it points to. */
export function DependencyGraph({ nodes }: { nodes: readonly DockerComposeNode[] }) {
  const g = useMemo(() => composeLayers(nodes), [nodes]);
  const byName = new Map(nodes.map((n) => [n.name, n]));
  const pos = new Map<string, { x: number; y: number }>();
  g.layers.forEach((layer, i) =>
    layer.forEach((name, j) => pos.set(name, { x: i * (BOX_W + GAP_X), y: j * (BOX_H + GAP_Y) })),
  );
  const width = Math.max(1, g.layers.length) * (BOX_W + GAP_X) - GAP_X;
  const height = Math.max(1, ...g.layers.map((l) => l.length)) * (BOX_H + GAP_Y) - GAP_Y;
  if (!nodes.length) {
    return <p className="text-caption text-muted-foreground">{t('docker.p.noServices')}</p>;
  }
  return (
    <div className="min-h-0 flex-1 overflow-auto p-3">
      {g.cycle.length > 0 && (
        <p role="alert" className="mb-2 text-caption text-destructive">
          {t('docker.p.cycle', { names: g.cycle.join(', ') })}
        </p>
      )}
      <svg
        role="img"
        aria-label={t('docker.p.graph')}
        width={width + 2}
        height={height + 2}
        className="text-foreground"
      >
        <defs>
          <marker
            id="dep-arrow"
            viewBox="0 0 8 8"
            refX="8"
            refY="4"
            markerWidth="8"
            markerHeight="8"
            orient="auto"
          >
            <path d="M0,0 L8,4 L0,8 z" className="fill-muted-foreground" />
          </marker>
        </defs>
        {g.edges.map(([from, to]) => {
          const a = pos.get(to);
          const b = pos.get(from);
          if (!a || !b) return null;
          const x1 = a.x + BOX_W;
          const y1 = a.y + BOX_H / 2;
          const x2 = b.x;
          const y2 = b.y + BOX_H / 2;
          const mid = (x1 + x2) / 2;
          return (
            <path
              key={`${from}->${to}`}
              d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`}
              fill="none"
              className="stroke-muted-foreground"
              strokeWidth={1.25}
              markerEnd="url(#dep-arrow)"
            />
          );
        })}
        {[...pos].map(([name, p]) => {
          const n = byName.get(name);
          return (
            <g key={name} transform={`translate(${p.x + 1},${p.y + 1})`}>
              <title>{n?.image ?? (n?.build ? t('docker.p.built') : name)}</title>
              <rect
                width={BOX_W}
                height={BOX_H}
                rx={6}
                className={cn(
                  'fill-card stroke-border',
                  g.cycle.includes(name) && 'stroke-destructive',
                )}
              />
              <text x={10} y={18} className="fill-foreground text-caption font-medium">
                {name.length > 22 ? `${name.slice(0, 21)}…` : name}
              </text>
              <text x={10} y={34} className="fill-muted-foreground text-caption">
                {(n?.image ?? (n?.build ? t('docker.p.built') : '')).slice(0, 26)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
