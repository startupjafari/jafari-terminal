import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  ArrowLeft,
  Download,
  Eye,
  EyeOff,
  Pause,
  Play,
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
import { DetailRow, endReasonText, SessionStatusBadge } from '../components/gateway-bits';
import { Page, QueryView, Section } from '../components/page';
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
import { Button, buttonVariants } from '../ui/button';
import { EmptyState } from '../ui/empty-state';
import { ErrorState } from '../ui/error-state';
import { IconButton } from '../ui/icon-button';
import { Input } from '../ui/input';
import { Label } from '../ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select';
import { ToggleSwitch } from '../ui/toggle-switch';

const SEEK_STEP_SECS = 5;
/** How often the controls re-render while playing (the terminal itself is driven every frame). */
const CLOCK_MS = 100;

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
      actions={
        <>
          <Button variant="outline" onClick={() => navigate('/recordings')}>
            <ArrowLeft aria-hidden />
            {t('player.back')}
          </Button>
          {session && (
            <Button variant="outline" onClick={() => navigate(sessionPath(session.id))}>
              {t('player.sessionDetails')}
            </Button>
          )}
        </>
      }
    >
      <QueryView query={meta} skeletonRows={4}>
        {(s) =>
          s.recordingPurged ? (
            <EmptyState
              bordered
              fill={false}
              title={t('player.purged.title')}
              description={t('player.purged.description')}
            />
          ) : (
            <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1fr)_22rem]">
              <div className="flex min-w-0 flex-col gap-3">
                {load.phase === 'notice' && <AuditNotice session={s} onLoad={() => void start()} />}
                {load.phase === 'loading' && (
                  <p
                    role="status"
                    className="rounded-xl border border-border bg-card px-4 py-6 text-center text-body"
                  >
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
                    className="rounded-xl border border-border bg-card"
                  />
                )}
                {load.phase === 'ready' && (
                  <>
                    <LoadWarnings load={load} />
                    {load.cast.events.length === 0 ? (
                      <EmptyState bordered fill={false} title={t('player.empty')} />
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
            </div>
          )
        }
      </QueryView>
    </Page>
  );
}

function AuditNotice({ session, onLoad }: { session: GatewaySession; onLoad: () => void }) {
  return (
    <section
      aria-labelledby="player-notice"
      className="flex flex-col gap-3 rounded-xl border border-warning/40 bg-warning/10 p-4"
    >
      <h2 id="player-notice" className="flex items-center gap-2 text-heading">
        <ShieldAlert aria-hidden className="size-5 text-warning" />
        {t('player.notice.title')}
      </h2>
      <p className="text-body">{t('player.notice.audited')}</p>
      <p className="text-body">{t('player.notice.secrets')}</p>
      {session.recordInput && (
        <p className="text-body font-medium text-destructive">{t('player.notice.input')}</p>
      )}
      {session.status === 'live' && <p className="text-body">{t('player.notice.live')}</p>}
      <div>
        <Button onClick={onLoad}>
          <Play aria-hidden />
          {t('player.notice.load', { size: formatBytes(session.recordingBytes) })}
        </Button>
      </div>
    </section>
  );
}

