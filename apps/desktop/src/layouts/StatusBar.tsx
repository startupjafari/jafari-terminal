import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDownUp, ListChecks, Network, Radio } from 'lucide-react';
import type {
  SessionInfo,
  SessionState,
  TransferInfo,
  TransferState,
} from '@jafari-terminal/shared-types';

import { showTransfers } from '../features/files/openSftp';
import { clock, pct } from '../features/metrics/format';
import { StatusChips } from '../features/metrics/StatusChips';
import { activeTabSession, useMetrics } from '../features/metrics/store';
import { plural, useFleetSummary, type FleetSummary } from '../features/metrics/summary';
import { hostPort } from '../features/servers/scope';
import { activeCount, isActive, useOperations } from '../features/server/operations';
import { t } from '../shared/i18n';
import { cn } from '../shared/lib/utils';
import { useBroadcast } from '../stores/broadcast';
import { useFiles } from '../stores/files';
import { useLayout } from '../stores/layout';
import { useSessions } from '../stores/sessions';
import { useTunnels } from '../stores/tunnels';
import { tabPanes } from '../features/workspace/layout';
import { useUi } from '../stores/ui';
import { useStatusBar } from './statusBarStore';

/** The session the active tab shows: its focused pane's, or the one an SFTP tab rides on. */
export { activeTabSession };

/** What the dot next to the session means, for people and screen readers. */
export const SESSION_STATE_TEXT: Record<SessionState, string> = {
  idle: 'не запущена',
  connecting: 'подключение…',
  connected: 'подключена',
  reconnecting: 'переподключение…',
  disconnected: 'отключена',
  error: 'ошибка',
  closing: 'закрывается',
};

const DOT: Record<SessionState, string> = {
  idle: 'bg-muted-foreground/50',
  connecting: 'bg-warning',
  connected: 'bg-success',
  reconnecting: 'bg-warning',
  disconnected: 'bg-muted-foreground/50',
  error: 'bg-destructive',
  closing: 'bg-muted-foreground/50',
};

/** `user@host` (with the port off 22, as everywhere) for SSH, the shell's name for a local terminal. */
export function sessionLabel(info: SessionInfo): string {
  const k = info.kind;
  if (k.type === 'local') return k.shellName;
  return `${k.username}@${hostPort(k)}`;
}

const ACTIVE_TRANSFER: ReadonlySet<TransferState> = new Set(['queued', 'running', 'conflict']);

/**
 * Transfers still in progress (queued, running, waiting for a name-conflict
 * answer) and how far they are together, by bytes; `percent` is null while
 * no size is known. Null when there are none.
 */
export function transfersSummary(
  transfers: Record<string, TransferInfo>,
): { count: number; percent: number | null } | null {
  let count = 0;
  let size = 0;
  let done = 0;
  for (const t of Object.values(transfers)) {
    if (!ACTIVE_TRANSFER.has(t.state)) continue;
    count += 1;
    if (t.size > 0) {
      size += t.size;
      done += Math.min(t.transferred, t.size);
    }
  }
  if (count === 0) return null;
  return { count, percent: size > 0 ? Math.floor((done / size) * 100) : null };
}

/** Tunnels that are up and forwarding. */
export function runningTunnels(statuses: Record<string, { state: string }>): number {
  return Object.values(statuses).filter((s) => s.state === 'running').length;
}

/**
 * The main window's status bar (task 17, redesign §7): 28 px, three zones on
 * a `1fr auto 1fr` grid so the centre sits in the middle of the bar, the
 * same band as the sidebar's footer beside it.
 * - Terminals: left — `● user@host` of the active tab (and REC); centre —
 *   the server's KPI chips (`features/metrics/StatusChips`, connected SSH
 *   only); right — what runs in the background (Broadcast, tunnels, SFTP
 *   transfers, each a button) and `UTF-8 · shell · ping · session time`.
 * - Домой and the lists: the fleet in one line — «N онлайн · N сессий ·
 *   N туннелей» (`useFleetSummary`, the Домой cards' numbers); only what is
 *   in progress (Broadcast, transfers) stays on the right.
 * Visibility: `useStatusBar` (View → Строка состояния; off by default on macOS).
 */
