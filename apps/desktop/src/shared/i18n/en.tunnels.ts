import type { tunnelsRu } from './ru.tunnels';

export const tunnelsEn: Record<keyof typeof tunnelsRu, string> = {
  'tun.route': 'Tunnel route',
  'tun.node.here': 'This computer',
  'tun.node.jump': 'Jump server',
  'tun.node.server': 'SSH server',
  'tun.node.target': 'Target',
  'tun.node.anywhere': 'any address',
  'tun.node.socks': 'SOCKS5 {addr}',
  'tun.node.listen': 'listens on {addr}',
  'tun.node.auto': 'auto',
  'tun.edge.ssh': 'SSH',
  'tun.uptime': 'up {time}',
  'tun.reconnects': 'reconnects: {n}',
  'tun.time.s': '{s} s',
  'tun.time.ms': '{m} min {s} s',
  'tun.time.hm': '{h} h {m} min',
  'tun.time.dh': '{d} d {h} h',
  'tun.conflict.local':
    'Port {port} on this computer is already used by the tunnel “{name}”: they cannot run at the same time',
  'tun.conflict.remote':
    'Port {port} on this server is already used by the tunnel “{name}”: they cannot run at the same time',
};
