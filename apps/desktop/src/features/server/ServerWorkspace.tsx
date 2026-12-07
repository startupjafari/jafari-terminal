import { Suspense, useState, type ReactNode } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Columns2,
  LayoutPanelTop,
  ServerOff,
  Settings2,
  SquareTerminal,
} from 'lucide-react';
import type { SessionInfo } from '@jafari-terminal/shared-types';

import { Spinner } from '../../components/Button';
import { Dialog, DialogActions } from '../../components/Dialog';
import { MenuButton, type MenuEntry } from '../../components/Menu';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { Checkbox } from '../../shared/ui/checkbox';
import { EmptyState } from '../../shared/ui/empty-state';
import { Skeleton } from '../../shared/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../shared/ui/tooltip';
import { useLayout } from '../../stores/layout';
import { useProfiles } from '../../stores/profiles';
import { useSessions } from '../../stores/sessions';
import type { TerminalTab } from '../workspace/layout';
import { useCapabilities } from './capabilities';
import { EnvironmentBadge } from './environment';
import { HYBRID_DEFAULT, sideSection, tabMode, tabSection } from './mode';
import { HYBRID_MAX, HYBRID_MIN, useHybridWidth } from './hybrid';
import {
  arrange,
  sectionById,
  SECTIONS,
  sectionState,
  useSectionPrefs,
  type SectionDef,
} from './sections';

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
 * the SSH connection or the shell.
 */
export function ServerWorkspace({ tab, children }: { tab: TerminalTab; children: ReactNode }) {
  const server = useTabServer(tab);
  const mode = tabMode(tab);
  const section = tabSection(tab);
  if (!server || mode === 'classic') return <>{children}</>;
  if (mode === 'hybrid') {
    const side = sectionById(sideSection(tab));
    return (
      <div className="flex h-full min-h-0 flex-col">
        <ServerBar tab={tab} server={server} active={side.id} hybrid />
        <div className="flex min-h-0 flex-1">
          <div className="relative min-h-0 min-w-0 flex-1">{children}</div>
          <HybridColumn>
            <div
              role="tabpanel"
              aria-label={`${t('hybrid.side')}: ${t(side.label)}`}
              className="h-full min-h-0"
            >
              <SectionHost def={side} server={server} tabId={tab.id} compact />
            </div>
          </HybridColumn>
        </div>
      </div>
    );
  }
  const def = sectionById(section);
  const showTerminal = def.View === null;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <ServerBar tab={tab} server={server} active={def.id} />
      <div className="relative min-h-0 flex-1">
        {/* Hidden, not unmounted: the terminal keeps its buffer and session. */}
        <div
          className={cn('absolute inset-0', !showTerminal && 'invisible')}
          aria-hidden={!showTerminal}
        >
          {children}
        </div>
        {!showTerminal && (
          <div role="tabpanel" aria-label={t(def.label)} className="absolute inset-0 bg-background">
            <SectionHost def={def} server={server} tabId={tab.id} />
          </div>
        )}
      </div>
    </div>
  );
}

/** The hybrid layout's side column: resizable, its width kept between runs. */
function HybridColumn({ children }: { children: ReactNode }) {
  const width = useHybridWidth((s) => s.width);
  const setWidth = useHybridWidth((s) => s.setWidth);
  const drag = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = width;
    const move = (ev: PointerEvent) => setWidth(startW + (startX - ev.clientX));
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  return (
    <aside
      className="relative flex min-h-0 shrink-0 flex-col border-l border-border bg-card"
      style={{ width }}
    >
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={t('hybrid.resize')}
        aria-valuemin={HYBRID_MIN}
        aria-valuemax={HYBRID_MAX}
        aria-valuenow={width}
        className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-primary/40 focus-visible:bg-primary/40 focus-visible:outline-none"
        onPointerDown={drag}
        onKeyDown={(e) => {
          const step = e.key === 'ArrowLeft' ? 24 : e.key === 'ArrowRight' ? -24 : 0;
          if (!step) return;
          e.preventDefault();
          setWidth(width + step);
        }}
      />
      {children}
    </aside>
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
      <div className="flex h-full p-4">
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
      <div className="flex h-full p-4">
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
    <Suspense fallback={<Skeleton fill className="m-4" />}>
      <View sessionId={server.id} tabId={tabId} compact={compact} />
    </Suspense>
  );
}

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
  const more = arranged.more;
  const open = (id: string) => setServerView(tab.id, { section: id });

  const moreItems = (): MenuEntry[] => [
    ...more.map((s) => ({
      label: t(s.label),
      icon: <s.icon size={16} />,
      disabled: !sectionState(s, entry).ok,
      onSelect: () => open(s.id),
    })),
    ...(more.length ? (['separator'] as const) : []),
    {
      label: t('section.customize'),
      icon: <Settings2 size={16} />,
      onSelect: () => setCustomizing(true),
    },
  ];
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

  return (
    <div className="flex h-(--h-md) shrink-0 items-center gap-1 border-b border-border bg-sidebar px-2">
      <div
        role="tablist"
        aria-label={t('section.list')}
        className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
      >
        {bar.map((s) => (
          <SectionButton
            key={s.id}
            def={s}
            selected={s.id === active}
            reason={(() => {
              const st = sectionState(s, entry);
              return st.ok ? null : t(st.reason);
            })()}
            onOpen={() => open(s.id)}
          />
        ))}
        <MenuButton
          label={t('section.more')}
          items={moreItems}
          className="flex h-(--h-sm) shrink-0 items-center gap-1 rounded-md px-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          {t('section.more')}
          <ChevronDown size={16} aria-hidden />
        </MenuButton>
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
        className="grid size-(--h-sm) place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
      >
        <LayoutPanelTop size={16} aria-hidden />
      </MenuButton>
      <CustomizeDialog open={customizing} onClose={() => setCustomizing(false)} />
    </div>
  );
}

function SectionButton({
  def,
  selected,
  reason,
  onOpen,
}: {
  def: SectionDef;
  selected: boolean;
  reason: string | null;
  onOpen: () => void;
}) {
  const Icon = def.icon;
  const button = (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      aria-disabled={reason !== null}
      onClick={() => reason === null && onOpen()}
      className={cn(
        'flex h-(--h-sm) shrink-0 items-center gap-2 rounded-md px-2 text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring',
        selected
          ? 'bg-background font-medium text-foreground shadow-xs dark:bg-muted'
          : 'text-muted-foreground hover:bg-muted hover:text-foreground',
        reason !== null && 'cursor-not-allowed opacity-50 hover:bg-transparent',
      )}
    >
      <Icon size={16} aria-hidden />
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
      <ul className="flex flex-col gap-1" aria-label={t('customize.title')}>
        {prefs.order.map((id, i) => {
          const s = SECTIONS.find((x) => x.id === id)!;
          const fixed = id === 'terminal';
          return (
            <li key={id} className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-muted/50">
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
              <button
                type="button"
                aria-label={`${t('customize.up')}: ${t(s.label)}`}
                disabled={fixed || i <= 1}
                onClick={() => prefs.move(id, -1)}
                className="grid size-6 place-items-center rounded-sm text-muted-foreground hover:bg-accent disabled:opacity-30"
              >
                <ArrowUp size={16} />
              </button>
              <button
                type="button"
                aria-label={`${t('customize.down')}: ${t(s.label)}`}
                disabled={fixed || i === prefs.order.length - 1}
                onClick={() => prefs.move(id, 1)}
                className="grid size-6 place-items-center rounded-sm text-muted-foreground hover:bg-accent disabled:opacity-30"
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
