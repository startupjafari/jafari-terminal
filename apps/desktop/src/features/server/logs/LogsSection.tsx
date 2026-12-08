import { useEffect, useMemo, useState } from 'react';
import {
  CaseSensitive,
  Download,
  Eraser,
  Pause,
  Play,
  Regex,
  RotateCw,
  ScrollText,
  Square,
  X,
} from 'lucide-react';
import type { LogLevel } from '@jafari-terminal/shared-types';

import { Button, IconButton, Spinner } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { saveFile } from '../../../ipc/dialog';
import { describeError } from '../../../ipc/errors';
import { t } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { EmptyState } from '../../../shared/ui/empty-state';
import { Input } from '../../../shared/ui/input';
import { toast } from '../../../stores/toasts';
import { useCapabilities } from '../capabilities';
import { SudoPicker } from '../docker/shared';
import type { SectionViewProps } from '../sections';
import { logsApi } from './api';
import { compileFilter, filterLines, LEVELS, type LevelKey, type UiLine } from './buffer';
import { exportLine, LEVEL_CLASS, LEVEL_LABEL, stackAfter } from './format';
import { LineDetails, LogView } from './LogView';
import { SourcePicker } from './SourcePicker';
import { openLogTab, useLogs, type LogTab, type StreamState } from './store';
// ── s7a: links ──
import { useIntent } from '../links/links';
import { logSourceOf, logTitleOf } from '../links/model';
// ── end s7a ──

const RANGES = ['', '5', '15', '60', '360', '1440', 'custom'] as const;
type Range = (typeof RANGES)[number];

const rangeLabel = (r: Range): string =>
  r === ''
    ? t('logs.range.all')
    : r === 'custom'
      ? t('logs.range.custom')
      : t('logs.range.last', {
          n: Number(r) >= 60 ? `${Number(r) / 60} ${t('logs.unit.h')}` : `${r} ${t('logs.unit.m')}`,
        });

/** `datetime-local` value → ms (the viewer's local time). */
const fromLocal = (v: string): number | null => (v ? new Date(v).getTime() : null);

/**
 * Log Viewer (ТЗ §12): sources on the left, tabs of live streams on the
 * right. Each tab reads one or more sources (merged by time), keeps a
 * bounded buffer and shows it virtualized, with search (text or regular
 * expression), level, time and source filters, pause, auto-scroll, JSON and
 * stack-trace highlighting and export. Streams keep running while the
 * section is hidden and stop when their tab closes (or the session does).
 */
