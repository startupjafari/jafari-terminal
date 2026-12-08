import type {
  DockerComposeNode,
  DockerContainer,
  DockerImage,
  DockerNetwork,
  DockerStats,
} from '@jafari-terminal/shared-types';

import type { Status } from '../../../shared/ui/status-indicator';

/** Stats by container id; `docker stats` may print short or full ids. */
export function statsById(
  containers: readonly DockerContainer[],
  stats: readonly DockerStats[],
): Map<string, DockerStats> {
  const out = new Map<string, DockerStats>();
  for (const c of containers) {
    const s = stats.find(
      (x) =>
        (x.id && (c.id.startsWith(x.id) || x.id.startsWith(c.id))) || (x.name && x.name === c.name),
    );
    if (s) out.set(c.id, s);
  }
  return out;
}

/** The first 12 characters of an id (the form `docker ps` shows). */
export function shortId(id: string): string {
  return id.replace(/^sha256:/, '').slice(0, 12);
}

export type StateTone = 'ok' | 'warn' | 'crit' | 'muted';

/** How a container's state reads at a glance. */
export function stateTone(state: string, health: string | null): StateTone {
  if (health === 'unhealthy' || state === 'dead') return 'crit';
  if (state === 'running') return health === 'starting' ? 'warn' : 'ok';
  if (state === 'paused' || state === 'restarting') return 'warn';
  return 'muted';
}

const TONE_STATUS: Record<StateTone, Status> = {
  ok: 'ok',
  warn: 'warning',
  crit: 'error',
  muted: 'stopped',
};

/** The `StatusIndicator` state of a container (or a Compose service). */
export function containerStatus(state: string, health: string | null): Status {
  return TONE_STATUS[stateTone(state, health)];
}

/** How a health check reads as a `StatusIndicator` state; null without a check. */
export function healthStatus(health: string | null): Status | null {
  if (!health) return null;
  if (health === 'healthy') return 'ok';
  if (health === 'unhealthy') return 'error';
  if (health === 'starting') return 'connecting';
  return 'unknown';
}

/** Seconds since `startedAt` (ms), or null for a stopped container. */
export function uptimeSecs(startedAt: number | null, now = Date.now()): number | null {
  return startedAt === null ? null : Math.max(0, (now - startedAt) / 1000);
}

/** What the actions may do with a container in this state. */
export function containerCan(c: Pick<DockerContainer, 'state'>) {
  const running = c.state === 'running' || c.state === 'restarting';
  const paused = c.state === 'paused';
  return {
    start: !running && !paused,
    stop: running || paused,
    restart: running || paused || c.state === 'exited',
    pause: c.state === 'running',
    unpause: paused,
    exec: c.state === 'running',
  };
}

/** `repo:tag`, or the short id for an untagged image. */
export function imageRef(i: Pick<DockerImage, 'repository' | 'tag' | 'id'>): string {
  if (!i.repository || i.repository === '<none>') return shortId(i.id);
  if (!i.tag || i.tag === '<none>') return i.repository;
  return `${i.repository}:${i.tag}`;
}

/** Containers (running or stopped) made from `image`, by its id. */
export function imageUsers(
  image: Pick<DockerImage, 'id'>,
  containers: readonly Pick<DockerContainer, 'imageId' | 'name'>[],
): string[] {
  const id = image.id.replace(/^sha256:/, '');
  return containers
    .filter((c) => {
      const cid = c.imageId.replace(/^sha256:/, '');
      return !!cid && (cid === id || cid.startsWith(id) || id.startsWith(cid));
    })
    .map((c) => c.name);
}

/** Group key of an image: its repository; untagged images share one group. */
export function imageRepoGroup(i: Pick<DockerImage, 'repository'>): string {
  return !i.repository || i.repository === '<none>' ? '<none>' : i.repository;
}

/** Images no container (running or stopped) uses. */
export function unusedImages(images: readonly DockerImage[]): DockerImage[] {
  return images.filter((i) => i.containers === 0);
}

/** A reference Docker would accept: `[registry/]name[:tag][@digest]`. */
export function validImageRef(ref: string): boolean {
  return /^[a-z0-9][a-z0-9._/:@-]*$/i.test(ref) && ref.length <= 255 && !ref.includes('..');
}

/** A name for a volume or network: Docker's own rule. */
export function validName(name: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name) && name.length <= 128;
}