export function StatusBar() {
  const visible = useStatusBar((s) => s.visible);
  return visible ? <Bar /> : null;
}

function Bar() {
  const view = useUi((s) => s.view);
  const sessionId = useLayout((s) => activeTabSession(s.layout));
  const session = useSessions((s) => (sessionId ? s.sessions[sessionId] : undefined));
  const fleet = useFleetSummary();
  const transfers = useFiles((s) => s.transfers);
  const broadcast = useBroadcast((s) => s.ids.length);
  const operations = useOperations((s) => activeCount(s.byId));
  const transfer = transfersSummary(transfers);
  const bar = useRef<HTMLElement>(null);
  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  // Домой, servers, tunnels, history: no tab is in front, the fleet is.
  const terminals = view === 'terminals';
  const chips =
    terminals && session?.kind.type === 'ssh' && session.state === 'connected' ? session : null;

  // Tunnels started with the app report before the window listens: ask once.
  useEffect(() => {
    const t = useTunnels.getState();
    if (t.tunnels.length === 0 && Object.keys(t.statuses).length === 0) t.load().catch(() => {});
  }, []);

  return (
    <footer
      ref={bar}
      aria-label="Строка состояния"
      className="grid h-(--h-sm) shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 overflow-hidden border-t border-border bg-sidebar px-(--pad-x) text-xs text-muted-foreground select-none"
    >
      <div className="flex min-w-0 justify-start">
        <div ref={left} className="flex max-w-full min-w-0 items-center gap-2">
          {terminals &&
            (session ? (
              <>
                <SessionLabel session={session} />
                {session.logging && (
                  <span
                    className="flex h-(--h-xs) shrink-0 items-center gap-1 px-1 font-semibold text-destructive"
                    title={`Запись журнала: ${session.logging}`}
                  >
                    <span aria-hidden className="size-2 rounded-full bg-destructive" />
                    REC
                  </span>
                )}
              </>
            ) : (
              <span className="truncate">Нет активной сессии</span>
            ))}
        </div>
      </div>
      <div className="flex items-center justify-center justify-self-center">
        {!terminals ? (
          <FleetLine fleet={fleet} />
        ) : chips ? (
          <StatusChips key={chips.id} sessionId={chips.id} bar={bar} left={left} right={right} />
        ) : null}
      </div>
      <div className="flex min-w-0 justify-end">
        <div ref={right} className="flex max-w-full min-w-0 items-center gap-2">
          {broadcast > 0 && (
            <Indicator
              icon={<Radio size={16} aria-hidden />}
              title={`Broadcast включён (сессий: ${broadcast}) — изменить`}
              className="font-semibold text-warning-foreground dark:text-warning"
              onClick={() => {
                useUi.getState().setView('terminals');
                useBroadcast.getState().setPicking(true);
              }}
            >
              BROADCAST
            </Indicator>
          )}
          {terminals && fleet.tunnels > 0 && (
            <Indicator
              icon={<Network size={16} aria-hidden />}
              title="Открыть туннели"
              onClick={() => useUi.getState().setView('tunnels')}
            >
              Туннели: {fleet.tunnels}
            </Indicator>
          )}
          {transfer && (
            <Indicator
              icon={<ArrowDownUp size={16} aria-hidden />}
              title="Показать очередь передач"
              onClick={showTransfers}
            >
              Передачи: {transfer.count}
              {/* «57%», as the chips beside it write a percentage. */}
              {transfer.percent !== null && ` · ${pct(transfer.percent)}`}
            </Indicator>
          )}
          {operations > 0 && (
            <Indicator
              icon={<ListChecks size={16} aria-hidden />}
              title={t('ops.activeTitle')}
              onClick={showOperations}
            >
              {t('ops.activeCount', { count: operations })}
            </Indicator>
          )}
          {terminals && session && <SessionMeta session={session} />}
        </div>
      </div>
    </footer>
  );
}

/**
 * Opens the Overview of the server running the oldest active operation: the
 * tab of that session, its section bar on Overview (the operations list).
 */
