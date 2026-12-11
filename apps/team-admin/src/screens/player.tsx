import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  Bookmark,
  Download,
  Eye,
  EyeOff,
  Film,
  Keyboard,
  Pause,
  Play,
  Search,
  ShieldAlert,
  SkipBack,
  SkipForward,
} from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { GatewaySession } from '@jafari-terminal/shared-types/team';

import { errorDetails, errorMessage, isApiError } from '../api/errors';
import { useApi } from '../app/api-context';
import { navigate } from '../app/router';
import { EnvBadge } from '../components/badges';
import { CodeBlock } from '../components/copy';
import { endReasonText, SessionStatusBadge } from '../components/gateway-bits';
import { DetailsList, SplitView } from '../components/layout';
import { CARD_SURFACE, Page, QueryView } from '../components/page';
import { t } from '../i18n';
import {
  CastParser,
  DEFAULT_MAX_CAST_BYTES,
  readCastStream,
  type ParsedCast,
} from '../lib/asciicast';
import { formatTime } from '../lib/format';
import { formatBytes, sessionPath, type RecordingIntegrity } from '../lib/gateway';
import {
  advance,
  buildSearchIndex,
  buildTimeline,
  clampTime,
  describeInput,
  eventsUpTo,
  formatClock,
  mapPosition,
  opsBetween,
  searchOutput,
  seekPlan,
  sideEvents,
  SPEEDS,
  type Speed,
} from '../lib/player';
import { Sha256 } from '../lib/sha256';
import {
  TERMINAL_FONT_STACK,
  TERMINAL_LINE_HEIGHT,
  TERMINAL_MIN_CONTRAST,
  TERMINAL_THEMES,
} from '../lib/terminal-theme';
import { useQuery } from '../lib/use-query';
import { useSessionAudit } from '../lib/use-session-audit';
import { cn } from '../lib/utils';
import { Alert, AlertDescription } from '../ui/alert';
import { Button, buttonVariants } from '../ui/button';
import { EmptyState, STATE_BOX, STATE_FILL } from '../ui/empty-state';
import { ErrorState } from '../ui/error-state';
import { IconButton } from '../ui/icon-button';
import { Label } from '../ui/label';
import { SearchInput } from '../ui/search-input';
import { SectionPanel } from '../ui/section-panel';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { ToggleSwitch } from '../ui/toggle-switch';

const SEEK_STEP_SECS = 5;
/** How often the controls re-render while playing (the terminal itself is driven every frame). */
const CLOCK_MS = 100;
/** Terminal font, px: the usual size, and the smallest the fit may go down to. */
const FONT_MAX = 13;
const FONT_MIN = 9;
/** Padding of the stage around the terminal, px (`p-4`). */
const STAGE_PAD = 16;

type Load =
  | { phase: 'notice' }
  | { phase: 'loading'; bytes: number }
  | {
      phase: 'ready';
      cast: ParsedCast;
      /** The whole file arrived (not cut by the size cap or an error). */
      complete: boolean;
      /** SHA-256 of what arrived, when it is the whole file. */
      sha256: string | null;
      streamError: unknown;
    }
  | { phase: 'error'; error: unknown };

