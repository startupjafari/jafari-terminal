import { useState, type ReactNode } from 'react';
import { Boxes, Brush, Container, HardDrive, Layers, Network, ShieldAlert } from 'lucide-react';
import type { DockerInfo } from '@jafari-terminal/shared-types';

import { t, type MessageKey } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { Badge } from '../../../shared/ui/badge';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../../shared/ui/tooltip';
import type { SectionViewProps } from '../sections';
import { useSudo } from '../sudo';
import { dockerApi } from './api';
import { CleanupTab } from './CleanupTab';
import { ComposeTab } from './ComposeTab';
import { ContainersTab } from './ContainersTab';
import { ImagesTab } from './ImagesTab';
import { NetworksTab } from './NetworksTab';
import { SudoPicker, useLoad } from './shared';
import { VolumesTab } from './VolumesTab';
// ── s7a: links ──
import { useIntent } from '../links/links';
import type { ContainerFocus } from './ContainersTab';
// ── end s7a ──

type Tab = 'containers' | 'images' | 'volumes' | 'networks' | 'compose' | 'cleanup';

const TABS: { value: Tab; label: MessageKey; icon: typeof Boxes }[] = [
  { value: 'containers', label: 'docker.tab.containers', icon: Container },
  { value: 'images', label: 'docker.tab.images', icon: Layers },
  { value: 'volumes', label: 'docker.tab.volumes', icon: HardDrive },
  { value: 'networks', label: 'docker.tab.networks', icon: Network },
  { value: 'compose', label: 'docker.tab.compose', icon: Boxes },
  { value: 'cleanup', label: 'docker.tab.cleanup', icon: Brush },
];

/**
 * Docker Manager (ТЗ §14–§20): containers with live load, images, volumes,
 * networks, Compose projects and a safe cleanup — over the tab's SSH
 * session, every command from the registry (remote/docker in the core).
 * One compact bar on top: the sub-sections with their counts, the daemon's
 * version (details in a tooltip) and the privilege mode. A tab is loaded the
 * first time it is opened and kept while the section is shown.
 */
export default function DockerSection({ sessionId, tabId }: SectionViewProps) {
  const [tab, setTab] = useState<Tab>('containers');
  const [visited, setVisited] = useState<ReadonlySet<Tab>>(new Set(['containers']));
  const sudoState = useSudo(sessionId);
  const sudo = sudoState.choice;
  const sk = sudo.mode;
  const open = (v: Tab) => {
    setTab(v);
    setVisited((s) => (s.has(v) ? s : new Set([...s, v])));
  };
  // ── s7a: links ── a container (from a process, a k8s node …) or a tab
  const [focus, setFocus] = useState<ContainerFocus | null>(null);
  useIntent(tabId, 'docker', (i) => {
    if (i.container || i.stats) {
      open('containers');
      setFocus((f) => ({ n: (f?.n ?? 0) + 1, container: i.container ?? null, stats: !!i.stats }));
    } else if (i.tab) open(i.tab);
  });
  // ── end s7a ──

  const info = useLoad(sessionId, `info:${sk}`, () => dockerApi.info(sessionId, sudo));
  const containers = useLoad(sessionId, `containers:${sk}`, () =>
    dockerApi.containers(sessionId, sudo),
  );
  const images = useLoad(sessionId, `images:${sk}:${visited.has('images')}`, () =>
    visited.has('images') ? dockerApi.images(sessionId, sudo) : Promise.resolve(undefined),
  );
  const volumes = useLoad(sessionId, `volumes:${sk}:${visited.has('volumes')}`, () =>
    visited.has('volumes') ? dockerApi.volumes(sessionId, sudo) : Promise.resolve(undefined),
  );
  const networks = useLoad(sessionId, `networks:${sk}:${visited.has('networks')}`, () =>
    visited.has('networks') ? dockerApi.networks(sessionId, sudo) : Promise.resolve(undefined),
  );
  const compose = useLoad(sessionId, `compose:${sk}:${visited.has('compose')}`, () =>
    visited.has('compose')
      ? dockerApi.composeProjects(sessionId, sudo)
      : Promise.resolve(undefined),
  );

  const d = info.data;
  // A count only once its list is loaded (never a «0» for «not asked yet»);
  // images and containers are known from `docker info` before their tabs.
  const counts: Partial<Record<Tab, number | undefined>> = {
    containers: containers.data?.length ?? d?.containers,
    images: images.data?.length ?? d?.images,
    volumes: volumes.data?.length,
    networks: networks.data?.length,
    compose: compose.data?.length,
  };
  const pane = (v: Tab, node: ReactNode) =>
    visited.has(v) && (
      <div
        key={v}
        role="tabpanel"
        aria-label={t(TABS.find((x) => x.value === v)!.label)}
        className={cn('min-h-0 flex-1 flex-col', tab === v ? 'flex' : 'hidden')}
      >
        {node}
      </div>
    );

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="@container/docker flex h-(--h-toolbar) shrink-0 items-center gap-3 border-b border-border px-(--pad-x)">
        <SegmentedTabs<Tab>
          compact
          aria-label={t('section.docker')}
          value={tab}
          onChange={open}
          className="shrink"
          items={TABS.map((x) => ({
            value: x.value,
            label: t(x.label),
            icon: x.icon,
            count: counts[x.value],
          }))}
        />
        <div className="ml-auto flex min-w-0 shrink items-center gap-3">
          {d && <VersionLine info={d} />}
          <PrivilegeBadge access={sudoState.access} mode={sudoState.mode} />
          <div className="shrink-0">
            <SudoPicker sessionId={sessionId} />
          </div>
        </div>
      </header>
      {d && d.warnings.length > 0 && (
        <p
          role="status"
          className="flex shrink-0 items-center gap-2 truncate border-b border-warning/40 bg-warning/10 px-(--pad-x) py-1 text-caption"
          title={d.warnings.join('\n')}
        >
          <ShieldAlert aria-hidden className="size-(--icon) shrink-0 text-warning" />
          <span className="truncate">{d.warnings[0]}</span>
        </p>
      )}
      {pane(
        'containers',
        <ContainersTab
          sessionId={sessionId}
          tabId={tabId}
          sudo={sudo}
          list={containers}
          active={tab === 'containers'}
          focus={focus}
        />,
      )}
      {pane(
        'images',
        <ImagesTab
          sessionId={sessionId}
          sudo={sudo}
          list={withData(images)}
          containers={containers.data ?? []}
        />,
      )}
      {pane('volumes', <VolumesTab sessionId={sessionId} sudo={sudo} list={withData(volumes)} />)}
      {pane(
        'networks',
        <NetworksTab
          sessionId={sessionId}
          sudo={sudo}
          list={withData(networks)}
          containers={containers.data ?? []}
        />,
      )}
      {pane(
        'compose',
        <ComposeTab sessionId={sessionId} tabId={tabId} sudo={sudo} list={withData(compose)} />,
      )}
      {pane(
        'cleanup',
        <CleanupTab sessionId={sessionId} sudo={sudo} dockerVersion={d?.serverVersion} />,
      )}
    </div>
  );
}

