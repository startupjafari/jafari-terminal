import { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeftRight,
  Command,
  History,
  LayoutPanelLeft,
  Server,
  TextCursorInput,
} from 'lucide-react';
import type { HistoryEntry, Workspace } from '@jafari-terminal/shared-types';

import { runAction } from '../../app/actions';
import { formatChord, isMac } from '../../app/platform';
import { ACTIONS, chordLabel, useBindings, type ActionDef } from '../../app/shortcuts';
import { api } from '../../ipc/api';
import { describeError } from '../../ipc/errors';
import { useLayout } from '../../stores/layout';
import { useProfiles } from '../../stores/profiles';
import { useSnippets } from '../../stores/snippets';
import { toast } from '../../stores/toasts';
import { useTunnels } from '../../stores/tunnels';
import { useUi } from '../../stores/ui';
import { startSnippet } from '../snippets/run';
// ── teams ──
import { t } from '../../shared/i18n';
import { inTeam, personalServersBlocked, useTeam } from '../../stores/team';
import { connectTeamServer } from '../team/connect';
import { teamAddress } from '../team/ids';
import { openTeamSignIn } from '../team/ui';
// ── end teams ──
import { usePaletteMode, type PaletteMode } from './mode';
import { QuickPick, type PickItem } from './QuickPick';

const fail = (e: unknown) => toast.error(describeError(e));

export function connectProfile(profileId: string) {
  useUi.getState().setView('terminals');
  void useLayout.getState().newTab({ type: 'ssh', profileId });
}

/** What a narrowed palette shows (File → Подключиться…, Открыть workspace…). */
const MODES: Record<
  Exclude<PaletteMode, 'all'>,
  { label: string; placeholder: string; empty: string; groups: string[] }
> = {
  connect: {
    label: 'Подключиться к серверу',
    placeholder: 'Сервер: имя, хост или пользователь…',
    empty: 'Нет таких серверов — добавьте их в боковой панели («Все серверы» → «Добавить сервер…»)',
    groups: ['Недавние', 'Серверы'],
  },
  workspaces: {
    label: 'Открыть workspace',
    placeholder: 'Название workspace…',
    empty: 'Нет сохранённых workspaces',
    groups: ['Workspaces'],
  },
};

/**
 * The registry's actions grouped: the groups in the order they first appear,
 * the registry's order inside each. The registry itself is not reordered (its
 * order decides which action keeps a chord on a conflict), so a group whose
 * actions are spread over it would otherwise get a heading for every run.
 */
export function actionsByGroup(actions: readonly ActionDef[]): ActionDef[] {
  const rank = new Map<string, number>();
  for (const a of actions) if (!rank.has(a.group)) rank.set(a.group, rank.size);
  // Array.prototype.sort is stable.
  return [...actions].sort((x, y) => rank.get(x.group)! - rank.get(y.group)!);
}