/** One recording: an audit notice, then the cast streamed into xterm.js. */
export function RecordingPlayerScreen({ id }: { id: string }) {
  const api = useApi();
  const meta = useQuery(() => api.getRecording(id), `recording-${id}`);
  const audit = useSessionAudit(meta.data);
  const [load, setLoad] = useState<Load>({ phase: 'notice' });
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const start = useCallback(async () => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setLoad({ phase: 'loading', bytes: 0 });
    const parser = new CastParser({ maxBytes: DEFAULT_MAX_CAST_BYTES });
    const hash = new Sha256();
    let received = 0;
    let shown = 0;
    try {
      const download = await api.openRecordingCast(id, controller.signal);
      let complete = false;
      let streamError: unknown;
      try {
        ({ complete } = await readCastStream(download.stream, parser, (chunk) => {
          hash.update(chunk);
          received += chunk.length;
          if (received - shown > 256 * 1024) {
            shown = received;
            setLoad({ phase: 'loading', bytes: received });
          }
        }));
      } catch (e) {
        // The server cuts the stream off when a stored chunk breaks the chain.
        if (controller.signal.aborted) return;
        streamError = e;
      }
      const cast = parser.finish();
      if (controller.signal.aborted) return;
      if (cast.problem?.kind === 'header') {
        setLoad({ phase: 'error', error: new Error(cast.problem.message) });
        return;
      }
      const whole = complete && streamError === undefined;
      setLoad({
        phase: 'ready',
        cast,
        complete: whole,
        sha256: whole ? hash.hex() : null,
        streamError,
      });
    } catch (e) {
      if (!controller.signal.aborted) setLoad({ phase: 'error', error: e });
    }
  }, [api, id]);

  const session = meta.data;
  const downloadUrl = api.recordingCastUrl(id);

  return (
    <Page
      title={t('player.title')}
      subtitle={
        session ? `${session.memberLogin} → ${session.osUser}@${session.serverName}` : undefined
      }
      onBack={() => navigate('/recordings')}
      backLabel={t('player.back')}
      actions={
        session && (
          <Button variant="outline" onClick={() => navigate(sessionPath(session.id))}>
            {t('player.sessionDetails')}
          </Button>
        )
      }
    >
      <QueryView query={meta} skeletonRows={4}>
        {(s) =>
          s.recordingPurged ? (
            <EmptyState
              bordered
              icon={<Film />}
              title={t('player.purged.title')}
              description={t('player.purged.description')}
            />
          ) : (
            // The documented split 2 : 1 — the stage (terminal, controls, search) and
            // the facts of the recording, equally tall; below 960 px they stack.
            <SplitView ratio="2:1" collapseBelow={960} fill>
              <div className="flex min-w-0 flex-col gap-(--panel-gap)">
                {load.phase === 'notice' && <AuditNotice session={s} onLoad={() => void start()} />}
                {load.phase === 'loading' && (
                  <p role="status" className={cn(CARD_SURFACE, STATE_BOX, STATE_FILL, 'text-sm')}>
                    {t('player.loading', { size: formatBytes(load.bytes) })}
                  </p>
                )}
                {load.phase === 'error' && (
                  <ErrorState
                    title={
                      isApiError(load.error, 'not_found')
                        ? t('player.notFound')
                        : t('player.loadFailed')
                    }
                    message={errorMessage(load.error)}
                    details={errorDetails(load.error)}
                    onRetry={() => void start()}
                    className={CARD_SURFACE}
                  />
                )}
                {load.phase === 'ready' && (
                  <>
                    <LoadWarnings load={load} />
                    {load.cast.events.length === 0 ? (
                      <EmptyState bordered icon={<Film />} title={t('player.empty')} />
                    ) : (
                      <CastPlayer cast={load.cast} />
                    )}
                  </>
                )}
              </div>
              <MetadataPanel
                session={s}
                load={load}
                integrity={audit.data?.integrity}
                auditLoading={audit.loading}
                downloadUrl={downloadUrl}
              />
            </SplitView>
          )
        }
      </QueryView>
    </Page>
  );
}

/**
 * What stands in the stage before anything is downloaded: the same centred box as
 * the empty and error states, in the warning tint, with the one action.
 */
function AuditNotice({ session, onLoad }: { session: GatewaySession; onLoad: () => void }) {
  return (
    <section aria-labelledby="player-notice" className={cn(CARD_SURFACE, STATE_BOX, STATE_FILL)}>
      <div
        aria-hidden
        className="flex size-12 shrink-0 items-center justify-center rounded-full bg-warning/15 text-warning"
      >
        <ShieldAlert className="size-6" />
      </div>
      <div className="flex max-w-xl min-w-0 flex-col gap-2 text-sm text-pretty">
        <h2 id="player-notice" className="text-base leading-6 font-semibold">
          {t('player.notice.title')}
        </h2>
        <p>{t('player.notice.audited')}</p>
        <p>{t('player.notice.secrets')}</p>
        {session.recordInput && (
          <p className="font-medium text-destructive">{t('player.notice.input')}</p>
        )}
        {session.status === 'live' && <p>{t('player.notice.live')}</p>}
      </div>
      <Button className="mt-1" onClick={onLoad}>
        <Play aria-hidden />
        {t('player.notice.load', { size: formatBytes(session.recordingBytes) })}
      </Button>
    </section>
  );
}

