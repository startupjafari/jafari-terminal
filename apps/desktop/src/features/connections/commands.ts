import { useMemo } from 'react';
import type {
  ConnectionGroup,
  SessionState,
  SshProfile,
  TunnelProfile,
} from '@jafari-terminal/shared-types';

import { confirmDestructive } from '../../app/confirm';
import type { CtxItem } from '../../app/contextMenu';
import { api, type Credentials } from '../../ipc/api';
import { describeError, toIpcError } from '../../ipc/errors';
import { useGroups } from '../../stores/groups';
import { useLayout } from '../../stores/layout';
import { toInput, useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import { toast } from '../../stores/toasts';
import { useTunnels } from '../../stores/tunnels';
import { useUi } from '../../stores/ui';
import { openSftpTab } from '../files/openSftp';
import { refusePersonalServers } from '../team/personal';
import { editGroup, editProfile, editTunnel, unlockVault } from './editors';

/**
 * Commands on servers, groups and tunnels, and their context menus: one set
 * for the sidebar, the servers table, the inspector and the tunnels view.
 */

const fail = (e: unknown) => toast.error(describeError(e));

// ---- Servers.

/** A new terminal tab connected to the server. */
export async function connectServer(id: string) {
  useUi.getState().setView('terminals');
  await useLayout.getState().newTab({ type: 'ssh', profileId: id });
}

/** SFTP in a tab: over a live session to the server, or after connecting. */
export function openServerSftp(id: string) {
  return openSftpTab({ profileId: id }).catch(fail);
}

async function setFavorite(p: SshProfile, favorite: boolean) {
  try {
    await api.profileSetFavorite(p.id, favorite);
  } catch (e) {
    fail(e);
  }
}

async function forgetPassword(p: SshProfile) {
  try {
    await api.profileForgetPassword(p.id);
    toast.success('Сохранённый пароль удалён');
  } catch (e) {
    // The password lives in the locked vault: unlock it, then forget.
    if (toIpcError(e).code === 'secrets.vault_locked') unlockVault(() => void forgetPassword(p));
    else fail(e);
  }
}

/** Moves servers into a group (`null`: out of any group); the ones already there stay. */
export async function moveServers(ids: readonly string[], groupId: string | null) {
  const profiles = useProfiles.getState().profiles;
  const moving = profiles.filter((p) => ids.includes(p.id) && p.groupId !== groupId);
  try {
    for (const p of moving) await useProfiles.getState().update(p.id, { ...toInput(p), groupId });
  } catch (e) {
    fail(e);
  }
}

/** A new profile with the same settings (the saved password is not copied). */
async function duplicate(p: SshProfile) {
  try {
    const copy = await useProfiles
      .getState()
      .create({ ...toInput(p), name: `${p.name} (копия)`.slice(0, 100) });
    toast.success(`Создана копия «${copy.name}»`);
  } catch (e) {
    fail(e);
  }
}

/** Deletes servers after one confirmation. */
export async function removeServers(list: readonly SshProfile[]) {
  if (list.length === 0) return;
  const one = list.length === 1 ? list[0]! : null;
  const ok = await confirmDestructive({
    title: one ? `Удалить сервер «${one.name}»?` : `Удалить серверы (${list.length})?`,
    message: one
      ? 'Профиль и его сохранённый пароль будут удалены. Доверенные ключи хоста останутся в Known hosts.'
      : 'Профили и их сохранённые пароли будут удалены. Доверенные ключи хостов останутся в Known hosts.',
    action: 'Удалить',
  }).catch((e: unknown) => {
    fail(e);
    return false;
  });
  if (!ok) return;
  try {
    for (const p of list) await useProfiles.getState().remove(p.id);
    toast.success(one ? `Сервер «${one.name}» удалён` : `Удалено серверов: ${list.length}`);
  } catch (e) {
    fail(e);
  }
}

function groupChoices(
  selected: readonly SshProfile[],
  groups: readonly ConnectionGroup[],
): CtxItem {
  const all = (groupId: string | null) => selected.every((p) => p.groupId === groupId);
  return (
    groups.length > 0 && {
      label: 'Переместить в группу',
      items: [
        {
          label: 'Без группы',
          checked: selected.every((p) => !groups.some((g) => g.id === p.groupId)),
          action: () =>
            moveServers(
              selected.map((p) => p.id),
              null,
            ),
        },
        ...groups.map((g) => ({
          label: g.name,
          checked: all(g.id),
          action: () =>
            moveServers(
              selected.map((p) => p.id),
              g.id,
            ),
        })),
      ],
    }
  );
}

/** The menu of one server: connect first, the destructive command last. */
export function serverMenu(p: SshProfile): CtxItem[] {
  const groups = useGroups.getState().groups;
  return [
    { label: 'Подключить', action: () => connectServer(p.id) },
    { label: 'Открыть SFTP', action: () => openServerSftp(p.id) },
    'separator',
    { label: 'Изменить…', action: () => editProfile(p) },
    { label: 'Дублировать', action: () => duplicate(p) },
    {
      label: p.favorite ? 'Убрать из избранного' : 'В избранное',
      action: () => setFavorite(p, !p.favorite),
    },
    groupChoices([p], groups),
    p.passwordSaved && { label: 'Забыть пароль', action: () => forgetPassword(p) },
    'separator',
    { label: 'Удалить', action: () => removeServers([p]) },
  ];
}

/** The menu of a selection: one server gets its own menu, several the common commands. */
export function serversMenu(list: readonly SshProfile[]): CtxItem[] {
  if (list.length === 0) return [];
  if (list.length === 1) return serverMenu(list[0]!);
  return [
    {
      label: `Подключить (${list.length})`,
      action: async () => {
        for (const p of list) await connectServer(p.id);
      },
    },
    'separator',
    groupChoices(list, useGroups.getState().groups),
    'separator',
    { label: `Удалить (${list.length})`, action: () => removeServers(list) },
  ];
}

/** The most telling state among a server's sessions (connected wins). */
export function serverSessionStates(
  sessions: Record<string, { kind: { type: string; profileId?: string }; state: SessionState }>,
): Record<string, SessionState> {
  const rank: Record<SessionState, number> = {
    connected: 6,
    connecting: 5,
    reconnecting: 5,
    idle: 4,
    error: 3,
    disconnected: 2,
    closing: 1,
  };
  const out: Record<string, SessionState> = {};
  for (const s of Object.values(sessions)) {
    const pid = s.kind.type === 'ssh' ? s.kind.profileId : undefined;
    if (!pid) continue;
    const prev = out[pid];
    if (!prev || rank[s.state] > rank[prev]) out[pid] = s.state;
  }
  return out;
}

/** `serverSessionStates` of the live session store. */
export function useServerSessionStates(): Record<string, SessionState> {
  const sessions = useSessions((s) => s.sessions);
  return useMemo(() => serverSessionStates(sessions), [sessions]);
}

// ---- Groups.

export async function removeGroup(g: ConnectionGroup) {
  const ok = await confirmDestructive({
    title: `Удалить группу «${g.name}»?`,
    message: 'Серверы группы останутся — без группы. Это действие нельзя отменить.',
    action: 'Удалить',
  }).catch((e: unknown) => {
    fail(e);
    return false;
  });
  if (!ok) return;
  try {
    await useGroups.getState().remove(g.id);
    toast.success(`Группа «${g.name}» удалена`);
  } catch (e) {
    fail(e);
  }
}

/** Puts group `id` at position `to` (0-based, in the order after it is taken out). */
export async function reorderGroup(id: string, to: number) {
  const ids = useGroups.getState().groups.map((g) => g.id);
  const from = ids.indexOf(id);
  if (from < 0) return;
  ids.splice(from, 1);
  const at = Math.max(0, Math.min(ids.length, to));
  ids.splice(at, 0, id);
  if (ids.indexOf(id) === from) return;
  try {
    useGroups.setState({ groups: await api.groupsReorder(ids) });
  } catch (e) {
    fail(e);
  }
}

/** The menu of a group; moving up/down is the keyboard's way to reorder (drag elsewhere). */
export function groupMenu(g: ConnectionGroup, open?: () => void): CtxItem[] {
  const groups = useGroups.getState().groups;
  const i = groups.findIndex((x) => x.id === g.id);
  return [
    open && { label: 'Открыть', action: open },
    { label: 'Добавить сервер…', action: () => editProfile('new', g.id) },
    'separator',
    { label: 'Изменить…', action: () => editGroup(g) },
    i > 0 && { label: 'Переместить выше', action: () => reorderGroup(g.id, i - 1) },
    i >= 0 &&
      i < groups.length - 1 && {
        label: 'Переместить ниже',
        action: () => reorderGroup(g.id, i + 1),
      },
    { label: 'Новая группа…', action: () => editGroup('new') },
    'separator',
    { label: 'Удалить', action: () => removeGroup(g) },
  ];
}

// ---- Tunnels.

/** Running or getting there: stop is offered, editing is not. */
export function tunnelActive(id: string): boolean {
  const state = useTunnels.getState().statuses[id]?.state ?? 'stopped';
  return state !== 'stopped' && state !== 'error';
}

export async function startTunnel(t: TunnelProfile, credentials: Credentials | null = null) {
  // A tunnel connects a personal server: off while the team space forbids them.
  if (refusePersonalServers()) return;
  try {
    await api.tunnelStart(t.id, credentials);
  } catch (e) {
    fail(e);
  }
}

export function stopTunnel(t: TunnelProfile) {
  return api.tunnelStop(t.id).catch(fail);
}

/** Deletes tunnels after one confirmation (running ones stop first, in the core). */
export async function removeTunnels(list: readonly TunnelProfile[]) {
  if (list.length === 0) return;
  const one = list.length === 1 ? list[0]! : null;
  const ok = await confirmDestructive({
    title: one ? `Удалить туннель «${one.name}»?` : `Удалить туннели (${list.length})?`,
    message: one ? 'Туннель будет остановлен и удалён.' : 'Туннели будут остановлены и удалены.',
    action: 'Удалить',
  }).catch((e: unknown) => {
    fail(e);
    return false;
  });
  if (!ok) return;
  for (const t of list) await api.tunnelDelete(t.id).catch(fail);
}

export function removeTunnel(t: TunnelProfile) {
  return removeTunnels([t]);
}

export function tunnelMenu(t: TunnelProfile): CtxItem[] {
  const active = tunnelActive(t.id);
  return [
    active
      ? { label: 'Остановить', action: () => stopTunnel(t) }
      : { label: 'Запустить', action: () => startTunnel(t) },
    'separator',
    !active && { label: 'Изменить…', action: () => editTunnel(t) },
    'separator',
    { label: 'Удалить', action: () => removeTunnel(t) },
  ];
}

/** The menu of a selection of tunnels: one gets its own menu. */
export function tunnelsMenu(list: readonly TunnelProfile[]): CtxItem[] {
  if (list.length === 0) return [];
  if (list.length === 1) return tunnelMenu(list[0]!);
  const stopped = list.filter((t) => !tunnelActive(t.id));
  const running = list.filter((t) => tunnelActive(t.id));
  return [
    stopped.length > 0 && {
      label: `Запустить (${stopped.length})`,
      action: () => Promise.all(stopped.map((t) => startTunnel(t))),
    },
    running.length > 0 && {
      label: `Остановить (${running.length})`,
      action: () => Promise.all(running.map((t) => stopTunnel(t))),
    },
    'separator',
    { label: `Удалить (${list.length})`, action: () => removeTunnels(list) },
  ];
}
