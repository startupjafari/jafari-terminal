import { useEffect, useRef, useState, type ReactNode } from 'react';
import { PanelLeftOpen } from 'lucide-react';

import { applyDensity, applyScale } from '../app/appearance';
import { OS } from '../app/platform';
import { Sidebar, type SidebarChrome } from '../features/sidebar/Sidebar';
import { clampWidth, readWidth, Splitter, writeWidth } from '../features/sidebar/Splitter';
import { TabBar } from '../features/workspace/TabBar';
import { TooltipProvider } from '../shared/ui/tooltip';
import { useSettings } from '../stores/settings';
import { useUi } from '../stores/ui';
import { t } from '../shared/i18n';
import { cn } from '../shared/lib/utils';
import { useSidebar } from './sidebarStore';
import { StatusBar } from './StatusBar';
import { titleMenuHandler, TitleBar, WindowCorner } from './TitleBar';
import {
  cornerButtonsWidth,
  dragRegion,
  startWindowChrome,
  titleBarPlan,
  useIntegratedChrome,
  useWindowChrome,
  useWindowFrame,
} from './windowChrome';

const WIDTH_KEY = 'jafari-terminal.sidebar.width';
/**
 * The sidebar's width, px: `--sidebar-w` / `--sidebar-min` / `--sidebar-max`
 * of styles/tokens.css, mirrored here — the splitter and the stored width
 * are numbers.
 */
export const SIDEBAR_DEFAULT = 240;
export const SIDEBAR_MIN = 200;
export const SIDEBAR_MAX = 360;

