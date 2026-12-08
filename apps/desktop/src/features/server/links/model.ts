import type { DockerContainer, K8sKind, LogSource } from '@jafari-terminal/shared-types';

import type { DbConnectionDraft, LogIntentSource } from '../navigate';

/**
 * Pure rules of the links between sections (ТЗ §32, ADR-0030): what a link
 * points at, computed from what the source section already shows. No I/O.
 */

/** The Log Viewer's source for a link's source. */
export function logSourceOf(src: LogIntentSource): LogSource {
  switch (src.type) {
    case 'journal':
      return { type: 'journal', unit: src.unit ?? null, priority: null };
    case 'file':
      return { type: 'file', path: src.path };
    case 'container':
      return { type: 'container', id: src.id };
    case 'compose':
      return { type: 'compose', project: src.project };
    case 'pod':
      return {
        type: 'pod',
        namespace: src.namespace,
        pod: src.pod,
        ...(src.context ? { context: src.context } : {}),
        ...(src.container ? { container: src.container } : {}),
      };
  }
}

/** A short title for a Log Viewer tab opened by a link. */
export function logTitleOf(src: LogIntentSource): string {
  switch (src.type) {
    case 'journal':
      return src.unit || 'journal';
    case 'file':
      return src.path.slice(src.path.lastIndexOf('/') + 1) || src.path;
    case 'container':
      return src.id.length > 12 && /^[0-9a-f]+$/.test(src.id) ? src.id.slice(0, 12) : src.id;
    case 'compose':
      return src.project;
    case 'pod':
      return src.container ? `${src.pod}/${src.container}` : src.pod;
  }
}

/** A systemd unit by the name a link knows (`nginx` finds `nginx.service`). */
export function unitMatches(name: string, wanted: string): boolean {
  return name === wanted || name === `${wanted}.service`;
}

/**
 * Whether a firewall rule's ports (`22`, `80,443`, `6000:6007`, `6000-6007`)
 * cover `port`. A rule without ports matches every port; a service name
 * (`ssh`) is matched by the few well-known ones only.
 */
export function portCovered(ports: string | null, port: number): boolean {
  if (ports === null || ports.trim() === '') return true;
  return ports.split(/[,\s]+/).some((part) => {
    const p = part.replace(/\/(tcp|udp)$/i, '');
    const range = /^(\d+)[:-](\d+)$/.exec(p);
    if (range) return port >= Number(range[1]) && port <= Number(range[2]);
    if (/^\d+$/.test(p)) return Number(p) === port;
    return WELL_KNOWN[p.toLowerCase()] === port;
  });
}

const WELL_KNOWN: Record<string, number> = {
  ssh: 22,
  http: 80,
  https: 443,
  smtp: 25,
  dns: 53,
  domain: 53,
  mysql: 3306,
  postgresql: 5432,
  postgres: 5432,
  redis: 6379,
};