/** «Docker 27.3.1 · Compose 2.29.7 · запущено 1 из 2», quiet; the rest in a tooltip. */
function VersionLine({ info: d }: { info: DockerInfo }) {
  const details = [
    `Docker ${d.serverVersion} (${d.os}, ${d.kernel}, ${d.arch})`,
    d.composeVersion ? `Compose ${d.composeVersion}` : t('ui3.docker.noCompose'),
    t('ui3.docker.info.counts', {
      running: d.running,
      paused: d.paused,
      stopped: d.stopped,
      images: d.images,
    }),
    t('ui3.docker.info.storage', { driver: d.storageDriver, root: d.rootDir }),
  ].join('\n');
  return (
    <span
      className="hidden min-w-0 truncate text-caption text-muted-foreground tabular-nums @5xl/docker:inline"
      title={details}
    >
      {t('ui3.docker.info', { version: d.serverVersion, running: d.running, total: d.containers })}
      {d.composeVersion ? ` · Compose ${d.composeVersion}` : ''}
    </span>
  );
}

/**
 * As whom Docker runs, said plainly (ТЗ §14): «sudo» / «без sudo» / «root».
 * Never «safe»: whoever may talk to the Docker daemon is effectively root on
 * the server, with or without sudo — the tooltip says so.
 */
export function PrivilegeBadge({ access, mode }: { access: string | undefined; mode: string }) {
  const root = access === 'root';
  const viaSudo = !root && mode !== 'none';
  const label = root
    ? t('ui3.docker.priv.root')
    : viaSudo
      ? t('ui3.docker.priv.sudo')
      : t('ui3.docker.priv.none');
  const hint = root
    ? t('ui3.docker.priv.rootHint')
    : viaSudo
      ? t('ui3.docker.priv.sudoHint')
      : t('ui3.docker.priv.noneHint');
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge
          variant="warning"
          tabIndex={0}
          aria-label={`${t('ui3.docker.priv.label')}: ${label}. ${hint}`}
          data-privilege={root ? 'root' : viaSudo ? 'sudo' : 'none'}
          className="shrink-0 cursor-default"
        >
          <ShieldAlert aria-hidden className="size-(--icon-sm)" />
          {label}
        </Badge>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-sm">
        {hint}
      </TooltipContent>
    </Tooltip>
  );
}

/** A lazily enabled list: `undefined` (not loaded yet) reads as still loading. */
function withData<T>(l: {
  data: T | undefined;
  error: unknown;
  loading: boolean;
  reload: () => void;
}) {
  return { ...l, loading: l.loading || (l.data === undefined && !l.error) };
}