/** Ctrl+Shift+P / ⇧⌘P: every action, server, snippet, tunnel and workspace in one list. */
export function CommandPalette() {
  const open = useUi((s) => s.palette);
  const setOpen = useUi((s) => s.setPalette);
  const mode = usePaletteMode((s) => s.mode);
  const profiles = useProfiles((s) => s.profiles);
  const snippets = useSnippets((s) => s.snippets);
  const { tunnels, statuses } = useTunnels();
  const [recent, setRecent] = useState<HistoryEntry[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  // Rows show the current bindings; rebuilt when they change.
  const bindings = useBindings();
  // ── teams ──
  const teamStatus = useTeam((s) => s.status);
  const teamServers = useTeam((s) => s.catalog?.servers);
  // ── end teams ──

  useEffect(() => {
    if (!open) return;
    useSnippets.getState().load().catch(fail);
    useTunnels.getState().load().catch(fail);
    api.historyList(30).then(setRecent, fail);
    api.workspacesList().then(setWorkspaces, fail);
  }, [open]);

  const items = useMemo<PickItem[]>(() => {
    const out: PickItem[] = [];
    const seen = new Set<string>();
    // ── teams: the space may forbid personal servers (enforced by the UI) ──
    const personalOff = personalServersBlocked(teamStatus);
    // ── end teams ──
    for (const h of personalOff ? [] : recent) {
      if (!h.profileId || seen.has(h.profileId) || !profiles.some((p) => p.id === h.profileId))
        continue;
      seen.add(h.profileId);
      const pid = h.profileId;
      out.push({
        id: `recent:${pid}`,
        label: `Недавнее: ${h.profileName}`,
        detail: `${h.username}@${h.host}:${h.port}`,
        group: 'Недавние',
        keywords: 'recent reconnect',
        icon: <History className="size-(--icon)" />,
        run: () => connectProfile(pid),
      });
      if (seen.size >= 5) break;
    }
    for (const a of actionsByGroup(ACTIONS)) {
      if (a.id === 'palette') continue;
      out.push({
        id: `action:${a.id}`,
        label: a.label,
        group: a.group,
        hint: chordLabel(a.id),
        keywords: a.keywords,
        icon: <Command className="size-(--icon)" />,
        run: () => void runAction(a.action),
      });
    }
    // ── teams: the one quiet way in for the personal mode; the team's servers in team mode ──
    if (!inTeam(teamStatus))
      out.push({
        id: 'team:signIn',
        label: t('team.signIn.palette'),
        group: t('team.title'),
        keywords: 'team sign in login account команда аккаунт вход',
        icon: <Command className="size-(--icon)" />,
        run: openTeamSignIn,
      });
    else
      out.push({
        id: 'team:open',
        label: `Открыть раздел «${t('team.title')}»`,
        group: t('team.title'),
        keywords: 'open section team servers',
        icon: <Command className="size-(--icon)" />,
        run: () => useUi.getState().setView('team'),
      });
    for (const srv of teamServers ?? []) {
      out.push({
        id: `team:${srv.id}`,
        label: `Подключиться: ${srv.name}`,
        detail: `${t('team.title')} · ${teamAddress(srv)}`,
        group: 'Серверы',
        keywords: 'connect ssh server team команда',
        icon: <Server className="size-(--icon)" />,
        run: () => void connectTeamServer(srv),
      });
    }
    // ── end teams ──
    for (const p of personalOff ? [] : profiles) {
      out.push({
        id: `ssh:${p.id}`,
        label: `Подключиться: ${p.name}`,
        detail: `${p.username}@${p.host}${p.port === 22 ? '' : `:${p.port}`}`,
        group: 'Серверы',
        keywords: 'connect ssh server',
        icon: <Server className="size-(--icon)" />,
        run: () => connectProfile(p.id),
      });
    }
    for (const s of snippets) {
      out.push({
        id: `snippet:${s.id}`,
        label: `Сниппет: ${s.name}`,
        detail: s.command.split('\n')[0],
        group: 'Сниппеты',
        keywords: `snippet ${s.tags.join(' ')}`,
        icon: <TextCursorInput className="size-(--icon)" />,
        run: (alt) => startSnippet(s, alt),
      });
    }
    for (const t of tunnels) {
      const state = statuses[t.id]?.state ?? 'stopped';
      const on = state !== 'stopped' && state !== 'error';
      out.push({
        id: `tunnel:${t.id}`,
        label: `${on ? 'Остановить' : 'Запустить'} туннель: ${t.name}`,
        group: 'Туннели',
        keywords: `tunnel ${on ? 'stop' : 'start'}`,
        icon: <ArrowLeftRight className="size-(--icon)" />,
        run: () => void (on ? api.tunnelStop(t.id) : api.tunnelStart(t.id, null)).catch(fail),
      });
    }
    for (const w of workspaces) {
      out.push({
        id: `ws:${w.id}`,
        label: `Открыть workspace: ${w.name}`,
        group: 'Workspaces',
        keywords: 'open workspace',
        icon: <LayoutPanelLeft className="size-(--icon)" />,
        run: async () => {
          try {
            const ws = await api.workspaceOpen(w.id);
            useUi.getState().setView('terminals');
            await useLayout.getState().openWorkspace(ws);
          } catch (e) {
            fail(e);
          }
        },
      });
    }
    return out;
    // `bindings` is not read: it changes when the chords behind `chordLabel` do.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    recent,
    profiles,
    snippets,
    tunnels,
    statuses,
    workspaces,
    bindings,
    teamStatus,
    teamServers,
  ]);

  const narrow = mode === 'all' ? null : MODES[mode];
  const shown = useMemo(
    () => (narrow ? items.filter((i) => i.group && narrow.groups.includes(i.group)) : items),
    [items, narrow],
  );

  return (
    <QuickPick
      open={open}
      label={narrow?.label ?? 'Палитра команд'}
      placeholder={narrow?.placeholder ?? 'Команда, сервер, сниппет, туннель…'}
      items={shown}
      empty={narrow?.empty}
      onClose={() => {
        setOpen(false);
        usePaletteMode.setState({ mode: 'all' });
      }}
      footer={
        narrow
          ? `↑↓ — выбор · ${isMac ? '↩' : 'Enter'} — открыть · ${isMac ? '⎋' : 'Esc'} — закрыть`
          : `↑↓ — выбор · ${isMac ? '↩' : 'Enter'} — выполнить · ${formatChord(isMac ? 'Meta+Enter' : 'Ctrl+Enter')} — сниппет сразу выполнить · ${isMac ? '⎋' : 'Esc'} — закрыть`
      }
    />
  );
}
