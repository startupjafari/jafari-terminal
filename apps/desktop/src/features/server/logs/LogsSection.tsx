import { useEffect, useMemo, useState } from 'react';
import {
  CaseSensitive,
  Download,
  Eraser,
  FilterX,
  Layers,
  Pause,
  Play,
  Regex,
  RotateCw,
  ScrollText,
  SearchX,
  Square,
  WrapText,
  X,
} from 'lucide-react';
import type { LogLevel } from '@jafari-terminal/shared-types';

import { Button, IconButton } from '../../../components/Button';
import { Choice } from '../../../components/Choice';
import { saveFile } from '../../../ipc/dialog';
import { describeError } from '../../../ipc/errors';
import { t, type MessageKey } from '../../../shared/i18n';
import { cn } from '../../../shared/lib/utils';
import { EmptyState } from '../../../shared/ui/empty-state';
import { ErrorState } from '../../../shared/ui/error-state';
import { Input } from '../../../shared/ui/input';
import { SearchInput } from '../../../shared/ui/search-input';
import { Panel, PanelLayout } from '../../../shared/ui/panel';
import { ControlSizeProvider } from '../../../shared/ui/control-size-context';
import { ListSkeleton, TextSkeleton } from '../../../shared/ui/skeletons';
import { SplitPane } from '../../../shared/ui/split-pane';
import { StatusIndicator, type Status } from '../../../shared/ui/status-indicator';
import {
  Toolbar,
  ToolbarActions,
  ToolbarGroup,
  type ToolbarAction,
} from '../../../shared/ui/toolbar';
import { toast } from '../../../stores/toasts';
import { useCapabilities } from '../capabilities';
import { SudoPicker } from '../docker/shared';
import type { SectionViewProps } from '../sections';
import { logsApi } from './api';
import { compileFilter, filterLines, LEVELS, type LevelKey, type UiLine } from './buffer';
import { exportLine, LEVEL_CLASS, LEVEL_LABEL, stackAfter } from './format';
import { FilterMenu } from './FilterMenu';
import { forgetLogScroll, LineDetails, LogView } from './LogView';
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

/** Wrapping long lines: one choice for every tab, remembered on this computer. */
const WRAP_KEY = 'jafari-terminal.logs.wrap';
function readWrap(): boolean {
  try {
    return localStorage.getItem(WRAP_KEY) === '1';
  } catch {
    return false;
  }
}

/** A tab's filters and pause, kept while another tab is shown (the view remounts). */
interface TabUi {
  text: string;
  regex: boolean;
  caseSensitive: boolean;
  levels: ReadonlySet<LevelKey>;
  hidden: ReadonlySet<number>;
  range: Range;
  from: string;
  to: string;
  paused: UiLine[] | null;
  selected: string | null;
}
const tabUi = new Map<string, TabUi>();
const freshUi = (): TabUi => ({
  text: '',
  regex: false,
  caseSensitive: false,
  levels: new Set(LEVELS),
  hidden: new Set(),
  range: '',
  from: '',
  to: '',
  paused: null,
  selected: null,
});

/** The stream state as a status mark: shape and colour, with its name as the title. */
const STREAM_STATUS: Record<StreamState['status'], Status> = {
  live: 'ok',
  starting: 'connecting',
  failed: 'error',
  done: 'stopped',
  stopped: 'stopped',
};
const streamLabel = (st: StreamState) => t(`logs.status.${st.status}` as MessageKey);

