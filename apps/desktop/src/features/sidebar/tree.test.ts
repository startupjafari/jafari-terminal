import { describe, expect, it } from 'vitest';

import { recentConnections } from '../connections/history';
import { group, historyEntry, profile, tunnel } from './fixtures';
import { buildTree, dropGroupFor, type SidebarRow, type TreeInput } from './tree';

const base = (over: Partial<TreeInput> = {}): TreeInput => ({
  profiles: [
    profile({ id: 'web', groupId: 'prod', favorite: true }),
    profile({ id: 'db', groupId: 'prod' }),
    profile({ id: 'stage', groupId: 'dev' }),
    profile({ id: 'laptop' }),
  ],
  groups: [group({ id: 'prod', name: 'Production' }), group({ id: 'dev', name: 'Dev' })],
  tunnels: [tunnel({ id: 'pg', name: 'Postgres', targetHost: 'pg.internal.example' })],
  recent: [],
  sessionStates: {},
  tunnelStates: {},
  collapsed: new Set(),
  filter: '',
  ...over,
});

/** One line per row: indented by level, `▾`/`▸` for open/closed folders. */
const outline = (rows: SidebarRow[]) =>
  rows.map(
    (r) =>
      `${'  '.repeat(r.level - 1)}${r.expandable ? (r.expanded ? '▾ ' : '▸ ') : ''}${r.label}${
        r.count !== undefined ? ` (${r.count})` : ''
      }`,
  );

describe('sidebar tree', () => {
  it('lists places, favourites, groups with their servers, tunnels and recent', () => {
    const rows = buildTree(base());
    expect(outline(rows)).toEqual([
      'Терминалы',
      'Все серверы (4)',
      'Автоматизация',
      '▾ Избранное',
      '  web',
      '▾ Группы',
      '  ▾ Production (2)',
      '    db',
      '    web',
      '  ▾ Dev (1)',
      '    stage',
      '  laptop',
      '▾ Туннели',
      '  Postgres',
      '▾ Недавние',
    ]);
    // A favourite is listed twice, under two keys.
    expect(rows.filter((r) => r.label === 'web').map((r) => r.key)).toEqual(['fav:web', 'srv:web']);
    // aria-posinset / aria-setsize among the visible siblings.
    const prod = rows.find((r) => r.key === 'group:prod')!;
    expect([prod.pos, prod.size, prod.parent]).toEqual([1, 3, 'sec:groups']);
  });

  it('keeps folders and sections closed', () => {
    const rows = buildTree(base({ collapsed: new Set(['group:prod', 'sec:tunnels']) }));
    expect(outline(rows)).toContain('  ▸ Production (2)');
    expect(rows.some((r) => r.key === 'srv:db')).toBe(false);
    expect(outline(rows)).toContain('▸ Туннели');
    expect(rows.some((r) => r.key === 'tun:pg')).toBe(false);
  });

  it('calls the section «Серверы» while there are no groups', () => {
    const rows = buildTree(base({ groups: [] }));
    const section = rows.find((r) => r.key === 'sec:groups')!;
    expect(section.label).toBe('Серверы');
    expect(rows.filter((r) => r.parent === 'sec:groups').map((r) => r.label)).toEqual([
      'db',
      'laptop',
      'stage',
      'web',
    ]);
  });

  it('filters servers and tunnels live, opening what matches', () => {
    const collapsed = new Set(['group:prod', 'sec:favorites']);
    expect(outline(buildTree(base({ filter: 'DB', collapsed })))).toEqual([
      '▾ Группы',
      '  ▾ Production (2)',
      '    db',
    ]);
    // By address, and a group's name brings all its servers.
    expect(outline(buildTree(base({ filter: 'stage.example' })))).toEqual([
      '▾ Группы',
      '  ▾ Dev (1)',
      '    stage',
    ]);
    expect(outline(buildTree(base({ filter: 'product' })))).toEqual([
      '▾ Группы',
      '  ▾ Production (2)',
      '    db',
      '    web',
    ]);
    expect(outline(buildTree(base({ filter: 'postgres' })))).toEqual(['▾ Туннели', '  Postgres']);
    expect(buildTree(base({ filter: 'nothing-like-this' }))).toEqual([]);
  });

  it('shows session and tunnel state dots', () => {
    const rows = buildTree(
      base({ sessionStates: { db: 'connected' }, tunnelStates: { pg: 'error' } }),
    );
    expect(rows.find((r) => r.key === 'srv:db')?.status).toEqual({
      tone: 'ok',
      text: 'подключён',
    });
    expect(rows.find((r) => r.key === 'srv:web')?.status).toBeUndefined();
    expect(rows.find((r) => r.key === 'tun:pg')?.status?.tone).toBe('error');
  });

  it('lists the last five servers connected to, once each', () => {
    const profiles = base().profiles;
    const recent = recentConnections(
      [
        historyEntry({ id: '1', profileId: 'web', startedAt: 10 }),
        historyEntry({ id: '2', profileId: 'db', startedAt: 30 }),
        historyEntry({ id: '3', profileId: 'web', startedAt: 20 }),
        historyEntry({ id: '4', profileId: 'gone', startedAt: 40 }),
        historyEntry({ id: '5', profileId: null, startedAt: 50 }),
      ],
      profiles,
    );
    expect(recent.map((r) => r.profile.id)).toEqual(['db', 'web']);
    const rows = buildTree(base({ recent }));
    expect(rows.filter((r) => r.parent === 'sec:recent').map((r) => r.key)).toEqual([
      'rec:db',
      'rec:web',
    ]);
  });

  it('knows where dropped servers go', () => {
    const rows = buildTree(base());
    const at = (key: string) => dropGroupFor(rows.find((r) => r.key === key)!);
    expect(at('group:dev')).toBe('dev');
    expect(at('srv:db')).toBe('prod'); // a server stands for its folder
    expect(at('srv:laptop')).toBeNull(); // outside the folders
    expect(at('sec:groups')).toBeNull();
    expect(at('fav:web')).toBeUndefined();
    expect(at('sec:tunnels')).toBeUndefined();
    expect(at('tun:pg')).toBeUndefined();
  });
});
