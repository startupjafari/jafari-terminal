import { Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Columns2,
  LayoutPanelTop,
  Pin,
  ServerOff,
  Settings2,
  SquareTerminal,
} from 'lucide-react';
import type { SessionInfo } from '@jafari-terminal/shared-types';

import { contextMenuHandlers, type CtxItem } from '../../app/contextMenu';
import { Spinner } from '../../components/Button';
import { Dialog, DialogActions } from '../../components/Dialog';
import { MenuButton, type MenuEntry } from '../../components/Menu';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { Checkbox } from '../../shared/ui/checkbox';
import { EmptyState } from '../../shared/ui/empty-state';
import { Panel, PanelLayout } from '../../shared/ui/panel';
import { TableSkeleton } from '../../shared/ui/skeletons';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../shared/ui/tooltip';
import { useLayout } from '../../stores/layout';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import type { TerminalTab } from '../workspace/layout';
import { useCapabilities } from './capabilities';
// ── s7b: smart visualization ──
import { SmartVizHint } from '../smartviz/SmartVizHint';
// ── end s7b ──
import {
  EnvironmentBadge,
  EnvironmentGlow,
  EnvironmentGlowFrame,
  useSessionEnvironment,
} from './environment';
import { HYBRID_DEFAULT, HYBRID_FILES, sideSection, tabMode, tabSection } from './mode';
// ── s7d ──
import { HybridColumn, HybridFiles } from './HybridPanes';
// ── end s7d ──
import {
  arrange,
  fitSections,
  sectionById,
  SECTIONS,
  sectionState,
  useSectionPrefs,
  type SectionDef,
} from './sections';
import { SectionBoundary } from './SectionBoundary';

/**
 * The SSH session a terminal tab works with: its focused pane's, when that
 * pane is (or will be) an SSH one. A local pane focused → no server.
 */
export function useTabServer(tab: TerminalTab): SessionInfo | null {
  const sessionId = useLayout((s) => s.layout.panes[tab.activePane]?.sessionId ?? null);
  const session = useSessions((s) => (sessionId ? s.sessions[sessionId] : undefined));
  return session?.kind.type === 'ssh' ? session : null;
}

/**
 * Server Workspace (ТЗ §3, §28): a terminal tab whose focused pane is an SSH
 * session gets the server's section bar; the panes stay mounted below it
 * whatever section is open, so switching sections or modes never touches
 * the SSH connection or the shell. Everything under the bar glows in the
 * server's environment colour as one area (ADR-0039), the same in every
 * section; the panes inside do not add a glow of their own.
 */