function LoadWarnings({ load }: { load: Extract<Load, { phase: 'ready' }> }) {
  const { cast, streamError } = load;
  return (
    <>
      {cast.problem?.kind === 'too_large' && (
        <Alert variant="warning" className="shrink-0">
          <AlertDescription className="text-foreground">
            {t('player.tooLarge', { size: formatBytes(cast.problem.maxBytes) })}
          </AlertDescription>
        </Alert>
      )}
      {streamError !== undefined && (
        <Alert variant="destructive" className="shrink-0">
          <AlertDescription className="text-foreground">
            {t('player.cutOff', { size: formatBytes(cast.bytes) })}
          </AlertDescription>
        </Alert>
      )}
      {cast.malformedCount > 0 && (
        <Alert variant="warning" role="note" className="shrink-0">
          <AlertDescription className="text-foreground">
            {t('player.malformed', {
              n: cast.malformedCount,
              lines: cast.malformedLines.slice(0, 5).join(', '),
            })}
          </AlertDescription>
        </Alert>
      )}
    </>
  );
}

function useDarkTheme(): boolean {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  useEffect(() => {
    const observer = new MutationObserver(() =>
      setDark(document.documentElement.classList.contains('dark')),
    );
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

/** The player proper: a read-only xterm driven by the pure timeline logic. */
function CastPlayer({ cast }: { cast: ParsedCast }) {
  const header = cast.header!;
  const events = cast.events;
  const dark = useDarkTheme();
  const stage = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const rendered = useRef(0);
  const position = useRef(0);
  const [clock, setClock] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<Speed>(1);
  const [skipIdle, setSkipIdle] = useState(true);
  const [query, setQuery] = useState('');
  const [showInput, setShowInput] = useState(false);

  const timeline = useMemo(() => buildTimeline(events, skipIdle), [events, skipIdle]);
  const timelineRef = useRef(timeline);
  const searchIndex = useMemo(() => buildSearchIndex(events), [events]);
  const hits = useMemo(() => searchOutput(searchIndex, query), [searchIndex, query]);
  const markers = useMemo(() => sideEvents(events, 'm'), [events]);
  const inputs = useMemo(() => sideEvents(events, 'i'), [events]);

  /** Draws the state at `pos`: forward incrementally, backward from a reset terminal. */
  const drawTo = useCallback(
    (pos: number) => {
      const xterm = term.current;
      if (!xterm) return;
      const target = eventsUpTo(timelineRef.current.times, pos);
      const plan = seekPlan(rendered.current, target);
      if (plan.reset) {
        // RIS through the write queue: ordered after anything still queued.
        xterm.write('\x1bc');
        xterm.resize(header.width, header.height);
      }
      for (const op of opsBetween(events, plan.from, plan.to)) {
        if (op.kind === 'write') xterm.write(op.data);
        else xterm.resize(op.cols, op.rows);
      }
      rendered.current = target;
    },
    [events, header.width, header.height],
  );

  const seek = useCallback(
    (pos: number) => {
      const next = clampTime(pos, timelineRef.current.duration);
      position.current = next;
      drawTo(next);
      setClock(next);
    },
    [drawTo],
  );

  // The terminal: created once per cast, read-only.
  useEffect(() => {
    if (!host.current) return;
    const xterm = new Terminal({
      cols: header.width,
      rows: header.height,
      disableStdin: true,
      cursorBlink: false,
      convertEol: false,
      scrollback: 2000,
      fontFamily: TERMINAL_FONT_STACK,
      fontSize: FONT_MAX,
      lineHeight: TERMINAL_LINE_HEIGHT,
      minimumContrastRatio: TERMINAL_MIN_CONTRAST,
      theme:
        TERMINAL_THEMES[document.documentElement.classList.contains('dark') ? 'dark' : 'light'],
    });
    xterm.open(host.current);
    term.current = xterm;
    rendered.current = 0;
    position.current = 0;
    return () => {
      xterm.dispose();
      term.current = null;
    };
  }, [header.width, header.height]);

  useEffect(() => {
    if (term.current) term.current.options.theme = TERMINAL_THEMES[dark ? 'dark' : 'light'];
  }, [dark]);

  // Fit to the stage: a terminal wider than its box gets a smaller font (down to
  // FONT_MIN) instead of a sideways scroll; one that fits keeps FONT_MAX and stands
  // in the middle. Re-measured when the stage or the terminal changes size.
  useEffect(() => {
    const box = stage.current;
    const el = host.current;
    if (!box || !el || typeof ResizeObserver === 'undefined') return;
    const fit = () => {
      const xterm = term.current;
      if (!xterm) return;
      const size = xterm.options.fontSize ?? FONT_MAX;
      const natural = el.offsetWidth;
      const room = box.clientWidth - STAGE_PAD * 2;
      if (!natural || room <= 0) return;
      const next = Math.max(FONT_MIN, Math.min(FONT_MAX, Math.floor((size * room) / natural)));
      if (next !== size) xterm.options.fontSize = next;
    };
    const observer = new ResizeObserver(fit);
    observer.observe(box);
    observer.observe(el);
    return () => observer.disconnect();
  }, [header.width, header.height]);

  // Switching «skip idle» keeps the same moment of the recording.
  useEffect(() => {
    const before = timelineRef.current;
    if (before === timeline) return;
    const pos = mapPosition(before.times, timeline.times, position.current);
    timelineRef.current = timeline;
    position.current = pos;
    rendered.current = eventsUpTo(timeline.times, pos);
    setClock(pos);
  }, [timeline]);

  // The playback loop.
  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    let last = performance.now();
    let lastClock = 0;
    const tick = (now: number) => {
      const step = advance(position.current, now - last, speed, timelineRef.current.duration);
      last = now;
      position.current = step.position;
      drawTo(step.position);
      if (step.ended) {
        setClock(step.position);
        setPlaying(false);
        return;
      }
      if (now - lastClock > CLOCK_MS) {
        lastClock = now;
        setClock(step.position);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, speed, drawTo]);

  const duration = timeline.duration;
  const toggle = () => {
    if (!playing && position.current >= duration) seek(0);
    setPlaying((p) => !p);
  };
  const jump = (pos: number) => {
    setPlaying(false);
    seek(pos);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    // Leave typing in the search field, the selects and the seek bar alone.
    if (target.closest('input, select, button, [role="combobox"], [role="listbox"]')) return;
    if (e.key === ' ' || e.key === 'k') {
      e.preventDefault();
      toggle();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      seek(position.current - SEEK_STEP_SECS);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      seek(position.current + SEEK_STEP_SECS);
    } else if (e.key === 'Home') {
      e.preventDefault();
      jump(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      jump(duration);
    }
  };

  // Wall-clock time of the current point (recorded time, not the shortened one).
  const index = eventsUpTo(timeline.times, clock);
  const rawAt =
    index === 0
      ? clock
      : events[index - 1]!.time +
        Math.min(
          clock - timeline.times[index - 1]!,
          index < events.length ? events[index]!.time - events[index - 1]!.time : 0,
        );
  const wall =
    header.timestamp !== undefined ? formatTime(Math.floor(header.timestamp + rawAt)) : null;

  return (
    <div
      className="flex min-w-0 flex-[1_0_auto] flex-col gap-(--panel-gap) outline-none"
      onKeyDown={onKeyDown}
      tabIndex={-1}
      aria-label={t('player.region')}
      role="region"
    >
      {/* The viewport: the terminal keeps its own size and stands in the middle of
          the stage; a terminal wider than the stage scrolls inside it. */}
      <div
        ref={stage}
        className="min-w-0 shrink-0 overflow-auto rounded-xl p-4 ring-1 ring-foreground/10"
        style={{ background: TERMINAL_THEMES[dark ? 'dark' : 'light'].background }}
      >
        <div
          ref={host}
          tabIndex={0}
          aria-label={t('player.terminal', { cols: header.width, rows: header.height })}
          className="mx-auto w-max outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      </div>

      {/* The control bar, as wide as the viewport: the seek line between the two
          clocks, then transport on the left and playback options on the right. */}
      <div className={cn(CARD_SURFACE, 'flex shrink-0 flex-col gap-3 p-4')}>
        <div className="grid grid-cols-[4rem_minmax(0,1fr)_4rem] items-center gap-3">
          <span className="font-mono text-mono tabular-nums" aria-hidden>
            {formatClock(clock)}
          </span>
          <input
            type="range"
            min={0}
            max={Math.max(duration, 0.1)}
            step={0.1}
            value={clock}
            aria-label={t('player.seek')}
            aria-valuetext={t('player.seekValue', {
              at: formatClock(clock),
              total: formatClock(duration),
            })}
            onChange={(e) => jump(Number(e.target.value))}
            className="h-2 w-full min-w-0 cursor-pointer accent-primary"
          />
          <span
            className="text-right font-mono text-mono text-muted-foreground tabular-nums"
            aria-hidden
          >
            {formatClock(duration)}
          </span>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <div className="flex items-center gap-2">
            <IconButton
              label={t('player.toStart')}
              icon={<SkipBack />}
              variant="secondary"
              onClick={() => jump(0)}
            />
            <IconButton
              label={playing ? t('player.pause') : t('player.play')}
              icon={playing ? <Pause /> : <Play />}
              variant="primary"
              shortcut="Space"
              onClick={toggle}
            />
            <IconButton
              label={t('player.toEnd')}
              icon={<SkipForward />}
              variant="secondary"
              onClick={() => jump(duration)}
            />
          </div>
          <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
            <label
              className="inline-flex items-center gap-2 text-sm leading-5"
              htmlFor="player-skip-idle"
            >
              <ToggleSwitch id="player-skip-idle" checked={skipIdle} onChange={setSkipIdle} />
              {t('player.skipIdle')}
            </label>
            <Select value={String(speed)} onValueChange={(v) => setSpeed(Number(v) as Speed)}>
              <SelectTrigger className="w-24" aria-label={t('player.speed')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SPEEDS.map((s) => (
                  <SelectItem key={s} value={String(s)}>
                    {s}×
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-t border-border pt-3 text-xs leading-4 text-muted-foreground">
          <p className="min-w-0 flex-1 text-pretty">{t('player.keys')}</p>
          {wall && (
            <span className="whitespace-nowrap tabular-nums" title={t('player.wallHint')}>
              {wall}
            </span>
          )}
        </div>
      </div>

      <div className="shrink-0">
        <SectionPanel icon={<Search />} title={t('player.search.title')} bodyClassName="gap-3">
          <Label htmlFor="player-search" className="sr-only">
            {t('player.search.title')}
          </Label>
          <SearchInput
            id="player-search"
            value={query}
            placeholder={t('player.search.placeholder')}
            onValueChange={setQuery}
          />
          {query.trim() && (
            <p role="status" className="text-xs leading-4 text-muted-foreground">
              {hits.length ? t('player.search.hits', { n: hits.length }) : t('player.search.none')}
            </p>
          )}
          {hits.length > 0 && (
            <ul className="sh-scroll flex max-h-64 flex-col divide-y divide-border overflow-y-auto rounded-xl border border-border">
              {hits.map((hit) => {
                const at = timeline.times[hit.eventIndex] ?? 0;
                return (
                  <li key={hit.offset}>
                    <button
                      type="button"
                      className="flex w-full items-baseline gap-3 px-4 py-2 text-left text-sm hover:bg-muted/50 focus-visible:bg-selection focus-visible:outline-none"
                      onClick={() => jump(at)}
                    >
                      <span className="w-12 shrink-0 font-mono text-mono text-muted-foreground tabular-nums">
                        {formatClock(at)}
                      </span>
                      <span className="min-w-0 truncate font-mono text-mono">
                        <span className="text-muted-foreground">{hit.before}</span>
                        <mark className="rounded-sm bg-warning/30 text-foreground">
                          {hit.match}
                        </mark>
                        <span className="text-muted-foreground">{hit.after}</span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </SectionPanel>
      </div>

      {markers.length > 0 && (
        <div className="shrink-0">
          <SectionPanel
            flush
            icon={<Bookmark />}
            title={t('player.markers')}
            subtitle={t('player.markers.hint')}
          >
            <ul className="sh-scroll flex max-h-64 flex-col divide-y divide-border overflow-y-auto">
              {markers.map((m) => (
                <li key={m.index}>
                  <button
                    type="button"
                    className="flex w-full items-baseline gap-3 px-4 py-2 text-left text-sm hover:bg-muted/50 focus-visible:bg-selection focus-visible:outline-none"
                    onClick={() => jump(timeline.times[m.index] ?? 0)}
                  >
                    <span className="w-12 shrink-0 font-mono text-mono text-muted-foreground tabular-nums">
                      {formatClock(timeline.times[m.index] ?? 0)}
                    </span>
                    <span className="min-w-0 font-mono text-mono break-all">{m.data}</span>
                  </button>
                </li>
              ))}
            </ul>
          </SectionPanel>
        </div>
      )}

      {inputs.length > 0 && (
        <div className="shrink-0">
          <SectionPanel
            flush
            icon={<Keyboard />}
            title={t('player.input.title', { n: inputs.length })}
            actions={
              <Button variant="outline" onClick={() => setShowInput((v) => !v)}>
                {showInput ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
                {showInput ? t('player.input.hide') : t('player.input.show')}
              </Button>
            }
          >
            <p className="px-4 py-3 text-xs leading-4 text-pretty text-muted-foreground">
              {t('player.input.hint')}
            </p>
            {showInput && (
              <ul className="sh-scroll flex max-h-64 flex-col divide-y divide-destructive/20 overflow-y-auto border-t border-destructive/30 bg-destructive/5">
                {inputs.map((k) => (
                  <li key={k.index}>
                    <button
                      type="button"
                      className="flex w-full items-baseline gap-3 px-4 py-2 text-left text-sm hover:bg-destructive/10 focus-visible:bg-selection focus-visible:outline-none"
                      onClick={() => jump(timeline.times[k.index] ?? 0)}
                    >
                      <span className="w-12 shrink-0 font-mono text-mono text-muted-foreground tabular-nums">
                        {formatClock(timeline.times[k.index] ?? 0)}
                      </span>
                      <span className="shrink-0 rounded-md bg-destructive/15 px-1.5 text-xs font-medium text-destructive">
                        {t('player.input.mark')}
                      </span>
                      <span className="min-w-0 font-mono text-mono break-all">
                        {describeInput(k.data)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </SectionPanel>
        </div>
      )}
    </div>
  );
}

function IntegrityLine({
  integrity,
  loading,
}: {
  integrity: RecordingIntegrity | undefined;
  loading: boolean;
}) {
  if (loading) return <span className="text-muted-foreground">{t('ui.loading')}</span>;
  switch (integrity?.state) {
    case 'agrees':
      return <span className="text-success">{t('player.chain.agrees')}</span>;
    case 'differs':
      return <span className="font-medium text-destructive">{t('player.chain.differs')}</span>;
    case 'broken':
      return (
        <span className="font-medium text-destructive">
          {t('player.chain.broken', { seq: integrity.seq })}
        </span>
      );
    default:
      return <span className="text-muted-foreground">{t('player.chain.unknown')}</span>;
  }
}

function MetadataPanel({
  session: s,
  load,
  integrity,
  auditLoading,
  downloadUrl,
}: {
  session: GatewaySession;
  load: Load;
  integrity: RecordingIntegrity | undefined;
  auditLoading: boolean;
  downloadUrl: string | null;
}) {
  const ready = load.phase === 'ready' ? load : undefined;
  const header = ready?.cast.header;
  const localSha = ready?.sha256 ?? null;
  const match = localSha && s.recordingSha256 ? localSha === s.recordingSha256 : null;
  return (
    <aside className="min-w-0" aria-label={t('player.meta')}>
      <SectionPanel
        icon={<Film />}
        title={t('player.meta')}
        bodyClassName="gap-4"
        footer={
          downloadUrl && (
            <>
              <p className="min-w-0 flex-1 text-xs leading-4 text-pretty text-muted-foreground">
                {t('player.downloadHint')}
              </p>
              <a
                href={downloadUrl}
                download={`session-${s.id}.cast`}
                className={buttonVariants({ variant: 'outline', size: 'lg' })}
              >
                <Download aria-hidden />
                {t('player.download')}
              </a>
            </>
          )
        }
      >
        <DetailsList
          layout="rows"
          className="-my-2 shrink-0"
          items={[
            { label: t('sessions.col.status'), value: <SessionStatusBadge session={s} /> },
            { label: t('sessions.col.member'), value: s.memberLogin },
            { label: t('sessions.device'), value: s.deviceName },
            {
              label: t('sessions.col.target'),
              value: (
                <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
                  <EnvBadge env={s.environment} />
                  <span className="font-mono text-mono break-all">
                    {s.osUser}@{s.serverName}
                  </span>
                </span>
              ),
            },
            { label: t('sessions.col.gateway'), value: s.gatewayName || s.gatewayId },
            {
              label: t('sessions.col.started'),
              value: <span className="tabular-nums">{formatTime(s.startedAt)}</span>,
            },
            {
              label: t('sessions.ended'),
              value: <span className="tabular-nums">{formatTime(s.endedAt)}</span>,
            },
            {
              label: t('sessions.col.endReason'),
              value: s.status === 'live' ? '—' : endReasonText(s.endReason),
            },
            {
              label: t('player.size'),
              value: t('sessions.recordingSize', {
                size: formatBytes(s.recordingBytes),
                chunks: s.recordingChunks,
              }),
            },
            {
              label: t('player.keystrokes'),
              value: s.recordInput ? (
                <span className="font-medium text-destructive">{t('player.keystrokes.yes')}</span>
              ) : (
                t('player.keystrokes.no')
              ),
            },
            header && {
              label: t('player.terminalSize'),
              value: `${header.width}×${header.height}${header.env?.TERM ? ` · ${header.env.TERM}` : ''}`,
              mono: true,
            },
            header?.title ? { label: t('player.castTitle'), value: header.title } : null,
            {
              label: t('player.chain'),
              value: <IntegrityLine integrity={integrity} loading={auditLoading} />,
            },
            ready && {
              label: t('player.localSha'),
              value:
                localSha === null ? (
                  <span className="text-muted-foreground">{t('player.localSha.partial')}</span>
                ) : match === null ? (
                  <span className="text-muted-foreground">{t('player.localSha.noReference')}</span>
                ) : match ? (
                  <span className="text-success">{t('player.localSha.match')}</span>
                ) : (
                  <span className="font-medium text-destructive">
                    {t('player.localSha.mismatch')}
                  </span>
                ),
            },
          ]}
        />
        {s.recordingSha256 ? (
          <div className="flex min-w-0 shrink-0 flex-col gap-1.5">
            <p className="text-sm leading-5 font-medium">{t('recordings.sha256')}</p>
            <CodeBlock value={s.recordingSha256} copyLabel={t('recordings.copySha')} />
            <p className="text-xs leading-4 text-muted-foreground">{t('player.shaHint')}</p>
          </div>
        ) : (
          <p className="text-xs leading-4 text-muted-foreground">{t('player.noSha')}</p>
        )}
        {localSha && localSha !== s.recordingSha256 && (
          <div className="flex min-w-0 shrink-0 flex-col gap-1.5">
            <p className="text-sm leading-5 font-medium">{t('player.localSha')}</p>
            <CodeBlock value={localSha} copyLabel={t('recordings.copySha')} />
          </div>
        )}
      </SectionPanel>
    </aside>
  );
}