function showOperations() {
  const ops = Object.values(useOperations.getState().byId)
    .filter(isActive)
    .sort((a, b) => a.startedAt - b.startedAt);
  const store = useLayout.getState();
  const { panes, tabs } = store.layout;
  for (const op of ops) {
    const pane = Object.values(panes).find((p) => p.sessionId === op.sessionId);
    const tab = pane && tabs.find((tb) => tb.kind === 'terminal' && tabPanes(tb).includes(pane.id));
    if (!pane || !tab) continue;
    useUi.getState().setView('terminals');
    store.activateTab(tab.id);
    store.focusPane(pane.id);
    store.setServerView(tab.id, { section: 'overview', mode: 'visual' });
    return;
  }
  // The operation's tab moved to another window: that window shows it.
}

function SessionLabel({ session }: { session: SessionInfo }) {
  const label = sessionLabel(session);
  return (
    <span
      className="flex min-w-0 items-center gap-2"
      title={`${label} — ${SESSION_STATE_TEXT[session.state]}`}
    >
      <span aria-hidden className={cn('size-2 shrink-0 rounded-full', DOT[session.state])} />
      {/* `data-truncate`: the chips' fitting counts its full width (StatusChips). */}
      <span data-truncate className="truncate text-foreground">
        {label}
      </span>
      <span className="sr-only">{SESSION_STATE_TEXT[session.state]}</span>
    </span>
  );
}

/** «UTF-8 · bash · 23 мс · 00:42»: what the terminal speaks and how long it has been up. */
function SessionMeta({ session }: { session: SessionInfo }) {
  const m = useMetrics((s) => s.bySession[session.id]);
  const k = session.kind;
  const shell = k.type === 'local' ? k.shellName : (m?.info?.shell ?? null);
  const rtt = k.type === 'ssh' && session.state === 'connected' ? (m?.rttMs ?? null) : null;
  const parts: { key: string; text: ReactNode; title: string }[] = [
    { key: 'enc', text: 'UTF-8', title: 'Кодировка' },
  ];
  if (shell) parts.push({ key: 'shell', text: shell, title: 'Оболочка' });
  if (rtt !== null)
    parts.push({ key: 'rtt', text: `${Math.round(rtt)} мс`, title: 'Задержка до сервера' });
  parts.push({
    key: 'time',
    text: <SessionClock since={session.createdAt} />,
    title: 'Время сессии',
  });
  return (
    <span className="flex shrink-0 items-center gap-1 whitespace-nowrap tabular-nums">
      {parts.map((p, i) => (
        <span key={p.key} className="flex items-center gap-1" title={p.title}>
          {i > 0 && <span aria-hidden>·</span>}
          {p.text}
        </span>
      ))}
    </span>
  );
}

/** Time since `since` (ms), «00:42»; ticks every second while the window is visible. */
function SessionClock({ since }: { since: number }) {
  const now = useSecondTick();
  return <>{clock((now - since) / 1000)}</>;
}

function useSecondTick(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const tick = () => setNow(Date.now());
    const start = () => {
      if (timer === undefined && !document.hidden) timer = setInterval(tick, 1000);
    };
    const stop = () => {
      clearInterval(timer);
      timer = undefined;
    };
    // Hidden or minimised: no ticking; back in view — catch up at once.
    const onVisibility = () => {
      if (document.hidden) {
        stop();
      } else {
        tick();
        start();
      }
    };
    start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
  return now;
}

/** «2 онлайн · 3 сессии · 1 туннель». */
function FleetLine({ fleet }: { fleet: FleetSummary }) {
  const n = (v: number) => <span className="font-medium text-foreground">{v}</span>;
  return (
    <span className="whitespace-nowrap tabular-nums">
      {n(fleet.online)} онлайн · {n(fleet.sessions)}{' '}
      {plural(fleet.sessions, 'сессия', 'сессии', 'сессий')} · {n(fleet.tunnels)}{' '}
      {plural(fleet.tunnels, 'туннель', 'туннеля', 'туннелей')}
    </span>
  );
}

function Indicator({
  icon,
  title,
  className,
  onClick,
  children,
}: {
  icon: ReactNode;
  title: string;
  className?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={cn(
        'flex h-(--h-xs) shrink-0 items-center gap-1 rounded-sm px-2 whitespace-nowrap tabular-nums transition-colors hover:bg-muted hover:text-foreground',
        className,
      )}
    >
      {icon}
      {children}
    </button>
  );
}
