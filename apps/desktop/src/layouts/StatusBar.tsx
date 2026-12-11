import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  Activity,
  ArrowDownUp,
  Ellipsis,
  ListChecks,
  Network,
  Radio,
  SlidersHorizontal,
  SquareTerminal,
  Timer,
} from 'lucide-react';
import type {
  SessionInfo,
  SessionState,
  TransferInfo,
  TransferState,
} from '@jafari-terminal/shared-types';

import { openAuxWindow } from '../app/auxWindows';
import { showTransfers } from '../features/files/openSftp';
import { sessionGatewayText } from '../features/team/RecordingBar';
import { CHIP_NAMES, chipView, TONE_CLASS, type ChipId } from '../features/metrics/chips';
import { clock, pct } from '../features/metrics/format';
import { CHIP_ICONS, StatusChips } from '../features/metrics/StatusChips';
import { activeTabSession, freshSample, useMetrics } from '../features/metrics/store';
import { plural, useFleetSummary } from '../features/metrics/summary';
import { useThresholds } from '../features/metrics/useThresholds';
import { hostPort } from '../features/servers/scope';
import { activeCount, isActive, useOperations } from '../features/server/operations';
import { describeError } from '../ipc/errors';
import { t } from '../shared/i18n';
import { cn } from '../shared/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '../shared/ui/popover';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../shared/ui/tooltip';
import { useBroadcast } from '../stores/broadcast';
import { useFiles } from '../stores/files';
import { useLayout } from '../stores/layout';
import { useSessions } from '../stores/sessions';
import { toast } from '../stores/toasts';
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
 * A quiet vertical line before a group, travelling with it: a group the bar
 * is too narrow for hides together with its separator.
 */
const SEP =
  "before:me-3 before:h-4 before:w-px before:shrink-0 before:bg-border before:content-['']";

/**
 * The session's facts, from the least needed: what goes first when the bar
 * narrows (container queries on the bar's own width — the window minus the
 * sidebar —, nothing wraps; everything hidden is in «Подробнее»).
 */
const HIDE = {
  state: '@max-[1440px]/status:hidden',
  encoding: '@max-[1320px]/status:hidden',
  shell: '@max-[1180px]/status:hidden',
  clock: '@max-[1040px]/status:hidden',
  rtt: '@max-[880px]/status:hidden',
  // The group goes with its last item: no separator left on its own.
  meta: '@max-[880px]/status:hidden',
} as const;

/** Session states during which the connection is there (or coming back): the bar stays. */
const LIVE: ReadonlySet<SessionState> = new Set(['connected', 'reconnecting']);

/**
 * The connection's status bar (task 17, redesign §7, status bar v2): inside
 * the main column, under the active tab's content, from the sidebar's edge to
 * the window's — 36 px, on one line with the sidebar's footer. Shown only
 * while the active tab holds a server connection (SSH, connected or coming
 * back); otherwise it is not rendered and takes no room. It follows the tab:
 * another tab — another server's numbers. Three zones on a `1fr auto 1fr`
 * grid, so the centre sits in the middle of the bar:
 * - left: the connection, `● user@host`, its state (and REC);
 * - centre: the server's metrics (`StatusChips`): CPU, RAM, Disk, Load,
 *   network, Uptime — icon, short name, value — coloured by the thresholds
 *   of Настройки → Мониторинг;
 * - right (ТЗ §9 order): the session's facts (latency, shell, encoding,
 *   connection time), what runs in the background (operations, SFTP
 *   transfers, tunnels, Broadcast — each a button) and «Подробнее».
 * Text 12 px, values 13 px, icons 16 px, all on the vertical centre; 12 px
 * side padding, 16–20 px between items, separators between groups. Numbers
 * are tabular and keep their widest width, so updates move nothing. Narrow:
 * facts hide in order (`HIDE`), metrics go from the right — all of it is in
 * «Подробнее»; nothing wraps or scrolls.
 * Visibility: `useStatusBar` (View → Строка состояния; off by default on macOS).
 */
