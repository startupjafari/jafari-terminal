/** Stage 4b: tunnels (Russian, the source catalog). */
export const tunnelsRu = {
  'tun.route': 'Маршрут туннеля',
  'tun.node.here': 'Этот компьютер',
  'tun.node.jump': 'Промежуточный сервер',
  'tun.node.server': 'SSH-сервер',
  'tun.node.target': 'Цель',
  'tun.node.anywhere': 'любой адрес',
  'tun.node.socks': 'SOCKS5 {addr}',
  'tun.node.listen': 'слушает {addr}',
  'tun.node.auto': 'авто',
  'tun.edge.ssh': 'SSH',
  'tun.uptime': 'работает {time}',
  'tun.reconnects': 'переподключений: {n}',
  'tun.time.s': '{s} с',
  'tun.time.ms': '{m} мин {s} с',
  'tun.time.hm': '{h} ч {m} мин',
  'tun.time.dh': '{d} д {h} ч',
  'tun.conflict.local':
    'Порт {port} на этом компьютере уже занимает туннель «{name}»: запущенными одновременно они не уживутся',
  'tun.conflict.remote':
    'Порт {port} на этом сервере уже занимает туннель «{name}»: запущенными одновременно они не уживутся',
} as const;