export function ServerWorkspace({ tab, children }: { tab: TerminalTab; children: ReactNode }) {
  const server = useTabServer(tab);
  const mode = tabMode(tab);
  const section = tabSection(tab);
  const env = useSessionEnvironment(server?.id);
  if (!server || mode === 'classic') return <>{children}</>;
  // ── s7d: hybrid = terminal + files + chosen module + server state (ТЗ §28) ──
  if (mode === 'hybrid') {
    const side = sectionById(sideSection(tab));
    // The files go under the terminal unless the column already shows them.
    const filesBelow = side.id !== HYBRID_FILES;
    return (
      <div className="flex h-full min-h-0 flex-col">
        <ServerBar tab={tab} server={server} active={side.id} hybrid />
        <div className="relative isolate flex min-h-0 flex-1">
          <EnvironmentGlowFrame value={env !== 'none'}>
            <div className="flex min-h-0 min-w-0 flex-1 flex-col">
              <div className="relative min-h-0 flex-1">
                {children}
                {/* ── s7b ── */}
                <SmartVizHint tabId={tab.id} sessionId={server.id} />
                {/* ── end s7b ── */}
              </div>
              {filesBelow && (
                <HybridFiles tab={tab}>
                  <SectionHost
                    def={sectionById(HYBRID_FILES)}
                    server={server}
                    tabId={tab.id}
                    compact
                  />
                </HybridFiles>
              )}
            </div>
            <HybridColumn tab={tab} sessionId={server.id}>
              <div
                role="tabpanel"
                aria-label={`${t('hybrid.side')}: ${t(side.label)}`}
                className="flex h-full min-h-0 flex-col"
              >
                <SectionHost def={side} server={server} tabId={tab.id} compact />
              </div>
            </HybridColumn>
          </EnvironmentGlowFrame>
          <EnvironmentGlow env={env} />
        </div>
      </div>
    );
  }
  // ── end s7d ──
  const def = sectionById(section);
  const showTerminal = def.View === null;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <ServerBar tab={tab} server={server} active={def.id} />
      <div className="relative isolate min-h-0 flex-1">
        <EnvironmentGlowFrame value={env !== 'none'}>
          {/* Hidden, not unmounted: the terminal keeps its buffer and session. */}
          <div
            className={cn('absolute inset-0', !showTerminal && 'invisible')}
            aria-hidden={!showTerminal}
          >
            {children}
            {/* ── s7b ── */}
            <SmartVizHint tabId={tab.id} sessionId={server.id} />
            {/* ── end s7b ── */}
          </div>
          {!showTerminal && (
            <div
              role="tabpanel"
              aria-label={t(def.label)}
              // A flex column: the section root (`flex min-h-0 flex-1 flex-col`) fills it.
              className="absolute inset-0 flex min-h-0 flex-col bg-background"
            >
              <SectionHost def={def} server={server} tabId={tab.id} />
            </div>
          )}
        </EnvironmentGlowFrame>
        <EnvironmentGlow env={env} />
      </div>
    </div>
  );
}

function SectionHost({
  def,
  server,
  tabId,
  compact,
}: {
  def: SectionDef;
  server: SessionInfo;
  tabId: string;
  compact?: boolean;
}) {
  const entry = useCapabilities((s) => s.bySession[server.id]);
  if (server.state !== 'connected') {
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col p-(--panel-inset)">
        <EmptyState
          icon={<ServerOff size={24} />}
          title={t('caps.notConnected')}
          description={t('caps.notConnectedHint')}
        />
      </div>
    );
  }
  const state = sectionState(def, entry);
  if (!state.ok) {
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col p-(--panel-inset)">
        <EmptyState
          icon={<ServerOff size={24} />}
          title={t('section.unavailable')}
          description={t(state.reason)}
        />
      </div>
    );
  }
  const View = def.View!;
  return (
    <SectionBoundary name={t(def.label)}>
      <Suspense
        fallback={
          // The section's code is loading: the shape of a section (a panel with a table at
          // the usual 12 px inset), not a blank or a page-wide block.
          <PanelLayout>
            <Panel className="flex-1">
              <TableSkeleton />
            </Panel>
          </PanelLayout>
        }
      >
        <View sessionId={server.id} tabId={tabId} compact={compact} />
      </Suspense>
    </SectionBoundary>
  );
}

/** Gap between the bar's items, px: `gap-1`. */
const NAV_GAP = 4;
/** A section button's box; the measuring copies use it too, so widths match. */
const NAV_ITEM =
  'flex h-(--h-control) shrink-0 items-center gap-2 rounded-md px-2.5 text-sm whitespace-nowrap';

/**
 * Connection Navigation (ТЗ §8): the server's sections on one 40 px line.
 * Every section is measured once in an invisible row, and a ResizeObserver
 * on the bar decides how many fit (`fitSections`): the terminal, the open
 * section and the pinned ones stay; the rest — in the user's order — fill the
 * room left, and whatever does not fit moves into «Ещё» with the sections the
 * user hid. Nothing wraps, scrolls or cuts a label. A section's context menu
 * pins it, hides it or opens the settings of the bar.
 */