export function StatusBar() {
  const visible = useStatusBar((s) => s.visible);
  const view = useUi((s) => s.view);
  const sessionId = useLayout((s) => activeTabSession(s.layout));
  const session = useSessions((s) => (sessionId ? s.sessions[sessionId] : undefined));

  // Tunnels started with the app report before the window listens: ask once.
  useEffect(() => {
    const t = useTunnels.getState();
    if (t.tunnels.length === 0 && Object.keys(t.statuses).length === 0) t.load().catch(() => {});
  }, []);

  const connected =
    visible && view === 'terminals' && session?.kind.type === 'ssh' && LIVE.has(session.state);
  return connected ? <Bar session={session} /> : null;
}

function Bar({ session }: { session: SessionInfo }) {
  const fleet = useFleetSummary();
  const transfers = useFiles((s) => s.transfers);
  const broadcast = useBroadcast((s) => s.ids.length);
  const operations = useOperations((s) => activeCount(s.byId));
  const transfer = transfersSummary(transfers);
  const bar = useRef<HTMLElement>(null);
  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const [hidden, setHidden] = useState<ChipId[]>([]);
  const onHidden = useCallback((ids: ChipId[]) => setHidden(ids), []);
  const chips = session.state === 'connected';
  const background = broadcast > 0 || fleet.tunnels > 0 || !!transfer || operations > 0;

  return (
    <TooltipProvider delayDuration={300}>
      <footer
        ref={bar}
        aria-label="Строка состояния"
        className="@container/status grid h-(--h-status) shrink-0 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-4 overflow-hidden border-t border-border bg-sidebar px-3 text-xs leading-none text-muted-foreground select-none"
      >
        <div className="flex min-w-0 justify-start">
          <div ref={left} className="flex h-full max-w-full min-w-0 items-center gap-3">
            <SessionLabel session={session} />
            {session.logging && <Rec file={session.logging} />}
          </div>
        </div>
        <div className="flex items-center justify-center gap-3 justify-self-center">
          {chips && (
            <>
              <Divider />
              <StatusChips
                key={session.id}
                sessionId={session.id}
                bar={bar}
                left={left}
                right={right}
                onHidden={onHidden}
              />
              <Divider />
            </>
          )}
        </div>
        <div className="flex min-w-0 justify-end">
          <div ref={right} className="flex h-full max-w-full min-w-0 items-center gap-3">
            <SessionMeta session={session} />
            {background && (
              // After the facts; once they are hidden, no separator of its own.
              <div
                className={cn(
                  'flex shrink-0 items-center gap-2',
                  SEP,
                  '@max-[880px]/status:before:hidden',
                )}
              >
                {broadcast > 0 && (
                  <Indicator
                    icon={<Radio aria-hidden />}
                    tip={`Broadcast включён (сессий: ${broadcast}) — изменить`}
                    className="font-semibold text-warning-foreground dark:text-warning"
                    onClick={() => {
                      useUi.getState().setView('terminals');
                      useBroadcast.getState().setPicking(true);
                    }}
                  >
                    BROADCAST
                  </Indicator>
                )}
                {fleet.tunnels > 0 && (
                  <Indicator
                    icon={<Network aria-hidden />}
                    tip="Запущенные туннели — открыть список"
                    onClick={() => useUi.getState().setView('tunnels')}
                  >
                    Туннели: {fleet.tunnels}
                  </Indicator>
                )}
                {transfer && (
                  <Indicator
                    icon={<ArrowDownUp aria-hidden />}
                    tip="Передачи файлов в работе — показать очередь"
                    onClick={showTransfers}
                  >
                    Передачи: {transfer.count}
                    {/* «57%», as the chips beside it write a percentage. */}
                    {transfer.percent !== null && ` · ${pct(transfer.percent)}`}
                  </Indicator>
                )}
                {operations > 0 && (
                  <Indicator
                    icon={<ListChecks aria-hidden />}
                    tip={t('ops.activeTitle')}
                    onClick={showOperations}
                  >
                    {t('ops.activeCount', { count: operations })}
                  </Indicator>
                )}
              </div>
            )}
            <div className={cn('flex shrink-0 items-center', SEP)}>
              <Details session={session} metrics={chips} hidden={chips ? hidden : []} />
            </div>
          </div>
        </div>
      </footer>
    </TooltipProvider>
  );
}