/**
 * The window: two columns (ТЗ §5). The sidebar (a source list of servers,
 * groups, tunnels and recent connections — features/sidebar) runs the full
 * height: Sidebar Header, Sidebar Navigation (the only part of it that
 * scrolls), Sidebar Footer. Its right edge drags between 200 and 360 px
 * (remembered), a double click puts 240 back. The main column has the tab row on top, the content, and — only
 * while the active tab holds a server connection — that connection's status
 * bar under the content, from the sidebar's edge to the window's; it follows
 * the sidebar's width. The sidebar's footer (Настройки, version) is its own
 * and stays whatever the main column shows. The shell also applies the
 * interface density setting (`data-density` on <html>).
 *
 * The main column is Workspace Tabs (the Application Header row), then the
 * Workspace Content — a server tab adds its Connection Navigation on top of
 * it (features/server/ServerWorkspace) — then the Connection Status Bar.
 * Every area is `shrink-0` or `min-h-0 min-w-0`, and only the areas scroll
 * (the window itself never does), so overflowing content can never push the
 * status bar or the sidebar footer off the window.
 *
 * Lines across the window: the sidebar header and the tab row are both
 * `--h-header` (44 px) with a bottom border, the sidebar footer and the
 * status bar both `--h-status` (36 px) with a top border, so their edges meet.
 *
 * With the integrated title bar (ADR-0019, `windowChrome.ts`) the tab row is
 * the window's title row, beside the sidebar; the window's top-left corner —
 * macOS's traffic lights, or the buttons a Linux desktop puts on the left —
 * is the start of the sidebar header, which drags the window too. With the
 * system title bar the shell heads the main column with the tab row itself.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const view = useUi((s) => s.view);
  const main = useRef<HTMLElement>(null);
  const first = useRef(true);
  const [stored, setWidth] = useState(() =>
    readWidth(WIDTH_KEY, SIDEBAR_DEFAULT, SIDEBAR_MIN, SIDEBAR_MAX),
  );
  const density = useSettings((s) => s.settings?.uiDensity);
  const scale = useSettings((s) => s.settings?.uiScale);
  const integrated = useIntegratedChrome();
  const controls = useWindowChrome((s) => s.controls);
  const frame = useWindowFrame(integrated);
  const collapsed = useSidebar((s) => s.collapsed);
  useEffect(() => startWindowChrome(), []);

  // Until the settings arrive <html> keeps the density of the last run (main.tsx).
  useEffect(() => {
    if (density) applyDensity(density);
  }, [density]);
  // The interface scale (Настройки → Внешний вид): this window's page zoom.
  useEffect(() => {
    if (scale) applyScale(scale);
  }, [scale]);

  // Switching sections moves keyboard focus to the start of the content.
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (!main.current?.contains(document.activeElement)) main.current?.focus();
  }, [view]);

  const plan = titleBarPlan({ os: OS, integrated, frame, controls });
  // Window buttons in the corner take room from the header: the sidebar is
  // at least that much wider, so the app's name beside them never truncates.
  const min = SIDEBAR_MIN + cornerButtonsWidth(plan.corner);
  const max = Math.max(SIDEBAR_MAX, min);
  const width = clampWidth(stored, min, max);
  const fallback = clampWidth(SIDEBAR_DEFAULT, min, max);
  const chrome: SidebarChrome | undefined = plan.shown
    ? {
        corner: plan.corner && (
          <WindowCorner os={OS} corner={plan.corner} drag={plan.drag} frame={frame} />
        ),
        drag: plan.drag,
        onContextMenu: titleMenuHandler(OS, plan.drag, frame),
      }
    : undefined;

  return (
    <TooltipProvider delayDuration={300}>
      <div data-slot="window" className="flex h-full min-h-0 overflow-hidden bg-background">
        {collapsed ? (
          <SidebarRail corner={chrome?.corner} drag={plan.drag} />
        ) : (
          <aside
            aria-label="Боковая панель"
            data-slot="sidebar"
            className="relative flex min-h-0 shrink-0 flex-col border-r border-border bg-sidebar"
            style={{ width }}
          >
            <Sidebar chrome={chrome} />
            <Splitter
              label="Ширина боковой панели"
              value={width}
              min={min}
              max={max}
              fallback={fallback}
              grow={1}
              onChange={setWidth}
              onCommit={(w) => writeWidth(WIDTH_KEY, w)}
              className="-right-1"
            />
          </aside>
        )}
        <div data-slot="main-column" className="flex min-h-0 min-w-0 flex-1 flex-col">
          {plan.shown ? (
            <TitleBar os={OS} plan={plan} frame={frame}>
              <TabBar place="titlebar" />
            </TitleBar>
          ) : (
            <TabBar place="view" />
          )}
          <main
            ref={main}
            tabIndex={-1}
            data-slot="workspace-content"
            className="flex min-h-0 min-w-0 flex-1 flex-col bg-background focus:outline-none"
          >
            {children}
          </main>
          <StatusBar />
        </div>
        {/* Linux: an undecorated GTK window has no border or shadow of its own. */}
        {plan.outline && (
          <div
            aria-hidden
            data-slot="window-outline"
            className="pointer-events-none fixed inset-0 z-60 border border-border"
          />
        )}
      </div>
    </TooltipProvider>
  );
}

/**
 * The collapsed sidebar: a rail as wide as the window's corner buttons need
 * (macOS traffic lights, left-side Linux buttons), with the way back.
 */
function SidebarRail({ corner, drag }: { corner: ReactNode; drag: boolean }) {
  const toggle = useSidebar((s) => s.toggle);
  return (
    <aside
      aria-label="Боковая панель"
      data-collapsed=""
      className="flex shrink-0 flex-col border-r border-border bg-sidebar"
    >
      {/* The same band as the sidebar header and the tab row: their lines meet. */}
      <div
        className="flex h-(--h-header) shrink-0 items-center gap-1 border-b border-border pr-1"
        {...dragRegion(drag)}
      >
        {corner}
        <button
          type="button"
          aria-label={t('sidebar.expand')}
          title={t('sidebar.expand')}
          onClick={toggle}
          className={cn(
            'grid size-7 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
            !corner && 'ml-1',
          )}
        >
          <PanelLeftOpen size={16} />
        </button>
      </div>
    </aside>
  );
}