function LoadWarnings({ load }: { load: Extract<Load, { phase: 'ready' }> }) {
  const { cast, streamError } = load;
  return (
    <>
      {cast.problem?.kind === 'too_large' && (
        <p
          role="alert"
          className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-body"
        >
          {t('player.tooLarge', { size: formatBytes(cast.problem.maxBytes) })}
        </p>
      )}
      {streamError !== undefined && (
        <p
          role="alert"
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-body"
        >
          {t('player.cutOff', { size: formatBytes(cast.bytes) })}
        </p>
      )}
      {cast.malformedCount > 0 && (
        <p role="note" className="text-caption text-warning">
          {t('player.malformed', {
            n: cast.malformedCount,
            lines: cast.malformedLines.slice(0, 5).join(', '),
          })}
        </p>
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
      fontSize: 13,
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
      className="flex min-w-0 flex-col gap-3 outline-none"
      onKeyDown={onKeyDown}
      tabIndex={-1}
      aria-label={t('player.region')}
      role="region"
    >
      <div
        className="min-w-0 overflow-auto rounded-xl border border-border p-2"
        style={{ background: TERMINAL_THEMES[dark ? 'dark' : 'light'].background }}
      >
        <div
          ref={host}
          tabIndex={0}
          aria-label={t('player.terminal', { cols: header.width, rows: header.height })}
          className="w-max outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      </div>

      <div className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3">
        <div className="flex items-center gap-3">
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
            className="h-2 min-w-0 flex-1 cursor-pointer accent-primary"
          />
          <span className="font-mono text-mono text-muted-foreground tabular-nums" aria-hidden>
            {formatClock(duration)}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <IconButton label={t('player.toStart')} icon={<SkipBack />} onClick={() => jump(0)} />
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
            onClick={() => jump(duration)}
          />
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
          <label className="inline-flex items-center gap-2 text-body" htmlFor="player-skip-idle">
            <ToggleSwitch id="player-skip-idle" checked={skipIdle} onChange={setSkipIdle} />
            {t('player.skipIdle')}
          </label>
          {wall && (
            <span
              className="ml-auto text-caption text-muted-foreground"
              title={t('player.wallHint')}
            >
              {wall}
            </span>
          )}
        </div>
        <p className="text-caption text-muted-foreground">{t('player.keys')}</p>
      </div>

      <Section title={t('player.search.title')}>
        <div className="flex flex-col gap-2">
          <Label htmlFor="player-search" className="sr-only">
            {t('player.search.title')}
          </Label>
          <Input
            id="player-search"
            value={query}
            placeholder={t('player.search.placeholder')}
            className="max-w-md"
            onChange={(e) => setQuery(e.target.value)}
          />
          {query.trim() && (
            <p role="status" className="text-caption text-muted-foreground">
              {hits.length ? t('player.search.hits', { n: hits.length }) : t('player.search.none')}
            </p>
          )}
          {hits.length > 0 && (
            <ul className="flex max-h-64 flex-col overflow-y-auto rounded-xl border border-border bg-card">
              {hits.map((hit) => {
                const at = timeline.times[hit.eventIndex] ?? 0;
                return (
                  <li key={hit.offset} className="border-b border-border last:border-b-0">
                    <button
                      type="button"
                      className="flex w-full items-baseline gap-3 px-3 py-1.5 text-left hover:bg-muted/60 focus-visible:bg-selection focus-visible:outline-none"
                      onClick={() => jump(at)}
                    >
                      <span className="font-mono text-mono text-muted-foreground tabular-nums">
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
        </div>
      </Section>

      {markers.length > 0 && (
        <Section title={t('player.markers')} description={t('player.markers.hint')}>
          <ul className="flex flex-col rounded-xl border border-border bg-card">
            {markers.map((m) => (
              <li key={m.index} className="border-b border-border last:border-b-0">
                <button
                  type="button"
                  className="flex w-full items-baseline gap-3 px-3 py-1.5 text-left hover:bg-muted/60 focus-visible:bg-selection focus-visible:outline-none"
                  onClick={() => jump(timeline.times[m.index] ?? 0)}
                >
                  <span className="font-mono text-mono text-muted-foreground tabular-nums">
                    {formatClock(timeline.times[m.index] ?? 0)}
                  </span>
                  <span className="font-mono text-mono">{m.data}</span>
                </button>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {inputs.length > 0 && (
        <Section
          title={t('player.input.title', { n: inputs.length })}
          description={t('player.input.hint')}
          actions={
            <Button variant="outline" onClick={() => setShowInput((v) => !v)}>
              {showInput ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
              {showInput ? t('player.input.hide') : t('player.input.show')}
            </Button>
          }
        >
          {showInput && (
            <ul className="flex max-h-64 flex-col overflow-y-auto rounded-xl border-2 border-destructive/50 bg-destructive/5">
              {inputs.map((k) => (
                <li key={k.index} className="border-b border-destructive/20 last:border-b-0">
                  <button
                    type="button"
                    className="flex w-full items-baseline gap-3 px-3 py-1 text-left hover:bg-destructive/10 focus-visible:bg-selection focus-visible:outline-none"
                    onClick={() => jump(timeline.times[k.index] ?? 0)}
                  >
                    <span className="font-mono text-mono text-muted-foreground tabular-nums">
                      {formatClock(timeline.times[k.index] ?? 0)}
                    </span>
                    <span className="rounded-sm bg-destructive/15 px-1 text-caption font-medium text-destructive">
                      {t('player.input.mark')}
                    </span>
                    <span className="font-mono text-mono">{describeInput(k.data)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Section>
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
    <aside className="flex min-w-0 flex-col gap-3" aria-label={t('player.meta')}>
      <dl className="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 gap-y-2 rounded-xl border border-border bg-card p-3">
        <DetailRow label={t('sessions.col.status')}>
          <SessionStatusBadge session={s} />
        </DetailRow>
        <DetailRow label={t('sessions.col.member')}>{s.memberLogin}</DetailRow>
        <DetailRow label={t('sessions.device')}>{s.deviceName}</DetailRow>
        <DetailRow label={t('sessions.col.target')}>
          <span className="inline-flex flex-wrap items-center gap-2">
            <EnvBadge env={s.environment} />
            <span className="font-mono text-mono">
              {s.osUser}@{s.serverName}
            </span>
          </span>
        </DetailRow>
        <DetailRow label={t('sessions.col.gateway')}>{s.gatewayName || s.gatewayId}</DetailRow>
        <DetailRow label={t('sessions.col.started')}>{formatTime(s.startedAt)}</DetailRow>
        <DetailRow label={t('sessions.ended')}>{formatTime(s.endedAt)}</DetailRow>
        <DetailRow label={t('sessions.col.endReason')}>
          {s.status === 'live' ? '—' : endReasonText(s.endReason)}
        </DetailRow>
        <DetailRow label={t('player.size')}>
          {t('sessions.recordingSize', {
            size: formatBytes(s.recordingBytes),
            chunks: s.recordingChunks,
          })}
        </DetailRow>
        <DetailRow label={t('player.keystrokes')}>
          {s.recordInput ? (
            <span className="font-medium text-destructive">{t('player.keystrokes.yes')}</span>
          ) : (
            t('player.keystrokes.no')
          )}
        </DetailRow>
        {header && (
          <>
            <DetailRow label={t('player.terminalSize')}>
              <span className="font-mono text-mono">
                {header.width}×{header.height}
                {header.env?.TERM ? ` · ${header.env.TERM}` : ''}
              </span>
            </DetailRow>
            {header.title && <DetailRow label={t('player.castTitle')}>{header.title}</DetailRow>}
          </>
        )}
        <DetailRow label={t('player.chain')}>
          <IntegrityLine integrity={integrity} loading={auditLoading} />
        </DetailRow>
        {ready && (
          <DetailRow label={t('player.localSha')}>
            {localSha === null ? (
              <span className="text-muted-foreground">{t('player.localSha.partial')}</span>
            ) : match === null ? (
              <span className="text-muted-foreground">{t('player.localSha.noReference')}</span>
            ) : match ? (
              <span className="text-success">{t('player.localSha.match')}</span>
            ) : (
              <span className="font-medium text-destructive">{t('player.localSha.mismatch')}</span>
            )}
          </DetailRow>
        )}
      </dl>
      {s.recordingSha256 ? (
        <div className="flex flex-col gap-1">
          <p className="text-label">{t('recordings.sha256')}</p>
          <CodeBlock value={s.recordingSha256} copyLabel={t('recordings.copySha')} />
          <p className="text-caption text-muted-foreground">{t('player.shaHint')}</p>
        </div>
      ) : (
        <p className="text-caption text-muted-foreground">{t('player.noSha')}</p>
      )}
      {localSha && localSha !== s.recordingSha256 && (
        <div className="flex flex-col gap-1">
          <p className="text-label">{t('player.localSha')}</p>
          <CodeBlock value={localSha} copyLabel={t('recordings.copySha')} />
        </div>
      )}
      {downloadUrl && (
        <div className="flex flex-col gap-1">
          <a
            href={downloadUrl}
            download={`session-${s.id}.cast`}
            className={cn(buttonVariants({ variant: 'outline', size: 'md' }), 'self-start')}
          >
            <Download aria-hidden />
            {t('player.download')}
          </a>
          <p className="text-caption text-muted-foreground">{t('player.downloadHint')}</p>
        </div>
      )}
    </aside>
  );
}