function ServerBar({
  tab,
  server,
  active,
  hybrid = false,
}: {
  tab: TerminalTab;
  server: SessionInfo;
  active: string;
  /** The terminal is always shown: the bar picks what is beside it. */
  hybrid?: boolean;
}) {
  const prefs = useSectionPrefs();
  const setServerView = useLayout((s) => s.setServerView);
  const entry = useCapabilities((s) => s.bySession[server.id]);
  const profileId = server.kind.type === 'ssh' ? server.kind.profileId : null;
  const env = useProfiles((s) => s.profiles.find((p) => p.id === profileId)?.environment);
  const [customizing, setCustomizing] = useState(false);
  const arranged = arrange(prefs);
  // In the hybrid layout the terminal is always there: no button for it.
  const bar = hybrid ? arranged.bar.filter((s) => s.View) : arranged.bar;
  const open = (id: string) => setServerView(tab.id, { section: id });
  const reasonOf = (s: SectionDef) => {
    const st = sectionState(s, entry);
    return st.ok ? null : t(st.reason);
  };

  // Fitting: the bar's room, minus «Ещё», against the measured sections.
  const list = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLDivElement>(null);
  const moreButton = useRef<HTMLSpanElement>(null);
  const [fit, setFit] = useState<{ room: number; widths: Record<string, number> } | null>(null);
  useEffect(() => {
    // No ResizeObserver (jsdom in tests): every section stays on the bar.
    if (typeof ResizeObserver === 'undefined') return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const box = list.current;
        const row = measure.current;
        if (!box || !row || box.clientWidth === 0) return;
        const widths: Record<string, number> = {};
        row.querySelectorAll<HTMLElement>('[data-section]').forEach((el) => {
          widths[el.dataset.section!] = el.offsetWidth;
        });
        const room = box.clientWidth - (moreButton.current?.offsetWidth ?? 0) - NAV_GAP;
        setFit((old) =>
          old && old.room === room && Object.keys(widths).every((k) => old.widths[k] === widths[k])
            ? old
            : { room, widths },
        );
      });
    };
    update();
    const observer = new ResizeObserver(update);
    for (const el of [list.current, measure.current]) if (el) observer.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);

  const ids = bar.map((s) => s.id);
  const visible = fit
    ? fitSections(ids, fit.widths, fit.room, NAV_GAP, { active, pinned: prefs.pinned })
    : new Set(ids);
  const shown = bar.filter((s) => visible.has(s.id));
  const overflow = bar.filter((s) => !visible.has(s.id));
  const more = arranged.more;

  const sectionItems = (defs: SectionDef[]): MenuEntry[] =>
    defs.map((s) => {
      const reason = reasonOf(s);
      return {
        label: t(s.label),
        // Why it cannot open, in place of a tooltip (menu items have none).
        hint: reason ?? (s.id === active ? t('ui3.layout.nav.open') : undefined),
        icon: <s.icon size={16} />,
        disabled: reason !== null,
        onSelect: () => open(s.id),
      };
    });
  const moreItems = (): MenuEntry[] => [
    ...sectionItems(overflow),
    ...(overflow.length && more.length ? (['separator'] as const) : []),
    ...(more.length ? [{ heading: t('ui3.layout.nav.hidden') }, ...sectionItems(more)] : []),
    ...(overflow.length || more.length ? (['separator'] as const) : []),
    {
      label: t('section.customize'),
      icon: <Settings2 size={16} />,
      onSelect: () => setCustomizing(true),
    },
  ];
  const sectionMenu = (s: SectionDef) => (): CtxItem[] => {
    const fixed = s.id === 'terminal';
    const pinned = prefs.pinned.includes(s.id);
    return [
      reasonOf(s) === null && { label: t('ui3.layout.nav.openSection'), action: () => open(s.id) },
      !fixed && {
        label: pinned ? t('ui3.layout.nav.unpin') : t('ui3.layout.nav.pin'),
        action: () => useSectionPrefs.getState().setPinned(s.id, !pinned),
      },
      !fixed && {
        label: t('ui3.layout.nav.hide'),
        action: () => useSectionPrefs.getState().setHidden(s.id, true),
      },
      'separator',
      { label: t('section.customize'), action: () => setCustomizing(true) },
    ];
  };
  const modeItems = (): MenuEntry[] => [
    {
      label: t('mode.classic'),
      hint: t('mode.classicHint'),
      icon: <SquareTerminal size={16} />,
      onSelect: () => setServerView(tab.id, { mode: 'classic', section: 'terminal' }),
    },
    {
      label: t('mode.visual'),
      hint: t('mode.visualHint'),
      icon: <LayoutPanelTop size={16} />,
      onSelect: () => setServerView(tab.id, { mode: 'visual' }),
    },
    {
      label: t('mode.hybrid'),
      hint: t('mode.hybridHint'),
      icon: <Columns2 size={16} />,
      onSelect: () =>
        setServerView(tab.id, {
          mode: 'hybrid',
          ...(tabSection(tab) === 'terminal' ? { section: HYBRID_DEFAULT } : {}),
        }),
    },
  ];
  const hiddenCount = overflow.length + more.length;

  return (
    <div
      data-slot="connection-nav"
      className="flex h-(--h-nav) shrink-0 items-center gap-2 border-b border-border bg-sidebar px-2"
    >
      <div
        ref={list}
        role="tablist"
        aria-label={t('section.list')}
        className="relative flex min-w-0 flex-1 items-center gap-1 overflow-hidden"
      >
        {shown.map((s) => (
          <SectionButton
            key={s.id}
            def={s}
            selected={s.id === active}
            pinned={prefs.pinned.includes(s.id)}
            reason={reasonOf(s)}
            onOpen={() => open(s.id)}
            menu={sectionMenu(s)}
          />
        ))}
        <span ref={moreButton} className="flex shrink-0">
          <MenuButton
            label={t('section.more')}
            items={moreItems}
            className="flex h-(--h-control) shrink-0 items-center gap-1.5 rounded-md px-2 text-sm whitespace-nowrap text-muted-foreground transition-colors hover:bg-accent hover:text-foreground aria-expanded:bg-accent"
          >
            {t('section.more')}
            {hiddenCount > 0 && (
              <span className="rounded-sm bg-muted px-1 text-xs text-muted-foreground tabular-nums">
                {hiddenCount}
              </span>
            )}
            <ChevronDown className="size-(--icon)" aria-hidden />
          </MenuButton>
        </span>
        {/* Every section once, out of sight: the widths the fitting works with. */}
        <div
          aria-hidden
          className="pointer-events-none invisible absolute top-0 left-0 h-0 w-0 overflow-hidden"
        >
          <div ref={measure} className="flex w-max items-center gap-1">
            {bar.map((s) => (
              <span key={s.id} data-section={s.id} className={cn(NAV_ITEM, 'font-medium')}>
                <s.icon className="size-(--icon) shrink-0" />
                {t(s.label)}
              </span>
            ))}
          </div>
        </div>
      </div>
      {entry?.status === 'loading' && (
        <span className="flex items-center gap-1 text-xs text-muted-foreground" role="status">
          <Spinner />
          <span className="sr-only">{t('caps.detecting')}</span>
        </span>
      )}
      <EnvironmentBadge env={env} />
      <MenuButton
        label={t('mode.label')}
        items={modeItems}
        align="right"
        className="grid size-(--h-control) shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground aria-expanded:bg-accent"
      >
        <LayoutPanelTop className="size-(--icon)" aria-hidden />
      </MenuButton>
      <CustomizeDialog open={customizing} onClose={() => setCustomizing(false)} />
    </div>
  );
}

