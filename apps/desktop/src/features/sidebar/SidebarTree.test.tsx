import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { CtxItem } from '../../app/contextMenu';
import { menuLabels, resetMenus } from '../../test/nativeMenu';
import { fakeDataTransfer, group, profile, tunnel } from './fixtures';
import { SidebarTree, type SelectHow } from './SidebarTree';
import { buildTree, type SidebarRow } from './tree';

vi.mock('@tauri-apps/api/menu', () => import('../../test/nativeMenu'));

const PROFILES = [
  profile({ id: 'web', groupId: 'prod' }),
  profile({ id: 'db', groupId: 'prod' }),
  profile({ id: 'stage', groupId: 'dev' }),
  profile({ id: 'laptop' }),
];
const GROUPS = [group({ id: 'prod', name: 'Production' }), group({ id: 'dev', name: 'Dev' })];

/** The tree with its own selection and folders, the callbacks spied. */
function setup(closedAtStart: string[] = []) {
  const spies = {
    onSelect: vi.fn<(row: SidebarRow, how: SelectHow) => void>(),
    onActivate: vi.fn<(row: SidebarRow) => void>(),
    onToggle: vi.fn<(row: SidebarRow, expanded: boolean) => void>(),
    onDelete: vi.fn<(row: SidebarRow) => void>(),
    onMoveServers: vi.fn<(ids: string[], groupId: string | null) => void>(),
    onMoveGroup: vi.fn<(id: string, target: string, place: 'before' | 'after') => void>(),
    menu: vi.fn<(row: SidebarRow | null) => readonly CtxItem[]>((row) => [
      { label: row ? `Меню ${row.label}` : 'Меню пустого места', action: () => {} },
    ]),
  };
  function Harness() {
    const [selected, setSelected] = useState<string | null>(null);
    const [closed, setClosed] = useState(() => new Set(closedAtStart));
    const rows = buildTree({
      profiles: PROFILES,
      groups: GROUPS,
      tunnels: [tunnel({ id: 'pg', name: 'Postgres' })],
      recent: [],
      sessionStates: { db: 'connected' },
      tunnelStates: {},
      collapsed: closed,
      filter: '',
    });
    return (
      <SidebarTree
        label="Серверы и туннели"
        rows={rows}
        selected={selected}
        current="nav:terminals"
        menu={spies.menu}
        onActivate={spies.onActivate}
        onDelete={spies.onDelete}
        onMoveServers={spies.onMoveServers}
        onMoveGroup={spies.onMoveGroup}
        onSelect={(row, how) => {
          spies.onSelect(row, how);
          setSelected(row.key);
        }}
        onToggle={(row, expanded) => {
          spies.onToggle(row, expanded);
          setClosed((old) => {
            const next = new Set(old);
            if (expanded) next.delete(row.key);
            else next.add(row.key);
            return next;
          });
        }}
      />
    );
  }
  render(<Harness />);
  const tree = screen.getByRole('tree', { name: 'Серверы и туннели' });
  const item = (name: string) => within(tree).getAllByRole('treeitem', { name })[0]!;
  const selectedName = () =>
    within(tree)
      .getAllByRole('treeitem')
      .find((el) => el.getAttribute('aria-selected') === 'true')
      ?.getAttribute('aria-label');
  const press = (key: string, extra: object = {}) => fireEvent.keyDown(tree, { key, ...extra });
  return { tree, item, selectedName, press, ...spies };
}