/**
 * Log Viewer (ТЗ §12, UI v3 §21): sources on the left (systemd journal, files, Docker;
 * a search over them; the source options), tabs of live streams on the right. Each tab
 * reads one or more sources (merged by time), keeps a bounded buffer (50 000 lines /
 * 16 M characters, oldest first) and shows it virtualized, with search (text or regular
 * expression), level, time and source filters, follow/pause, «new lines», wrapping and
 * export. A tab keeps its filters and scroll position while another is shown. Streams
 * keep running while the section is hidden and stop when their tab closes.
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

  // A closed tab's view state and scroll position go with it.
  useEffect(() => {
    for (const id of tabUi.keys())
      if (!tabs[id]) {
        tabUi.delete(id);
        forgetLogScroll(id);
      }
  }, [tabs]);

  // While the server's capabilities are being found out, the layout is already the real
  // one (sources panel + log panel), with skeletons of the source list and of the lines.
  const picker = !caps ? (
    <ListSkeleton rows={12} />
  ) : (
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

  const tabRow = (
    <div
      role="tablist"
      aria-label={t('logs.tabs')}
      className="flex h-(--h-toolbar) shrink-0 items-center gap-1 overflow-x-auto px-(--pad-x)"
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
      {list.length === 0 && (
        <span className="px-1 text-caption text-subtle-foreground">
          {t('ui3.system.logs.noTabs')}
        </span>
      )}
      {compact && (
        <Button variant="ghost" className="ml-auto" onClick={() => setShowSources((v) => !v)}>
          {showSources ? t('logs.hideSources') : t('logs.addSource')}
        </Button>
      )}
    </div>
  );

  const main = !caps ? (
    <TextSkeleton lines={24} />
  ) : compact && (showSources || !active) ? (
    <div className="flex min-h-0 flex-1 flex-col">{picker}</div>
  ) : active ? (
    <TabView key={active.id} tab={active} />
  ) : (
    <EmptyState icon={<ScrollText />} title={t('logs.empty')} description={t('logs.emptyHint')} />
  );

  // The log view: its tabs on top, the lines edge to edge in the panel.
  const view = (
    <Panel aria-label={t('ui3.system.logs.view')} toolbar={tabRow} className="flex-1">
      {main}
    </Panel>
  );

  if (compact) {
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
        <PanelLayout>{view}</PanelLayout>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-background">
      <PanelLayout>
        <SplitPane
          direction="horizontal"
          gap
          id="server.logs.sources"
          defaultSize={288}
          minSize={220}
          maxSize={480}
          minOtherSize={440}
          label={t('logs.sources')}
          className="min-h-0 flex-1"
          firstClassName="flex flex-col"
          secondClassName="flex flex-col"
        >
          <Panel
            aria-label={t('logs.sources')}
            title={t('logs.sources')}
            toolbar={
              <div className="flex min-h-(--h-toolbar) items-center px-(--pad-x) py-1">
                <SudoPicker sessionId={sessionId} />
              </div>
            }
            className="flex-1"
          >
            {picker}
          </Panel>
          {view}
        </SplitPane>
      </PanelLayout>
    </div>
  );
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
    // A tab is as high as the bar's controls (`--h-control`); its close button is row-sized.
    <div
      className={cn(
        'flex h-(--h-control) max-w-64 shrink-0 items-center gap-1 rounded-lg pr-1 pl-2 text-body',
        active ? 'bg-selection text-foreground' : 'text-muted-foreground hover:bg-accent',
      )}
    >
      <button
        type="button"
        role="tab"
        aria-selected={active}
        onClick={onSelect}
        className="flex min-w-0 items-center gap-1.5"
        title={tab.sources.map((s) => s.title).join(' + ')}
      >
        {tab.streams.map((st, i) => (
          <StatusIndicator
            key={i}
            status={STREAM_STATUS[st.status]}
            title={`${tab.sources[i]?.title ?? ''}: ${streamLabel(st)}`}
          />
        ))}
        <span className="truncate">{tab.title}</span>
      </button>
      <ControlSizeProvider size="sm">
        <IconButton
          label={t('logs.closeTab')}
          icon={<X className="size-(--icon-sm)" />}
          onClick={onClose}
        />
      </ControlSizeProvider>
    </div>
  );
}

function TabView({ tab }: { tab: LogTab }) {
  // Re-render on every buffer change of this tab.
  const version = useLogs((s) => s.tabs[tab.id]?.version ?? 0);
  const [ui, setUi] = useState<TabUi>(() => tabUi.get(tab.id) ?? freshUi());
  const patch = (p: Partial<TabUi> | ((u: TabUi) => Partial<TabUi>)) =>
    setUi((u) => {
      const next = { ...u, ...(typeof p === 'function' ? p(u) : p) };
      tabUi.set(tab.id, next);
      return next;
    });
  const { text, regex, caseSensitive, levels, hidden, range, from, to, paused, selected } = ui;
  const [wrap, setWrapState] = useState(readWrap);
  const setWrap = (v: boolean) => {
    setWrapState(v);
    try {
      localStorage.setItem(WRAP_KEY, v ? '1' : '0');
    } catch {
      // Storage unavailable: the choice lasts for this run.
    }
  };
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
  const titles = useMemo(() => tab.sources.map((s) => s.title), [tab.sources]);
  const selIndex = selected ? all.findIndex((l) => l.key === selected) : -1;
  const selLine = selIndex >= 0 ? all[selIndex]! : null;
  const running = tab.streams.some((s) => s.status === 'live' || s.status === 'starting');
  const dropped = tab.streams.reduce((n, s) => n + s.dropped, 0);
  const failed = tab.streams.find((s) => s.status === 'failed');

  const toggleLevel = (l: LevelKey) =>
    patch((u) => {
      const n = new Set(u.levels);
      if (n.has(l)) n.delete(l);
      else n.add(l);
      return { levels: n };
    });
  const toggleSource = (i: number) =>
    patch((u) => {
      const n = new Set(u.hidden);
      if (n.has(i)) n.delete(i);
      else n.add(i);
      return { hidden: n };
    });
  const filtered = text !== '' || levels.size < LEVELS.length || hidden.size > 0 || range !== '';
  const resetFilters = () =>
    patch({ text: '', levels: new Set(LEVELS), hidden: new Set(), range: '', from: '', to: '' });
  const starting = tab.streams.some((s) => s.status === 'starting');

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

  const actions: ToolbarAction[] = [
    {
      id: 'pause',
      label: paused ? t('logs.resume') : t('logs.pause'),
      icon: paused ? <Play /> : <Pause />,
      iconOnly: true,
      pinned: true,
      pressed: !!paused,
      onSelect: () => patch((u) => ({ paused: u.paused ? null : [...tab.buffer.lines] })),
    },
    running
      ? {
          id: 'stop',
          label: t('logs.stop'),
          icon: <Square />,
          iconOnly: true,
          onSelect: () => useLogs.getState().stop(tab.id),
        }
      : {
          id: 'restart',
          label: t('logs.restart'),
          icon: <RotateCw />,
          iconOnly: true,
          onSelect: () => {
            patch({ paused: null });
            useLogs.getState().restart(tab.id);
          },
        },
    {
      id: 'wrap',
      label: t('ui3.system.logs.wrap'),
      icon: <WrapText />,
      iconOnly: true,
      pressed: wrap,
      onSelect: () => setWrap(!wrap),
    },
    {
      id: 'clear',
      label: t('logs.clear'),
      icon: <Eraser />,
      iconOnly: true,
      onSelect: () => {
        patch({ paused: null });
        useLogs.getState().clear(tab.id);
      },
    },
    {
      id: 'export',
      label: t('logs.export'),
      icon: <Download />,
      iconOnly: true,
      disabled: !shown.length,
      onSelect: () => void doExport(),
    },
  ];

  // The body: the first lines on their way — a text skeleton; none at all — an empty
  // state; some, all hidden by the filters — «nothing by filter» with a reset.
  const body =
    shown.length > 0 ? (
      <LogView
        lines={shown}
        matcher={filter.matcher}
        sourceTitles={multi ? titles : null}
        selected={selected}
        onSelect={(k) => patch((u) => ({ selected: u.selected === k ? null : k }))}
        wrap={wrap}
        scrollKey={tab.id}
      />
    ) : all.length === 0 && starting ? (
      <TextSkeleton lines={24} />
    ) : all.length === 0 || (paused && paused.length === 0) ? (
      failed ? (
        // The failure is said above; the space stays the log's.
        <div className="min-h-0 flex-1" />
      ) : (
        <EmptyState
          icon={<ScrollText />}
          title={t('ui4.logs.noLines')}
          description={t('ui4.logs.noLinesHint')}
        />
      )
    ) : (
      <EmptyState
        icon={<SearchX />}
        title={t('ui4.logs.noMatch')}
        description={t('ui4.logs.noMatchHint', { n: (paused ?? all).length })}
        action={
          filtered ? (
            <Button icon={<FilterX size={16} />} onClick={resetFilters}>
              {t('ui4.logs.resetFilters')}
            </Button>
          ) : undefined
        }
      />
    );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* One bar, one control height (`--h-control`): search, its modes, the level and
          source filters, the time range; the stream's actions fold into «…» when narrow. */}
      <Toolbar label={t('ui3.system.logs.toolbar')}>
        <SearchInput
          value={text}
          onValueChange={(v) => patch({ text: v })}
          placeholder={regex ? t('logs.searchRegex') : t('logs.search')}
          aria-label={t('logs.search')}
          aria-invalid={!!filter.error}
          title={filter.error ?? undefined}
          spellCheck={false}
          className={cn('w-64 min-w-24 shrink', filter.error && '[&_input]:border-destructive')}
        />
        <ToolbarGroup className="shrink-0">
          <IconButton
            label={t('logs.regex')}
            pressed={regex}
            icon={<Regex />}
            onClick={() => patch((u) => ({ regex: !u.regex }))}
          />
          <IconButton
            label={t('logs.caseSensitive')}
            pressed={caseSensitive}
            icon={<CaseSensitive />}
            onClick={() => patch((u) => ({ caseSensitive: !u.caseSensitive }))}
          />
        </ToolbarGroup>
        <FilterMenu
          label={t('logs.levels')}
          allLabel={t('ui4.logs.showAll')}
          options={LEVELS.map((l) => ({
            id: l,
            text: l === 'none' ? t('logs.noLevel') : LEVEL_LABEL[l as LogLevel],
            label: (
              <span
                className={cn(
                  'font-mono text-mono',
                  l === 'none' ? 'text-muted-foreground' : LEVEL_CLASS[l as LogLevel],
                )}
              >
                {l === 'none' ? t('logs.noLevel') : LEVEL_LABEL[l as LogLevel]}
              </span>
            ),
            on: levels.has(l),
          }))}
          onToggle={(id) => toggleLevel(id as LevelKey)}
          onAll={() => patch({ levels: new Set(LEVELS) })}
        />
        {multi && (
          <FilterMenu
            label={t('logs.sourceFilter')}
            icon={<Layers size={16} />}
            allLabel={t('ui4.logs.showAll')}
            options={tab.sources.map((s, i) => ({
              id: String(i),
              text: s.title,
              label: <span className="truncate">{s.title}</span>,
              icon: (
                <StatusIndicator
                  status={STREAM_STATUS[tab.streams[i]!.status]}
                  title={streamLabel(tab.streams[i]!)}
                />
              ),
              on: !hidden.has(i),
            }))}
            onToggle={(id) => toggleSource(Number(id))}
            onAll={() => patch({ hidden: new Set() })}
          />
        )}
        <Choice<Range>
          className="w-36 min-w-24 shrink"
          label={t('logs.range')}
          value={range}
          onChange={(v) => patch({ range: v })}
          options={RANGES.map((r) => ({ value: r, label: rangeLabel(r) }))}
        />
        <ToolbarActions align="end" actions={actions} />
      </Toolbar>
      {range === 'custom' && (
        // The custom interval on a bar of its own: two date fields do not fit the main one.
        <Toolbar label={t('logs.range')}>
          <label className="flex min-w-0 items-center gap-2 text-caption text-muted-foreground">
            {t('logs.from')}
            <Input
              type="datetime-local"
              step={1}
              className="w-52 min-w-0 shrink"
              aria-label={t('logs.from')}
              value={from}
              onChange={(e) => patch({ from: e.target.value })}
            />
          </label>
          <label className="flex min-w-0 items-center gap-2 text-caption text-muted-foreground">
            {t('logs.to')}
            <Input
              type="datetime-local"
              step={1}
              className="w-52 min-w-0 shrink"
              aria-label={t('logs.to')}
              value={to}
              onChange={(e) => patch({ to: e.target.value })}
            />
          </label>
        </Toolbar>
      )}
      {paused && (
        <p
          role="status"
          className="flex min-h-(--h-xs) shrink-0 items-center border-b border-border bg-muted px-(--pad-x) text-caption"
        >
          {t('logs.pausedNote', { n: newWhilePaused })}
        </p>
      )}
      {failed && (
        <ErrorState
          variant="inline"
          title={t('logs.streamFailed')}
          message={
            (failed.error ?? '') +
            (failed.errorCode === 'remote.permission_denied' ||
            failed.errorCode === 'remote.sudo_denied'
              ? ` — ${t('logs.trySudo')}`
              : '')
          }
          onRetry={() => {
            patch({ paused: null });
            useLogs.getState().restart(tab.id);
          }}
          retryLabel={t('logs.restart')}
          className="shrink-0 rounded-none border-x-0 border-t-0"
        />
      )}
      {body}
      {selLine && (
        <LineDetails
          line={selLine}
          stack={stackAfter(all, selIndex)}
          source={multi ? (titles[selLine.src] ?? null) : null}
          onClose={() => patch({ selected: null })}
        />
      )}
      {/* The panel's footer row: the counters of this tab. */}
      <footer className="flex min-h-(--h-md) shrink-0 items-center gap-3 overflow-hidden border-t border-border px-(--pad-x) text-caption whitespace-nowrap text-muted-foreground tabular-nums">
        <span>{t('logs.count', { shown: shown.length, total: all.length })}</span>
        {tab.buffer.evicted > 0 && <span>{t('logs.evicted', { n: tab.buffer.evicted })}</span>}
        {dropped > 0 && <span className="text-warning">{t('logs.dropped', { n: dropped })}</span>}
        {range !== '' && <span>{t('logs.timeNote')}</span>}
        <span className="ml-auto flex items-center gap-1.5">{streamSummary(tab)}</span>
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
