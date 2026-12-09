import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react';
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

  // The strip spelled out as far as the room allows (ТЗ: no scrolling at 1024 px).
  const strip = (level: Fit) =>
    TABS.map((x) => {
      const label = t(x.label);
      const n = counts[x.value];
      const folded = level > 0 && x.value !== tab;
      const noCount = folded && level > 1;
      const named = n ? `${label} · ${n}` : label;
      return {
        value: x.value,
        // Folded: the icon with a tooltip, the name kept for screen readers.
        label: folded ? (
          <span className="flex items-center" title={named}>
            <x.icon aria-hidden className="size-4 shrink-0" />
            <span className="sr-only">{noCount ? named : label}</span>
          </span>
        ) : (
          label
        ),
        icon: folded ? undefined : x.icon,
        count: noCount ? undefined : n,
      };
    });
  const { room, measure, version, fit, showVersion } = useStripFit();

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex h-(--h-toolbar) shrink-0 items-center gap-3 border-b border-border px-(--pad-x)">
        <div ref={room} className="relative flex min-w-0 flex-1 items-center gap-3">
          <SegmentedTabs<Tab>
            compact
            aria-label={t('section.docker')}
            value={tab}
            onChange={open}
            className="shrink"
            items={strip(fit)}
          />
          {/* Always in the DOM (its width is measured); out of the flow and
              invisible while it does not fit whole beside the strip. */}
          {d && <VersionLine ref={version} info={d} hidden={!showVersion} />}
          {/* Every variant of the strip once, out of sight: the widths the fitting uses. */}
          <div
            aria-hidden
            inert
            className="pointer-events-none invisible absolute top-0 left-0 h-0 w-0 overflow-hidden"
          >
            <div ref={measure} className="flex w-max flex-col items-start">
              {([0, 1, 2] as const).map((level) => (
                <div key={level} data-fit={level} className="w-max">
                  <SegmentedTabs<Tab> compact value={tab} onChange={noop} items={strip(level)} />
                </div>
              ))}
            </div>
          </div>
        </div>
        <PrivilegeBadge access={sudoState.access} mode={sudoState.mode} />
        <div className="shrink-0">
          <SudoPicker sessionId={sessionId} />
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
function VersionLine({
  info: d,
  hidden,
  ref,
}: {
  info: DockerInfo;
  hidden?: boolean;
  ref?: Ref<HTMLSpanElement>;
}) {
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
      ref={ref}
      aria-hidden={hidden || undefined}
      className={cn(
        'min-w-0 truncate text-caption text-muted-foreground tabular-nums',
        hidden && 'pointer-events-none invisible absolute top-0 left-0 w-max',
      )}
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

const noop = () => {};

/** 0 — every label; 1 — the open tab's label, the rest icon + count; 2 — the rest icon only. */
type Fit = 0 | 1 | 2;

/**
 * How much of the sub-section strip fits beside the privilege controls. The
 * three variants are measured once in an invisible row (the real
 * `SegmentedTabs`, so the widths follow the kit) and a ResizeObserver on the
 * room picks the widest that fits — the same contract as the connection's
 * section bar: nothing wraps, nothing scrolls at 1024 px. The version line is
 * shown only when it fits whole beside the full strip. Without a
 * ResizeObserver (jsdom) everything is spelled out.
 */
function useStripFit() {
  const room = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const version = useRef<HTMLSpanElement>(null);
  const [m, setM] = useState<{ room: number; gap: number; widths: number[]; version: number }>();
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const box = room.current;
        const row = measure.current;
        if (!box || !row || box.clientWidth === 0) return;
        const width = (k: string) =>
          row.querySelector<HTMLElement>(`[data-fit="${k}"]`)?.offsetWidth ?? 0;
        const next = {
          room: box.clientWidth,
          gap: parseFloat(getComputedStyle(box).columnGap) || 0,
          widths: [width('0'), width('1'), width('2')],
          // The whole line, even while truncated in the flow.
          version: version.current?.scrollWidth ?? 0,
        };
        setM((old) => (old && JSON.stringify(old) === JSON.stringify(next) ? old : next));
      });
    };
    update();
    const observer = new ResizeObserver(update);
    if (room.current) observer.observe(room.current);
    // Each variant: a new count, the open tab or the language changes its width.
    measure.current?.querySelectorAll('[data-fit]').forEach((el) => observer.observe(el));
    if (version.current) observer.observe(version.current);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);
  const fit: Fit = !m || m.widths[0]! <= m.room ? 0 : m.widths[1]! <= m.room ? 1 : 2;
  const showVersion = !m || (fit === 0 && m.widths[0]! + m.gap + m.version <= m.room);
  return { room, measure, version, fit, showVersion };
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