/** A separator standing on its own (beside the centre's metrics). */
function Divider() {
  return <span aria-hidden className="h-4 w-px shrink-0 bg-border" />;
}

/** A Radix tooltip around one element of the bar: the same look everywhere in it. */
function Tip({ text, children }: { text: ReactNode; children: ReactElement }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="top" sideOffset={6} className="max-w-72 tabular-nums">
        {text}
      </TooltipContent>
    </Tooltip>
  );
}

/** «● REC»: the session's output is being written to a log file. */
function Rec({ file }: { file: string }) {
  return (
    <Tip text={`Запись журнала: ${file}`}>
      <span className="flex h-7 shrink-0 items-center gap-1.5 font-semibold text-destructive">
        <span aria-hidden className="size-2 rounded-full bg-destructive" />
        REC
        <span className="sr-only">Запись журнала: {file}</span>
      </span>
    </Tip>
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
  const k = session.kind;
  const gateway = sessionGatewayText(session);
  return (
    <Tip
      text={
        <>
          <span className="block font-medium">{label}</span>
          <span className="mt-1 block opacity-80">
            {k.type === 'ssh' ? `SSH${k.viaJump ? ' через jump-хост' : ''}` : 'Локальный терминал'}{' '}
            — {SESSION_STATE_TEXT[session.state]}
          </span>
          {/* A team session through the gateway: which one, and whether it is recorded. */}
          {gateway && <span className="mt-1 block opacity-80">{gateway}</span>}
        </>
      }
    >
      <span className="flex h-7 min-w-0 items-center gap-2">
        <span aria-hidden className={cn('size-2 shrink-0 rounded-full', DOT[session.state])} />
        {/* `data-truncate`: the chips' fitting counts its full width (StatusChips). */}
        <span data-truncate className="truncate text-[13px] text-foreground">
          {label}
        </span>
        <span className={cn('shrink-0 whitespace-nowrap', HIDE.state)}>
          {SESSION_STATE_TEXT[session.state]}
        </span>
      </span>
    </Tip>
  );
}

/** The terminal's technical facts, one per kind: what `SessionMeta` and «Подробнее» show. */
function sessionFacts(
  session: SessionInfo,
  shell: string | null,
  rtt: number | null,
): {
  key: 'rtt' | 'shell' | 'encoding' | 'clock';
  name: string;
  icon: ReactNode;
  text: ReactNode;
  tip: string;
}[] {
  const facts: ReturnType<typeof sessionFacts> = [];
  if (rtt !== null)
    facts.push({
      key: 'rtt',
      name: 'Задержка',
      icon: <Activity aria-hidden />,
      text: `${Math.round(rtt)} мс`,
      tip: 'Задержка до сервера: время открытия канала SSH',
    });
  if (shell)
    facts.push({
      key: 'shell',
      name: 'Оболочка',
      icon: <SquareTerminal aria-hidden />,
      text: shell,
      tip: 'Оболочка сессии',
    });
  facts.push({
    key: 'encoding',
    name: 'Кодировка',
    icon: null,
    text: 'UTF-8',
    tip: 'Кодировка терминала',
  });
  facts.push({
    key: 'clock',
    name: 'Время сессии',
    icon: <Timer aria-hidden />,
    text: <SessionClock since={session.createdAt} />,
    tip: 'Время сессии: сколько она открыта',
  });
  return facts;
}

function useSessionFacts(session: SessionInfo) {
  const m = useMetrics((s) => s.bySession[session.id]);
  const k = session.kind;
  const shell = k.type === 'local' ? k.shellName : (m?.info?.shell ?? null);
  const rtt = k.type === 'ssh' && session.state === 'connected' ? (m?.rttMs ?? null) : null;
  return sessionFacts(session, shell, rtt);
}

/** «⚡ 23 мс  ▣ bash  UTF-8  ⏱ 00:42»: what the terminal speaks and how long it has been up. */
function SessionMeta({ session, className }: { session: SessionInfo; className?: string }) {
  const facts = useSessionFacts(session);
  return (
    <div
      className={cn(
        'flex shrink-0 items-center gap-4 whitespace-nowrap tabular-nums',
        HIDE.meta,
        className,
      )}
    >
      {facts.map((f) => (
        <Tip key={f.key} text={f.tip}>
          <span
            className={cn(
              'flex h-7 items-center gap-1.5 [&_svg]:size-4 [&_svg]:shrink-0',
              HIDE[f.key],
              // The session clock ticks: it keeps the width of its widest reading.
              f.key === 'clock' && 'min-w-[7.5ch]',
            )}
          >
            {f.icon}
            {f.text}
          </span>
        </Tip>
      ))}
    </div>
  );
}

/**
 * Time since `since` (ms), «00:42»; ticks every second while it can be seen
 * (`useSecondTick`).
 */
function SessionClock({ since }: { since: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const now = useSecondTick(ref);
  return <span ref={ref}>{clock((now - since) / 1000)}</span>;
}

/**
 * The current time, every second while `ref` is on screen: not while the
 * window is hidden or minimised, and not while the bar is too narrow for the
 * clock (`HIDE.clock` makes it `display: none`) — a clock nobody could see
 * restyled and repainted the bar every second, in both processes. Back in
 * view, it catches up at once.
 */
function useSecondTick(ref: RefObject<HTMLElement | null>): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    /** The element has a box on screen (assumed until the observer says otherwise). */
    let shown = true;
    const tick = () => setNow(Date.now());
    const stop = () => {
      clearInterval(timer);
      timer = undefined;
    };
    /** Paused since the last tick: catch up when it resumes. */
    let paused = false;
    const update = () => {
      if (document.hidden || !shown) {
        stop();
        paused = true;
      } else if (timer === undefined) {
        if (paused) tick();
        paused = false;
        timer = setInterval(tick, 1000);
      }
    };
    const el = ref.current;
    const observer =
      el && typeof IntersectionObserver !== 'undefined'
        ? new IntersectionObserver((entries) => {
            shown = entries.some((e) => e.isIntersecting);
            update();
          })
        : null;
    if (el) observer?.observe(el);
    update();
    document.addEventListener('visibilitychange', update);
    return () => {
      stop();
      observer?.disconnect();
      document.removeEventListener('visibilitychange', update);
    };
  }, [ref]);
  return now;
}

