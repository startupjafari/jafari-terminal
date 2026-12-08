import { Check, CircleAlert } from 'lucide-react';

import { OS } from '../../app/platform';
import { useSaveStatus } from '../../features/settings/saveStatus';
import { CaptionButtons } from '../../layouts/CaptionButtons';
import { titleMenuHandler, WindowCorner } from '../../layouts/TitleBar';
import {
  dragRegion,
  titleBarPlan,
  useIntegratedChrome,
  useWindowChrome,
  useWindowFrame,
} from '../../layouts/windowChrome';
import { cn } from '../../shared/lib/utils';

/**
 * The Settings window's header (`--h-lg`, 40 px): the app's mark and
 * «Настройки», how the last change went, and — with the integrated title bar
 * (ADR-0019, the main windows' choice) — the window's own buttons: Windows at
 * the end, Linux where the desktop's layout puts them, macOS's traffic lights
 * over its start. Its empty parts drag the window and a double click
 * maximizes it. With the system title bar it stays, without buttons or drag.
 */
export function SettingsHeader() {
  const integrated = useIntegratedChrome();
  const controls = useWindowChrome((s) => s.controls);
  const frame = useWindowFrame(integrated);
  const plan = titleBarPlan({ os: OS, integrated, frame, controls });
  const drag = dragRegion(plan.drag);
  return (
    <>
      <header
        data-slot="settings-header"
        className="flex h-(--h-lg) shrink-0 items-stretch border-b border-border bg-sidebar select-none"
        onContextMenu={titleMenuHandler(OS, plan.drag, frame)}
        {...drag}
      >
        {plan.corner && (
          <WindowCorner os={OS} corner={plan.corner} drag={plan.drag} frame={frame} />
        )}
        <div className="flex min-w-0 flex-1 items-center gap-2 px-3" {...drag}>
          <img src="/icon.png" alt="" className="size-4 shrink-0" draggable={false} {...drag} />
          <span className="truncate text-[13px] font-semibold text-foreground" {...drag}>
            Настройки
          </span>
        </div>
        <SaveIndicator />
        {plan.shown && plan.end.length > 0 && (
          <>
            <div aria-hidden className="w-3 shrink-0" {...drag} />
            <CaptionButtons os={OS} controls={plan.end} frame={frame} side="end" />
          </>
        )}
      </header>
      {/* Linux: an undecorated GTK window has no border or shadow of its own. */}
      {plan.outline && (
        <div
          aria-hidden
          data-slot="window-outline"
          className="pointer-events-none fixed inset-0 z-60 border border-border"
        />
      )}
    </>
  );
}

/** «Сохранено ✓» for a moment after a change, «Не сохранено» when the core refused it. */
function SaveIndicator() {
  const state = useSaveStatus((s) => s.state);
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        'flex shrink-0 items-center gap-1.5 px-3 text-xs transition-opacity',
        state === 'idle' ? 'opacity-0' : 'opacity-100',
        state === 'error' ? 'text-destructive' : 'text-muted-foreground',
      )}
    >
      {state === 'saving' && (
        <>
          <span
            aria-hidden
            className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent"
          />
          Сохранение…
        </>
      )}
      {state === 'saved' && (
        <>
          <Check aria-hidden className="size-4 text-success" />
          Сохранено
        </>
      )}
      {state === 'error' && (
        <>
          <CircleAlert aria-hidden className="size-4" />
          Не сохранено
        </>
      )}
    </div>
  );
}
