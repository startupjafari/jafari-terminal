import type { SshProfile, TunnelInput, TunnelProfile } from '@jafari-terminal/shared-types';

import { t } from '../../shared/i18n';

/** One stop on a tunnel's way, in the order the traffic goes. */
export interface RouteNode {
  role: 'here' | 'jump' | 'server' | 'target';
  title: string;
  /** Host, address or what listens there. */
  detail: string;
}

const hostOf = (p: SshProfile | undefined) =>
  p?.host
    ? `${p.username ? `${p.username}@` : ''}${p.host}${p.port === 22 ? '' : `:${p.port}`}`
    : '—';

const addr = (host: string, port: number) =>
  `${host.includes(':') ? `[${host}]` : host}:${port || t('tun.node.auto')}`;

/**
 * The way a tunnel's traffic goes (ТЗ §22 «визуальная схема»): where it is
 * accepted, the jump server the profile goes through (one hop, the profile's
 * ProxyJump), the SSH server and where it ends up.
 */
export function tunnelRoute(
  tunnel: Pick<TunnelProfile, 'kind' | 'bindHost' | 'bindPort' | 'targetHost' | 'targetPort'>,
  server: SshProfile | undefined,
  jump: SshProfile | undefined,
): RouteNode[] {
  const here = (detail: string): RouteNode => ({ role: 'here', title: t('tun.node.here'), detail });
  const srv = (detail: string): RouteNode => ({
    role: 'server',
    title: server?.name ?? t('tun.node.server'),
    detail,
  });
  const hop: RouteNode[] = jump
    ? [{ role: 'jump', title: jump.name || t('tun.node.jump'), detail: hostOf(jump) }]
    : [];
  const target = (detail: string): RouteNode => ({
    role: 'target',
    title: t('tun.node.target'),
    detail,
  });
  const bind = addr(tunnel.bindHost, tunnel.bindPort);
  switch (tunnel.kind) {
    case 'local':
      return [
        here(t('tun.node.listen', { addr: bind })),
        ...hop,
        srv(hostOf(server)),
        target(addr(tunnel.targetHost, tunnel.targetPort)),
      ];
    case 'remote':
      // Accepted on the server, carried back over SSH, delivered from here.
      return [
        srv(`${hostOf(server)} · ${t('tun.node.listen', { addr: bind })}`),
        ...hop,
        here(''),
        target(addr(tunnel.targetHost, tunnel.targetPort)),
      ];
    case 'dynamic':
      return [
        here(t('tun.node.socks', { addr: bind })),
        ...hop,
        srv(hostOf(server)),
        target(t('tun.node.anywhere')),
      ];
  }
}

const ANY = new Set(['0.0.0.0', '::', '*', '']);
const LOOPBACK = (h: string) => h === 'localhost' || h === '::1' || /^127\./.test(h);

/** Whether two listen addresses on one machine take the same port. */
function sameListener(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (x === y || ANY.has(x) || ANY.has(y)) return true;
  return LOOPBACK(x) && LOOPBACK(y) && (x === 'localhost' || y === 'localhost');
}

/**
 * Another saved tunnel that listens on the same port on the same machine
 * (this computer for local/SOCKS, the server for remote). Port 0 (the
 * server picks) never collides.
 */
export function portConflict(
  v: Pick<TunnelInput, 'kind' | 'profileId' | 'bindHost' | 'bindPort'>,
  tunnels: readonly TunnelProfile[],
  selfId: string | null,
): TunnelProfile | null {
  if (!v.bindPort) return null;
  const onServer = v.kind === 'remote';
  return (
    tunnels.find(
      (o) =>
        o.id !== selfId &&
        o.bindPort === v.bindPort &&
        (o.kind === 'remote') === onServer &&
        (!onServer || o.profileId === v.profileId) &&
        sameListener(o.bindHost, v.bindHost),
    ) ?? null
  );
}

/** How long a tunnel has been up, coarse: «42 с», «3 мин 5 с», «2 ч 4 мин», «1 д 3 ч». */
export function formatUptime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return t('tun.time.s', { s });
  const m = Math.floor(s / 60);
  if (m < 60) return t('tun.time.ms', { m, s: s % 60 });
  const h = Math.floor(m / 60);
  if (h < 24) return t('tun.time.hm', { h, m: m % 60 });
  return t('tun.time.dh', { d: Math.floor(h / 24), h: h % 24 });
}