function Indicator({
  icon,
  tip,
  className,
  onClick,
  children,
}: {
  icon: ReactNode;
  tip: string;
  className?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tip text={tip}>
      <button
        type="button"
        onClick={onClick}
        className={cn(
          'flex h-7 shrink-0 items-center gap-1.5 rounded-md px-1.5 whitespace-nowrap tabular-nums transition-colors hover:bg-muted hover:text-foreground [&_svg]:size-4 [&_svg]:shrink-0',
          className,
        )}
      >
        {icon}
        {children}
      </button>
    </Tip>
  );
}

/**
 * «Подробнее» (⋯): everything the bar knows in one list — every metric with
 * what it is made of (also those the bar is too narrow for) and the
 * session's facts — and the way to the thresholds. A badge counts the
 * metrics that did not fit.
 */
function Details({
  session,
  metrics,
  hidden,
}: {
  session: SessionInfo;
  /** Whether the metrics are there (connected). */
  metrics: boolean;
  hidden: ChipId[];
}) {
  const [open, setOpen] = useState(false);
  const label = hidden.length
    ? `Подробнее: ещё ${hidden.length} ${plural(hidden.length, 'показатель', 'показателя', 'показателей')}`
    : 'Подробнее';
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tip text={label}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={label}
            className={cn(
              '-mr-1.5 flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 transition-colors hover:bg-muted hover:text-foreground',
              open && 'bg-muted text-foreground',
            )}
          >
            <Ellipsis aria-hidden className="size-4 shrink-0" />
            {hidden.length > 0 && (
              <span className="rounded-sm bg-muted px-1 text-[11px] leading-4 font-medium text-foreground tabular-nums">
                +{hidden.length}
              </span>
            )}
          </button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={6}
        aria-label="Строка состояния: подробности"
        className="w-80 p-0 text-xs"
      >
        {open && (
          <div className="flex flex-col divide-y divide-border">
            <div className="flex items-center gap-2 px-3 py-2.5">
              <span
                aria-hidden
                className={cn('size-2 shrink-0 rounded-full', DOT[session.state])}
              />
              <span className="truncate text-[13px] font-medium text-foreground">
                {sessionLabel(session)}
              </span>
              <span className="ml-auto shrink-0 text-muted-foreground">
                {SESSION_STATE_TEXT[session.state]}
              </span>
            </div>
            {metrics && <MetricRows sessionId={session.id} hidden={hidden} />}
            <FactRows session={session} />
            <div className="flex items-center justify-end px-3 py-2">
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  openAuxWindow('settings', 'monitoring').catch((e) =>
                    toast.error(describeError(e)),
                  );
                }}
                className="flex h-7 items-center gap-1.5 rounded-md px-2 text-foreground transition-colors hover:bg-muted"
              >
                <SlidersHorizontal aria-hidden className="size-4 shrink-0" />
                Пороги нагрузки…
              </button>
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

function DetailGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 px-3 py-2">
      <p className="pb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
        {title}
      </p>
      {children}
    </div>
  );
}