export default function LogsSection({ sessionId, tabId, compact }: SectionViewProps) {
  // ── s7a: links ── (a link opens its source, or the tab following it)
  useIntent(tabId, 'logs', (i) => {
    if (i.source) openLogTab(sessionId, logSourceOf(i.source), i.title ?? logTitleOf(i.source));
  });
  // ── end s7a ──
  const entry = useCapabilities((s) => s.bySession[sessionId]);
  const caps = entry && 'caps' in entry ? entry.caps : undefined;
  const order = useLogs((s) => s.order[sessionId]);
  const activeId = useLogs((s) => s.active[sessionId]);
  const tabs = useLogs((s) => s.tabs);
  const list = (order ?? []).map((id) => tabs[id]).filter((x): x is LogTab => !!x);
  const active = activeId ? tabs[activeId] : undefined;
  const [showSources, setShowSources] = useState(true);

  if (!caps) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
        <Spinner />
        {t('caps.detecting')}
      </div>
    );
  }

  const picker = (
    <SourcePicker
      sessionId={sessionId}
      caps={caps}
      canMerge={!!active}
      onOpen={(spec, merge) => {
        if (merge && active) useLogs.getState().addSource(active.id, spec);
        else useLogs.getState().open(sessionId, spec);
        if (compact) setShowSources(false);
      }}
    />
  );

  return (
    <div className="flex h-full min-h-0 bg-background">
      {!compact && (
        <aside
          aria-label={t('logs.sources')}
          className="flex w-72 shrink-0 flex-col border-r border-border"
        >
          <div className="flex items-center gap-2 border-b border-border px-3 py-2">
            <span className="flex-1 text-label">{t('logs.sources')}</span>
            <SudoPicker sessionId={sessionId} />
          </div>
          {picker}
        </aside>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <div
          role="tablist"
          aria-label={t('logs.tabs')}
          className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border px-2 py-1"
        >
          {list.map((tab) => (
            <TabButton
              key={tab.id}
              tab={tab}
              active={tab.id === active?.id}
              onSelect={() => useLogs.getState().setActive(sessionId, tab.id)}
              onClose={() => useLogs.getState().close(tab.id)}
            />
          ))}
          {compact && (
            <Button size="sm" variant="ghost" onClick={() => setShowSources((v) => !v)}>
              {showSources ? t('logs.hideSources') : t('logs.addSource')}
            </Button>
          )}
        </div>
        {compact && (showSources || !active) ? (
          <div className="min-h-0 flex-1">{picker}</div>
        ) : active ? (
          <TabView key={active.id} tab={active} />
        ) : (
          <EmptyState
            className="m-4"
            icon={<ScrollText size={24} />}
            title={t('logs.empty')}
            description={t('logs.emptyHint')}
          />
        )}
      </div>
    </div>
  );
}

function statusDot(st: StreamState): string {
  switch (st.status) {
    case 'live':
      return 'bg-success animate-pulse';
    case 'starting':
      return 'bg-warning';
    case 'failed':
      return 'bg-destructive';
    default:
      return 'bg-muted-foreground/50';
  }
}

function TabButton({
  tab,
  active,
  onSelect,
  onClose,
}: {
  tab: LogTab;
  active: boolean;
  onSelect: () => void;
  onClose: () => void;
}) {
  return (
    <div
      className={cn(
        'flex h-(--control-sm) shrink-0 items-center gap-1 rounded-md pr-1 pl-2 text-sm',
        active ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted',
      )}
    >
      <button
        type="button"
        role="tab"
        aria-selected={active}
        onClick={onSelect}
        className="flex max-w-56 items-center gap-2"
        title={tab.sources.map((s) => s.title).join(' + ')}
      >
        {tab.streams.map((st, i) => (
          <span key={i} aria-hidden className={cn('size-2 shrink-0 rounded-full', statusDot(st))} />
        ))}
        <span className="truncate">{tab.title}</span>
      </button>
      <IconButton label={t('logs.closeTab')} icon={<X size={14} />} onClick={onClose} />
    </div>
  );
}

function TabView({ tab }: { tab: LogTab }) {
  // Re-render on every buffer change of this tab.
  const version = useLogs((s) => s.tabs[tab.id]?.version ?? 0);
  const [text, setText] = useState('');
  const [regex, setRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [levels, setLevels] = useState<ReadonlySet<LevelKey>>(new Set(LEVELS));
  const [hidden, setHidden] = useState<ReadonlySet<number>>(new Set());
  const [range, setRange] = useState<Range>('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [paused, setPaused] = useState<UiLine[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // A relative range moves with the clock.
  useEffect(() => {
    if (range === '' || range === 'custom') return;
    const id = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(id);
  }, [range]);

  const filter = useMemo(
    () =>
      compileFilter({
        text,
        regex,
        caseSensitive,
        levels,
        hiddenSources: hidden,
        from:
          range === 'custom' ? fromLocal(from) : range === '' ? null : now - Number(range) * 60_000,
        to: range === 'custom' ? fromLocal(to) : null,
      }),
    [text, regex, caseSensitive, levels, hidden, range, from, to, now],
  );

  const all = tab.buffer.lines;
  const live = useMemo(
    () => filterLines(all, filter),
    // `version` changes when the buffer does (it is mutated in place).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [all, filter, version],
  );
  const shown = paused ? filterLines(paused, filter) : live;
  const newWhilePaused = paused ? Math.max(0, all.length - paused.length) : 0;

  const multi = tab.sources.length > 1;
  const titles = tab.sources.map((s) => s.title);
  const selIndex = selected ? all.findIndex((l) => l.key === selected) : -1;
  const selLine = selIndex >= 0 ? all[selIndex]! : null;
  const running = tab.streams.some((s) => s.status === 'live' || s.status === 'starting');
  const dropped = tab.streams.reduce((n, s) => n + s.dropped, 0);
  const failed = tab.streams.find((s) => s.status === 'failed');

  const toggleLevel = (l: LevelKey) =>
    setLevels((s) => {
      const n = new Set(s);
      if (n.has(l)) n.delete(l);
      else n.add(l);
      return n;
    });

  const doExport = async () => {
    try {
      const path = await saveFile({
        title: t('logs.export'),
        defaultPath: `${tab.title.replace(/[^\w.-]+/g, '_').slice(0, 60) || 'log'}.log`,
        filters: [{ name: 'Log', extensions: ['log', 'txt'] }],
      });
      if (!path) return;
      const body = shown
        .filter((l) => !l.note)
        .map((l) => exportLine(l, multi ? (titles[l.src] ?? null) : null))
        .join('\n');
      await logsApi.export(path, `${body}\n`);
      toast.success(t('logs.exported', { n: shown.length }));
    } catch (e) {
      toast.error(describeError(e));
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <div className="flex items-center gap-1">
          <Input
            size="sm"
            type="search"
            className={cn('w-64', filter.error && 'border-destructive')}
            placeholder={regex ? t('logs.searchRegex') : t('logs.search')}
            aria-label={t('logs.search')}
            aria-invalid={!!filter.error}
            title={filter.error ?? undefined}
            spellCheck={false}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <IconButton
            label={t('logs.regex')}
            aria-pressed={regex}
            className={cn(regex && 'bg-primary/10 text-primary')}
            icon={<Regex size={16} />}
            onClick={() => setRegex((v) => !v)}
          />
          <IconButton
            label={t('logs.caseSensitive')}
            aria-pressed={caseSensitive}
            className={cn(caseSensitive && 'bg-primary/10 text-primary')}
            icon={<CaseSensitive size={16} />}
            onClick={() => setCaseSensitive((v) => !v)}
          />
        </div>
        <div className="flex items-center gap-0.5" role="group" aria-label={t('logs.levels')}>
          {LEVELS.map((l) => (
            <button
              key={l}
              type="button"
              aria-pressed={levels.has(l)}
              onClick={() => toggleLevel(l)}
              className={cn(
                'rounded px-1.5 py-0.5 font-mono text-[11px] transition-opacity',
                l !== 'none' && LEVEL_CLASS[l as LogLevel],
                l === 'none' && 'text-muted-foreground',
                !levels.has(l) && 'line-through opacity-35',
              )}
            >
              {l === 'none' ? t('logs.noLevel') : LEVEL_LABEL[l as LogLevel]}
            </button>
          ))}
        </div>
        <Choice<Range>
          size="sm"
          className="w-36"
          label={t('logs.range')}
          value={range}
          onChange={setRange}
          options={RANGES.map((r) => ({ value: r, label: rangeLabel(r) }))}
        />
        {range === 'custom' && (
          <>
            <Input
              size="sm"
              type="datetime-local"
              step={1}
              className="w-48"
              aria-label={t('logs.from')}
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
            <Input
              size="sm"
              type="datetime-local"
              step={1}
              className="w-48"
              aria-label={t('logs.to')}
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </>
        )}
        <div className="ml-auto flex items-center gap-1">
          <IconButton
            label={paused ? t('logs.resume') : t('logs.pause')}
            icon={paused ? <Play size={16} /> : <Pause size={16} />}
            onClick={() => setPaused((p) => (p ? null : [...tab.buffer.lines]))}
          />
          {running ? (
            <IconButton
              label={t('logs.stop')}
              icon={<Square size={16} />}
              onClick={() => useLogs.getState().stop(tab.id)}
            />
          ) : (
            <IconButton
              label={t('logs.restart')}
              icon={<RotateCw size={16} />}
              onClick={() => {
                setPaused(null);
                useLogs.getState().restart(tab.id);
              }}
            />
          )}
          <IconButton
            label={t('logs.clear')}
            icon={<Eraser size={16} />}
            onClick={() => {
              setPaused(null);
              useLogs.getState().clear(tab.id);
            }}
          />
          <IconButton
            label={t('logs.export')}
            icon={<Download size={16} />}
            disabled={!shown.length}
            onClick={() => void doExport()}
          />
        </div>
      </div>
      {multi && (
        <div
          className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-3 py-1"
          role="group"
          aria-label={t('logs.sourceFilter')}
        >
          {tab.sources.map((s, i) => (
            <button
              key={i}
              type="button"
              aria-pressed={!hidden.has(i)}
              onClick={() =>
                setHidden((h) => {
                  const n = new Set(h);
                  if (n.has(i)) n.delete(i);
                  else n.add(i);
                  return n;
                })
              }
              className={cn(
                'flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-caption',
                hidden.has(i) && 'opacity-40',
              )}
            >
              <span aria-hidden className={cn('size-2 rounded-full', statusDot(tab.streams[i]!))} />
              {s.title}
            </button>
          ))}
        </div>
      )}
      {paused && (
        <p
          role="status"
          className="shrink-0 border-b border-border bg-muted px-3 py-1 text-caption"
        >
          {t('logs.pausedNote', { n: newWhilePaused })}
        </p>
      )}
      {failed && (
        <p
          role="alert"
          className="shrink-0 truncate border-b border-destructive/30 bg-destructive/10 px-3 py-1 text-caption text-destructive"
          title={failed.error ?? undefined}
        >
          {t('logs.streamFailed')}: {failed.error}
          {failed.errorCode === 'remote.permission_denied' ||
          failed.errorCode === 'remote.sudo_denied'
            ? ` — ${t('logs.trySudo')}`
            : ''}
        </p>
      )}
      <LogView
        lines={shown}
        matcher={filter.matcher}
        sourceTitles={multi ? titles : null}
        selected={selected}
        onSelect={(k) => setSelected((s) => (s === k ? null : k))}
      />
      {selLine && (
        <LineDetails
          line={selLine}
          stack={stackAfter(all, selIndex)}
          source={multi ? (titles[selLine.src] ?? null) : null}
          onClose={() => setSelected(null)}
        />
      )}
      <footer className="flex h-(--control-sm) shrink-0 items-center gap-3 border-t border-border px-3 text-caption text-muted-foreground tabular-nums">
        <span>{t('logs.count', { shown: shown.length, total: all.length })}</span>
        {tab.buffer.evicted > 0 && <span>{t('logs.evicted', { n: tab.buffer.evicted })}</span>}
        {dropped > 0 && (
          <span className="text-warning-foreground dark:text-warning">
            {t('logs.dropped', { n: dropped })}
          </span>
        )}
        {range !== '' && <span>{t('logs.timeNote')}</span>}
        <span className="ml-auto">{streamSummary(tab)}</span>
      </footer>
    </div>
  );
}

function streamSummary(tab: LogTab): string {
  const st = tab.streams;
  if (st.some((s) => s.status === 'starting')) return t('logs.status.starting');
  if (st.some((s) => s.status === 'live'))
    return tab.sources.some((s) => s.follow) ? t('logs.status.live') : t('logs.status.reading');
  if (st.some((s) => s.status === 'failed')) return t('logs.status.failed');
  if (st.every((s) => s.status === 'stopped')) return t('logs.status.stopped');
  return t('logs.status.done');
}