/** The port of a socket address (`0.0.0.0:22`, `[::]:443`, `*:80`, `:::5432`). */
export function portOf(address: string): number | null {
  const m = /:(\d+)$/.exec(address.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return n > 0 && n < 65536 ? n : null;
}

/**
 * The Docker container a process runs in, from its cgroup path:
 * `/system.slice/docker-<64 hex>.scope` (systemd driver), `/docker/<id>`
 * (cgroupfs), `…/cri-containerd-…` is not Docker's and is not matched.
 */
export function containerOfCgroup(cgroup: string | null): string | null {
  if (!cgroup) return null;
  const m = /(?:docker-|\/docker\/)([0-9a-f]{64})(?:\.scope)?/.exec(cgroup);
  return m ? m[1]! : null;
}

/** Docker's own data directory (the disk analyzer offers its cleanup). */
export function isDockerData(path: string): boolean {
  return /^\/var\/lib\/docker(\/|$)/.test(path);
}

/** A text log the Log Viewer can read (under /var/log, or a *.log file). */
export function isLogFile(path: string): boolean {
  if (/\.(journal~?|tar|zip)$/i.test(path)) return false;
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (/^(wtmp|btmp|lastlog|faillog|utmp)(\.|$)/.test(name)) return false;
  return path.startsWith('/var/log/') || /\.log(\.\d+)?(\.(gz|bz2|xz|zst))?$/i.test(name);
}

/** The folder a file is in (`/a/b.txt` → `/a`; `/a` → `/`). */
export function dirOf(path: string): string {
  const i = path.replace(/\/+$/, '').lastIndexOf('/');
  return i <= 0 ? '/' : path.slice(0, i);
}

/** The repository (of those known) that contains `path`: the deepest one. */
export function repoOf(path: string, repos: readonly string[]): string | null {
  let best: string | null = null;
  for (const r of repos) {
    const root = r.replace(/\/+$/, '') || '/';
    const inside = root === '/' || path === root || path.startsWith(`${root}/`);
    if (inside && (best === null || root.length > best.length)) best = root;
  }
  return best;
}

/** `path` relative to `root` (`/srv/app`, `/srv/app/a/b.js` → `a/b.js`). */
export function relativeTo(root: string, path: string): string {
  if (root === '/') return path.replace(/^\/+/, '');
  return path === root ? '' : path.slice(root.length + 1);
}

const DB_IMAGES: { re: RegExp; engine: DbConnectionDraft['engine']; port: number; user: string }[] =
  [
    {
      re: /(^|\/)(postgres|postgis\/postgis|timescale\/timescaledb)[^/]*(:|$)/,
      engine: 'postgres',
      port: 5432,
      user: 'postgres',
    },
    { re: /(^|\/)mariadb(:|$)/, engine: 'mariadb', port: 3306, user: 'root' },
    { re: /(^|\/)(mysql|percona)(-server)?(:|$)/, engine: 'mysql', port: 3306, user: 'root' },
    {
      re: /(^|\/)(redis|valkey\/valkey|redis\/redis-stack[^/]*)(:|$)/,
      engine: 'redis',
      port: 6379,
      user: '',
    },
    { re: /(^|\/)mongo(db)?(:|$)/, engine: 'mongo', port: 27017, user: '' },
  ];

/**
 * A database connection form for a database container (ТЗ §21 ↔ §7): the
 * engine from the image, the host port Docker publishes for the engine's
 * port (`0.0.0.0:15432->5432/tcp`), else the engine's port on the host —
 * the user checks and saves it (nothing is saved here).
 */
export function dbDraftOf(
  c: Pick<DockerContainer, 'image' | 'name' | 'ports'>,
): DbConnectionDraft | null {
  const image = c.image.toLowerCase();
  const kind = DB_IMAGES.find((d) => d.re.test(image));
  if (!kind) return null;
  const published = publishedPort(c.ports, kind.port);
  return {
    engine: kind.engine,
    name: c.name,
    host: '127.0.0.1',
    port: published ?? kind.port,
    user: kind.user,
    database: kind.engine === 'redis' ? '0' : '',
  };
}

/** The host port Docker maps to `inner/tcp` (the first IPv4 one), if any. */
export function publishedPort(ports: string, inner: number): number | null {
  for (const part of ports.split(',')) {
    const m = /:(\d+)->(\d+)\/tcp/.exec(part.trim());
    if (m && Number(m[2]) === inner) return Number(m[1]);
  }
  return null;
}

/** Kubernetes kinds by the `kind` an Event names (`Pod` → `pods`). */
const K8S_KINDS: Record<string, K8sKind> = {
  Namespace: 'namespaces',
  Node: 'nodes',
  Pod: 'pods',
  Deployment: 'deployments',
  StatefulSet: 'statefulSets',
  DaemonSet: 'daemonSets',
  Job: 'jobs',
  CronJob: 'cronJobs',
  Service: 'services',
  Ingress: 'ingresses',
  ConfigMap: 'configMaps',
  Secret: 'secrets',
  PersistentVolume: 'persistentVolumes',
  PersistentVolumeClaim: 'persistentVolumeClaims',
};

export function k8sKindOf(objectKind: string): K8sKind | null {
  return K8S_KINDS[objectKind] ?? null;
}

const K8S_KIND_IDS = new Set<string>([...Object.values(K8S_KINDS), 'events', 'helmReleases']);

/** A kind id a link may name (`pods`, `nodes` …), checked. */
export function asK8sKind(kind: string | undefined): K8sKind | null {
  return kind && K8S_KIND_IDS.has(kind) ? (kind as K8sKind) : null;
}