function DetailRow({
  icon,
  name,
  value,
  valueClass,
  hint,
  badge,
}: {
  icon: ReactNode;
  name: string;
  value: ReactNode;
  valueClass?: string;
  hint?: string | null;
  badge?: string;
}) {
  return (
    <div className="flex min-h-7 items-center gap-2 py-0.5 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground">
      {icon}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-center gap-1.5 whitespace-nowrap text-foreground">
          {name}
          {badge && (
            <span className="rounded-sm bg-muted px-1 text-[10px] leading-4 text-muted-foreground">
              {badge}
            </span>
          )}
        </span>
        {hint && <span className="truncate text-[11px] text-muted-foreground">{hint}</span>}
      </div>
      <span className={cn('shrink-0 text-[13px] font-medium tabular-nums', valueClass)}>
        {value}
      </span>
    </div>
  );
}

/** Every enabled metric with its detail; those the bar has no room for are marked. */
function MetricRows({ sessionId, hidden }: { sessionId: string; hidden: ChipId[] }) {
  const enabled = useStatusBar((s) => s.chips);
  const th = useThresholds();
  const m = useMetrics((s) => s.bySession[sessionId]);
  const sample = freshSample(m);
  return (
    <DetailGroup title="Показатели сервера">
      {enabled.map((id) => {
        const v = chipView(id, sample, m?.info ?? null, m?.raw?.disk?.mount, th);
        const Icon = CHIP_ICONS[id];
        return (
          <DetailRow
            key={id}
            icon={<Icon aria-hidden strokeWidth={1.75} />}
            name={CHIP_NAMES[id]}
            value={v.value}
            valueClass={TONE_CLASS[v.tone]}
            hint={v.detail}
            badge={hidden.includes(id) ? 'скрыт' : undefined}
          />
        );
      })}
    </DetailGroup>
  );
}

function FactRows({ session }: { session: SessionInfo }) {
  const facts = useSessionFacts(session);
  return (
    <DetailGroup title="Сессия">
      {facts.map((f) => (
        <DetailRow
          key={f.key}
          icon={f.icon ?? <span aria-hidden className="size-4 shrink-0" />}
          name={f.name}
          value={f.text}
        />
      ))}
    </DetailGroup>
  );
}