describe('SidebarTree', () => {
  it('renders a tree: levels, folders, the current place, state dots', () => {
    const { tree, item } = setup(['group:dev']);
    expect(tree).toHaveAttribute('tabindex', '0');
    expect(item('Терминалы')).toHaveAttribute('aria-current', 'page');
    expect(item('Группы')).toHaveAttribute('aria-level', '1');
    expect(item('Production')).toHaveAttribute('aria-expanded', 'true');
    expect(item('Production')).toHaveAttribute('aria-level', '2');
    expect(item('Dev')).toHaveAttribute('aria-expanded', 'false');
    expect(item('db')).toHaveAttribute('aria-level', '3');
    expect(item('db')).toHaveAttribute('aria-description', 'подключён');
    expect(item('laptop')).toHaveAttribute('aria-level', '2');
    expect(within(tree).queryByRole('treeitem', { name: 'stage' })).toBeNull();
    // Rows are one list row high (32 px compact, density token).
    expect(item('db').className).toContain('h-(--h-sidebar-row)');
  });

  it('moves with the arrows, opens and closes folders with → and ←', () => {
    const { tree, press, selectedName, onToggle, onSelect } = setup(['group:dev']);
    act(() => tree.focus());
    // Tabbing in lands on the current place.
    expect(selectedName()).toBe('Терминалы');
    press('ArrowDown');
    expect(selectedName()).toBe('Все серверы');
    expect(onSelect).toHaveBeenLastCalledWith(
      expect.objectContaining({ key: 'nav:servers' }),
      'move',
    );
    press('ArrowDown');
    expect(selectedName()).toBe('Автоматизация');
    press('ArrowDown');
    press('ArrowDown');
    expect(selectedName()).toBe('Production');
    // ← closes an open folder, → opens it, → again steps into it.
    press('ArrowLeft');
    expect(onToggle).toHaveBeenLastCalledWith(
      expect.objectContaining({ key: 'group:prod' }),
      false,
    );
    press('ArrowRight');
    expect(onToggle).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'group:prod' }), true);
    press('ArrowRight');
    expect(selectedName()).toBe('db');
    // ← on a server steps out to its folder.
    press('ArrowLeft');
    expect(selectedName()).toBe('Production');
    press('End');
    expect(selectedName()).toBe('Недавние');
    press('Home');
    expect(selectedName()).toBe('Терминалы');
  });

  it('finds a row by typing its name: more letters narrow', () => {
    const { tree, press, selectedName } = setup();
    act(() => tree.focus());
    press('p');
    expect(selectedName()).toBe('Production');
    press('o');
    expect(selectedName()).toBe('Postgres');
  });

  it('cycles with the same letter; Enter activates, Delete removes', () => {
    const { tree, press, selectedName, onActivate, onDelete } = setup();
    act(() => tree.focus());
    press('d');
    expect(selectedName()).toBe('db');
    press('d');
    expect(selectedName()).toBe('Dev');
    press('Enter');
    expect(onActivate).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'group:dev' }));
    press('Delete');
    expect(onDelete).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'group:dev' }));
  });

  it('selects on click, connects or opens a folder on double click', () => {
    const { item, onSelect, onActivate, onToggle } = setup();
    fireEvent.click(item('web'));
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'srv:web' }), 'click');
    fireEvent.doubleClick(item('web'));
    expect(onActivate).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'srv:web' }));
    fireEvent.doubleClick(item('Dev'));
    expect(onToggle).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'group:dev' }), false);
    expect(onActivate).toHaveBeenCalledTimes(1);
  });

  it('drags servers onto a group, or onto Группы to take them out of one', () => {
    const { item, onMoveServers } = setup();
    const dt = fakeDataTransfer();
    fireEvent.dragStart(item('db'), { dataTransfer: dt });
    const over = fireEvent.dragOver(item('Dev'), { dataTransfer: dt });
    // A drop target says so (preventDefault) and shows it.
    expect(over).toBe(false);
    expect(item('Dev')).toHaveAttribute('data-drop', 'into');
    fireEvent.drop(item('Dev'), { dataTransfer: dt });
    expect(onMoveServers).toHaveBeenLastCalledWith(['db'], 'dev');
    expect(item('Dev')).not.toHaveAttribute('data-drop');

    fireEvent.drop(item('Группы'), { dataTransfer: dt });
    expect(onMoveServers).toHaveBeenLastCalledWith(['db'], null);
    // Onto a server: into that server's folder.
    fireEvent.drop(item('stage'), { dataTransfer: dt });
    expect(onMoveServers).toHaveBeenLastCalledWith(['db'], 'dev');
    // Tunnels and the places take no servers.
    expect(fireEvent.dragOver(item('Postgres'), { dataTransfer: dt })).toBe(true);
    fireEvent.drop(item('Туннели'), { dataTransfer: dt });
    expect(onMoveServers).toHaveBeenCalledTimes(3);
  });

  it('drags a group before or after another to reorder', () => {
    const { item, onMoveGroup, onMoveServers } = setup();
    const dt = fakeDataTransfer();
    // jsdom has no DragEvent (no clientY) and no layout (rows are 0 px at y = 0).
    const at = (type: 'dragOver' | 'drop', el: HTMLElement, clientY: number) => {
      const ev = createEvent[type](el, { dataTransfer: dt });
      Object.defineProperty(ev, 'clientY', { value: clientY });
      return fireEvent(el, ev);
    };
    fireEvent.dragStart(item('Dev'), { dataTransfer: dt });
    at('dragOver', item('Production'), -1);
    expect(item('Production')).toHaveAttribute('data-drop', 'before');
    at('drop', item('Production'), -1);
    expect(onMoveGroup).toHaveBeenLastCalledWith('dev', 'prod', 'before');
    at('drop', item('Production'), 5);
    expect(onMoveGroup).toHaveBeenLastCalledWith('dev', 'prod', 'after');
    // Not onto a server.
    expect(fireEvent.dragOver(item('web'), { dataTransfer: dt })).toBe(true);
    expect(onMoveServers).not.toHaveBeenCalled();
  });

  it('opens a row menu on right click and Shift+F10, the space menu elsewhere', async () => {
    resetMenus();
    const { tree, item, press, menu, selectedName } = setup();
    fireEvent.contextMenu(item('Production'));
    expect(menu).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'group:prod' }));
    await waitFor(() => expect(menuLabels()).toEqual(['Меню Production']));
    fireEvent.contextMenu(tree);
    expect(menu).toHaveBeenLastCalledWith(null);
    // The right-clicked row became the selection: Shift+F10 opens its menu.
    expect(selectedName()).toBe('Production');
    act(() => tree.focus());
    press('F10', { shiftKey: true });
    expect(menu).toHaveBeenLastCalledWith(expect.objectContaining({ key: 'group:prod' }));
  });
});
