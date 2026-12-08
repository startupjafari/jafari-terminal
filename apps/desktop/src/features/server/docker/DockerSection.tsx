import { useState, type ReactNode } from 'react';
import { Boxes, Brush, Container, HardDrive, Layers, Network } from 'lucide-react';

import { t, type MessageKey } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { SegmentedTabs } from '../../../shared/ui/segmented-tabs';
import type { SectionViewProps } from '../sections';
import { useSudoChoice } from '../sudo';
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
 * Docker Manager (ТЗ §7): containers with live load, images, volumes,
 * networks, Compose projects and a safe cleanup — over the tab's SSH
 * session, every command from the registry (remote/docker in the core).
 * A tab is loaded the first time it is opened and kept while the section
 * is shown.
 */
export default function DockerSection({ sessionId, tabId }: SectionViewProps) {
  const [tab, setTab] = useState<Tab>('containers');
  const [visited, setVisited] = useState<ReadonlySet<Tab>>(new Set(['containers']));
  const sudo = useSudoChoice(sessionId);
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
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-3 py-2">
        <SegmentedTabs<Tab>
          compact
          aria-label={t('section.docker')}
          value={tab}
          onChange={open}
          items={TABS.map((x) => ({
            value: x.value,
            label: t(x.label),
            icon: x.icon,
            count:
              x.value === 'containers'
                ? (containers.data?.length ?? 0)
                : x.value === 'images'
                  ? (images.data?.length ?? 0)
                  : undefined,
          }))}
        />
        <div className="ml-auto flex items-center gap-3">
          {d && (
            <span
              className="text-caption text-muted-foreground"
              title={[
                `Docker ${d.serverVersion} (${d.os}, ${d.kernel}, ${d.arch})`,
                `Storage: ${d.storageDriver}, ${d.rootDir}`,
                ...d.warnings,
              ].join('\n')}
            >
              {t('docker.info', {
                version: d.serverVersion,
                running: d.running,
                total: d.containers,
                images: d.images,
              })}
              {d.composeVersion ? ` · Compose ${d.composeVersion}` : ''}
            </span>
          )}
          <SudoPicker sessionId={sessionId} />
        </div>
      </header>
      {d && d.warnings.length > 0 && (
        <p
          role="status"
          className="shrink-0 truncate border-b border-warning/40 bg-warning/10 px-3 py-1 text-caption"
          title={d.warnings.join('\n')}
        >
          {d.warnings[0]}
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
      {pane('images', <ImagesTab sessionId={sessionId} sudo={sudo} list={withData(images)} />)}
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
      {pane('cleanup', <CleanupTab sessionId={sessionId} sudo={sudo} />)}
    </div>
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
