import { useMemo, useState, type ReactNode } from 'react';
import {
  CheckCircle2,
  Download,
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
import { EmptyState } from '../../../shared/ui/empty-state';
import { toast } from '../../../stores/toasts';
import { editInServer, useServerFiles } from '../files';
import { openLogs } from '../logs/store';
import { dockerApi } from './api';
import { composeLayers, stateTone, TONE_DOT } from './model';
import {
  describeServerError,
  LoadError,
  runAction,
  TextDialog,
  useLoad,
  type Loaded,
} from './shared';
// ── s7c: «save as runbook» ──
import { offerRunbookStep } from '../../automation/offer';
// ── end s7c ──

/**
 * Docker Compose (ТЗ §7): projects the daemon knows (`docker compose ls`),
 * their services, the configuration files — opened in the server's editor,
 * checked with `docker compose config` — build/pull/up/down/restart, the
 * services' joint log in the Log Viewer and the depends_on graph.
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
  const projects = useMemo(() => list.data ?? [], [list.data]);
  const project = projects.find((p) => p.name === picked) ?? projects[0] ?? null;

  if (list.error && !list.data) {
    return <LoadError error={list.error} onRetry={list.reload} sessionId={sessionId} />;
  }
  if (!projects.length) {
    return (
      <EmptyState
        className="m-4"
        title={list.loading ? t('live.loading') : t('docker.p.none')}
        description={list.loading ? undefined : t('docker.p.noneHint')}
        action={
          <Button icon={<RefreshCw size={16} />} onClick={list.reload}>
            {t('caps.refresh')}
          </Button>
        }
      />
    );
  }
  return (
    <div className="flex min-h-0 flex-1">
      <nav
        aria-label={t('docker.p.projects')}
        className="flex w-56 shrink-0 flex-col border-r border-border"
      >
        <div className="flex items-center justify-between px-3 py-2 text-caption font-medium text-muted-foreground">
          {t('docker.p.projects')}
          <IconButton
            label={t('caps.refresh')}
            icon={<RefreshCw size={14} className={list.loading ? 'animate-spin' : undefined} />}
            onClick={list.reload}
          />
        </div>
        <ul className="min-h-0 flex-1 overflow-auto px-1 pb-2">
          {projects.map((p) => (
            <li key={p.name}>
              <button
                type="button"
                aria-current={p.name === project?.name}
                onClick={() => setPicked(p.name)}
                className={cn(
                  'flex w-full flex-col items-start rounded-md px-2 py-1.5 text-left hover:bg-muted',
                  p.name === project?.name && 'bg-primary/10 text-primary',
                )}
              >
                <span className="w-full truncate text-sm font-medium">{p.name}</span>
                <span className="w-full truncate text-caption text-muted-foreground">
                  {p.status}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </nav>
      {project && (
        <ProjectView
          key={project.name}
          sessionId={sessionId}
          tabId={tabId}
          sudo={sudo}
          project={project}
          onChanged={list.reload}
        />
      )}
    </div>
  );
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

  const run = async (command: DockerComposeCommand, label: string, done: string) => {
    setBusy(label);
    try {
      const ok = await runAction(
        (confirmed) => dockerApi.composeAction(sessionId, target, command, sudo, confirmed),
        done,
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
        width: 180,
        grow: true,
        sortValue: (s) => s.service,
        cell: (s) => (
          <span className="flex min-w-0 items-center gap-2">
            <span
              aria-hidden
              className={cn('size-2 shrink-0 rounded-full', TONE_DOT[stateTone(s.state, s.health)])}
            />
            <span className="truncate font-medium">{s.service}</span>
          </span>
        ),
      },
      {
        id: 'container',
        header: t('docker.p.container'),
        width: 180,
        optional: true,
        cell: (s) => <span className="truncate">{s.container}</span>,
      },
      {
        id: 'image',
        header: t('docker.c.image'),
        width: 180,
        cellTitle: (s) => s.image,
        cell: (s) => <span className="truncate">{s.image}</span>,
      },
      {
        id: 'status',
        header: t('docker.c.status'),
        width: 160,
        cellTitle: (s) => s.status,
        cell: (s) => <span className="truncate">{s.status}</span>,
      },
      {
        id: 'ports',
        header: t('docker.c.ports'),
        width: 200,
        optional: true,
        cellTitle: (s) => s.ports,
        cell: (s) => <span className="truncate">{s.ports}</span>,
      },
    ],
    [],
  );

  const action = (
    command: DockerComposeCommand,
    label: string,
    done: string,
    icon: ReactNode,
    needsFiles = true,
  ) => (
    <Button
      size="sm"
      icon={icon}
      busy={busy === label}
      disabled={!!busy || (needsFiles && !hasFiles)}
      title={needsFiles && !hasFiles ? t('docker.p.noFiles') : undefined}
      onClick={() => void run(command, label, done)}
    >
      {label}
    </Button>
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <h3 className="mr-2 text-heading">{project.name}</h3>
        {action({ type: 'up' }, t('docker.p.up'), t('docker.p.upDone'), <Play size={16} />)}
        {action(
          { type: 'down', volumes: false },
          t('docker.p.down'),
          t('docker.p.downDone'),
          <SquareX size={16} />,
          false,
        )}
        {action(
          { type: 'restart' },
          t('docker.p.restart'),
          t('docker.p.restartDone'),
          <RotateCw size={16} />,
          false,
        )}
        {action(
          { type: 'stop' },
          t('docker.p.stop'),
          t('docker.p.stopDone'),
          <Square size={16} />,
          false,
        )}
        {action(
          { type: 'pull' },
          t('docker.p.pull'),
          t('docker.p.pullDone'),
          <Download size={16} />,
        )}
        {action(
          { type: 'build' },
          t('docker.p.build'),
          t('docker.p.buildDone'),
          <Hammer size={16} />,
        )}
        <Button
          size="sm"
          icon={<ScrollText size={16} />}
          onClick={() =>
            openLogs(tabId, sessionId, { type: 'compose', project: project.name }, project.name)
          }
        >
          {t('docker.p.logs')}
        </Button>
      </div>

      <section className="flex flex-col gap-2 border-b border-border px-3 py-3">
        <div className="flex items-center gap-2">
          <h4 className="text-label">{t('docker.p.files')}</h4>
          <Button
            size="sm"
            busy={checking}
            disabled={!hasFiles}
            icon={<CheckCircle2 size={16} />}
            onClick={() => void validate()}
          >
            {t('docker.p.validate')}
          </Button>
          {config && (
            <span
              role="status"
              className={cn(
                'flex items-center gap-1 text-caption',
                config.valid ? 'text-success dark:text-chart-3' : 'text-destructive',
              )}
            >
              {config.valid ? <CheckCircle2 size={14} /> : <XCircle size={14} />}
              {config.valid ? t('docker.p.valid') : t('docker.p.invalid')}
            </span>
          )}
          {config?.valid && (
            <Button size="sm" variant="ghost" onClick={() => setShowYaml(true)}>
              {t('docker.p.showResolved')}
            </Button>
          )}
        </div>
        {hasFiles ? (
          <ul className="flex flex-col gap-1">
            {project.configFiles.map((f) => (
              <li key={f} className="flex items-center gap-2 text-sm">
                <code className="min-w-0 truncate rounded bg-muted px-2 py-0.5 text-xs" title={f}>
                  {f}
                </code>
                <IconButton
                  label={t('docker.p.edit')}
                  icon={<Pencil size={14} />}
                  onClick={() => edit(f)}
                />
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-caption text-muted-foreground">{t('docker.p.noFiles')}</p>
        )}
        {config && !config.valid && config.error && (
          <pre className="max-h-40 overflow-auto rounded-md bg-destructive/10 p-2 font-mono text-xs whitespace-pre-wrap text-destructive">
            {config.error}
          </pre>
        )}
      </section>

      <section className="flex min-h-56 flex-col border-b border-border">
        <h4 className="px-3 pt-3 pb-1 text-label">{t('docker.p.services')}</h4>
        {services.error && !services.data ? (
          <p role="alert" className="px-3 pb-3 text-sm text-destructive">
            {describeServerError(services.error)}
          </p>
        ) : (
          <div className="flex h-56 min-h-0 flex-col">
            <DataTable<DockerComposeService>
              className="min-h-0 flex-1"
              label={t('docker.p.services')}
              tableId="docker.compose.services"
              rows={services.data ?? []}
              columns={columns}
              getRowId={(s) => `${s.service}|${s.id}`}
              empty={
                <p className="p-4 text-sm text-muted-foreground">
                  {services.loading ? t('live.loading') : t('docker.p.noServices')}
                </p>
              }
            />
          </div>
        )}
      </section>

      <section className="flex flex-col gap-2 px-3 py-3">
        <h4 className="text-label">{t('docker.p.graph')}</h4>
        {config?.valid ? (
          <DependencyGraph nodes={config.services} />
        ) : (
          <p className="text-caption text-muted-foreground">{t('docker.p.graphHint')}</p>
        )}
      </section>

      {showYaml && config && (
        <TextDialog
          title={`${t('docker.p.resolved')}: ${project.name}`}
          text={config.yaml}
          onClose={() => setShowYaml(false)}
        />
      )}
    </div>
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
    <div className="overflow-auto">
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
              <text x={10} y={18} className="fill-foreground text-xs font-medium">
                {name.length > 22 ? `${name.slice(0, 21)}…` : name}
              </text>
              <text x={10} y={34} className="fill-muted-foreground text-[11px]">
                {(n?.image ?? (n?.build ? t('docker.p.built') : '')).slice(0, 26)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