/** IPv4 or IPv6 CIDR (`10.10.0.0/16`). */
export function validCidr(v: string): boolean {
  const [addr, bits, ...rest] = v.split('/');
  if (rest.length || !addr || bits === undefined || !/^\d{1,3}$/.test(bits)) return false;
  const n = Number(bits);
  if (addr.includes(':')) return n <= 128 && /^[0-9a-f:]+$/i.test(addr);
  const parts = addr.split('.');
  return (
    n <= 32 && parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
  );
}

export function validIp(v: string): boolean {
  if (v.includes(':')) return /^[0-9a-f:]+$/i.test(v);
  const parts = v.split('.');
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

// ---- networks ----------------------------------------------------------------

export type NetworkKind = 'system' | 'compose' | 'user';

/** Docker's own (bridge, host, none), a Compose project's, or made by hand. */
export function networkKind(n: Pick<DockerNetwork, 'builtin' | 'composeProject'>): NetworkKind {
  if (n.builtin) return 'system';
  return n.composeProject ? 'compose' : 'user';
}

// ---- Compose projects ------------------------------------------------------------

export interface ComposeCounts {
  /** Containers by state, as `docker compose ls` printed them. */
  states: Record<string, number>;
  running: number;
  total: number;
}

/** «running(2), exited(1)» → counts; an unparsable status gives zero total. */
export function composeCounts(status: string): ComposeCounts {
  const states: Record<string, number> = {};
  let total = 0;
  for (const m of status.matchAll(/([a-z]+)\((\d+)\)/gi)) {
    const n = Number(m[2]);
    const k = m[1]!.toLowerCase();
    states[k] = (states[k] ?? 0) + n;
    total += n;
  }
  return { states, running: states.running ?? 0, total };
}

/** A project at a glance: all running, partly, none, or broken. */
export function composeStatus(status: string): Status {
  const c = composeCounts(status);
  if (!c.total) return 'unknown';
  if (c.states.dead || c.states.restarting) return 'error';
  if (c.running === c.total) return 'ok';
  if (c.running > 0 || c.states.paused) return 'warning';
  return 'stopped';
}

// ---- cleanup ----------------------------------------------------------------------

/** Ids of what a cleanup group lists, order-free: to see if a fresh plan differs. */
export function sameItems(
  a: readonly { id: string; name: string }[] | null,
  b: readonly { id: string; name: string }[] | null,
): boolean {
  if (a === null || b === null) return a === b;
  const key = (i: { id: string; name: string }) => i.id || i.name;
  const sa = new Set(a.map(key));
  return a.length === b.length && b.every((i) => sa.has(key(i)));
}

// ---- paths inside a container or volume ----------------------------------------

export function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`;
}

export function parentPath(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  const i = trimmed.lastIndexOf('/');
  return i <= 0 ? '/' : trimmed.slice(0, i);
}

// ---- Compose dependencies (ТЗ §7 «Визуальное отображение зависимостей») ---------

export interface GraphLayout {
  /** Services by layer: layer 0 depends on nothing, each next on earlier ones. */
  layers: string[][];
  /** depends_on edges `from → to` (from needs to). */
  edges: [string, string][];
  /** Services in a dependency cycle (Compose refuses those). */
  cycle: string[];
}

/** Layers of the dependency graph, longest path first: what starts before what. */
export function composeLayers(nodes: readonly DockerComposeNode[]): GraphLayout {
  const names = new Set(nodes.map((n) => n.name));
  const deps = new Map(nodes.map((n) => [n.name, n.dependsOn.filter((d) => names.has(d))]));
  const edges: [string, string][] = [];
  for (const [from, tos] of deps) for (const to of tos) edges.push([from, to]);
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const cycle = new Set<string>();
  const visit = (name: string): number => {
    const known = depth.get(name);
    if (known !== undefined) return known;
    if (visiting.has(name)) {
      cycle.add(name);
      return 0;
    }
    visiting.add(name);
    let d = 0;
    for (const dep of deps.get(name) ?? []) d = Math.max(d, visit(dep) + 1);
    visiting.delete(name);
    depth.set(name, d);
    return d;
  };
  for (const n of [...names].sort()) visit(n);
  const layers: string[][] = [];
  for (const [name, d] of depth) (layers[d] ??= []).push(name);
  return {
    layers: layers.map((l) => (l ?? []).sort()),
    edges,
    cycle: [...cycle].sort(),
  };
}