function SectionButton({
  def,
  selected,
  pinned,
  reason,
  onOpen,
  menu,
}: {
  def: SectionDef;
  selected: boolean;
  pinned: boolean;
  reason: string | null;
  onOpen: () => void;
  menu: () => CtxItem[];
}) {
  const Icon = def.icon;
  const handlers = contextMenuHandlers(menu);
  const button = (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      aria-disabled={reason !== null}
      onClick={() => reason === null && onOpen()}
      onContextMenu={handlers.onContextMenu}
      onKeyDown={handlers.onKeyDown}
      title={reason === null && pinned ? t('ui3.layout.nav.pinned') : undefined}
      className={cn(
        NAV_ITEM,
        'transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
        // One active style across the app: the selection tint, the accent text.
        selected
          ? 'bg-selection font-medium text-primary'
          : 'text-muted-foreground hover:bg-accent hover:text-foreground',
        reason !== null && 'cursor-not-allowed opacity-50 hover:bg-transparent',
      )}
    >
      <Icon className="size-(--icon) shrink-0" aria-hidden />
      {t(def.label)}
    </button>
  );
  if (reason === null) return button;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="bottom">{reason}</TooltipContent>
    </Tooltip>
  );
}

function CustomizeDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const prefs = useSectionPrefs();
  return (
    <Dialog
      open={open}
      title={t('customize.title')}
      description={t('customize.description')}
      onClose={onClose}
      footer={
        <DialogActions
          primary={{ label: t('customize.done'), onClick: onClose }}
          cancel={{ label: t('customize.reset'), onClick: prefs.reset }}
        />
      }
    >
      <ul className="flex flex-col" aria-label={t('customize.title')}>
        {prefs.order.map((id, i) => {
          const s = SECTIONS.find((x) => x.id === id)!;
          const fixed = id === 'terminal';
          return (
            <li
              key={id}
              className="flex h-(--table-row-height) items-center gap-2 rounded-md px-2 hover:bg-accent"
            >
              <s.icon size={16} aria-hidden className="text-muted-foreground" />
              <span className="flex-1 text-sm">{t(s.label)}</span>
              <label
                className="flex items-center gap-2 text-xs text-muted-foreground"
                title={fixed ? t('customize.terminalFixed') : undefined}
              >
                <Checkbox
                  checked={!prefs.hidden.includes(id)}
                  disabled={fixed}
                  aria-label={`${t('customize.visible')}: ${t(s.label)}`}
                  onCheckedChange={(v) => prefs.setHidden(id, v !== true)}
                />
                {t('customize.visible')}
              </label>
              {!fixed && (
                <button
                  type="button"
                  aria-label={`${t('ui3.layout.nav.pinLabel')}: ${t(s.label)}`}
                  aria-pressed={prefs.pinned.includes(id)}
                  title={t('ui3.layout.nav.pin')}
                  onClick={() => prefs.setPinned(id, !prefs.pinned.includes(id))}
                  className={cn(
                    'grid size-(--h-control-row) place-items-center rounded-sm hover:bg-accent',
                    prefs.pinned.includes(id) ? 'text-primary' : 'text-muted-foreground',
                  )}
                >
                  <Pin size={16} />
                </button>
              )}
              {fixed && <span aria-hidden className="size-(--h-control-row)" />}
              <button
                type="button"
                aria-label={`${t('customize.up')}: ${t(s.label)}`}
                disabled={fixed || i <= 1}
                onClick={() => prefs.move(id, -1)}
                className="grid size-(--h-control-row) place-items-center rounded-sm text-muted-foreground hover:bg-accent disabled:opacity-30"
              >
                <ArrowUp size={16} />
              </button>
              <button
                type="button"
                aria-label={`${t('customize.down')}: ${t(s.label)}`}
                disabled={fixed || i === prefs.order.length - 1}
                onClick={() => prefs.move(id, 1)}
                className="grid size-(--h-control-row) place-items-center rounded-sm text-muted-foreground hover:bg-accent disabled:opacity-30"
              >
                <ArrowDown size={16} />
              </button>
            </li>
          );
        })}
      </ul>
    </Dialog>
  );
}
