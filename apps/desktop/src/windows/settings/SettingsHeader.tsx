import { useState } from 'react';
import { Check, CircleAlert, Copy, Loader2, RotateCcw } from 'lucide-react';

import { OS } from '../../app/platform';
import { Button } from '../../components/Button';
import {
  dismissProblem,
  useSaveStatus,
  type SettingsProblem,
} from '../../features/settings/saveStatus';
import { CaptionButtons } from '../../layouts/CaptionButtons';
import { titleMenuHandler, WindowCorner } from '../../layouts/TitleBar';
import {
  dragRegion,
  titleBarPlan,
  useIntegratedChrome,
  useWindowChrome,
  useWindowFrame,
} from '../../layouts/windowChrome';
import { t } from '../../shared/i18n';
import { cn } from '../../shared/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '../../shared/ui/popover';
import { toast } from '../../stores/toasts';

/**
 * The Settings window's header (`--h-header`, 44 px, as the main window's): the app's mark and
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
        className="flex h-(--h-header) shrink-0 items-stretch border-b border-border bg-sidebar select-none"
        onContextMenu={titleMenuHandler(OS, plan.drag, frame)}
        {...drag}
      >
        {plan.corner && (
          <WindowCorner os={OS} corner={plan.corner} drag={plan.drag} frame={frame} />
        )}
        <div className="flex min-w-0 flex-1 items-center gap-2 px-3" {...drag}>
          <img
            src="/icon.png"
            alt=""
            className="size-(--icon) shrink-0"
            draggable={false}
            {...drag}
          />
          <span className="truncate text-heading text-foreground" {...drag}>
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

/**
 * How the last change went: «Сохранение…», «Сохранено ✓» for a moment —
 * or, after a failure, its short text as a button: the popover shows the
 * technical details (to copy) and «Повторить» for a save.
 */
function SaveIndicator() {
  const state = useSaveStatus((s) => s.state);
  const problem = useSaveStatus((s) => s.problem);
  if (problem) return <ProblemButton problem={problem} />;
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        'flex shrink-0 items-center gap-1.5 px-3 text-caption text-muted-foreground transition-opacity',
        state === 'idle' || state === 'error' ? 'opacity-0' : 'opacity-100',
      )}
    >
      {state === 'saving' && (
        <>
          {/* The kit's spinner (the same as `LoadingState` and busy buttons). */}
          <Loader2 aria-hidden className="size-(--icon) shrink-0 animate-spin" />
          {t('settings.save.saving')}
        </>
      )}
      {state === 'saved' && (
        <>
          <Check aria-hidden className="size-(--icon) text-success" />
          {t('settings.save.saved')}
        </>
      )}
    </div>
  );
}

function ProblemButton({ problem }: { problem: SettingsProblem }) {
  const [busy, setBusy] = useState(false);
  const copy = () => {
    navigator.clipboard
      .writeText(`${problem.message}\n${problem.detail}`)
      .then(() => toast.success(t('settings.problem.copied')))
      .catch(() => {});
  };
  return (
    <div role="status" aria-live="polite" className="flex shrink-0 items-center px-2">
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            title={t('settings.problem.open')}
            className="flex h-(--h-xs) max-w-72 items-center gap-1.5 rounded-sm px-2 text-caption text-destructive transition-colors outline-none hover:bg-destructive/10 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <CircleAlert aria-hidden className="size-(--icon) shrink-0" />
            <span className="truncate">{problem.message}</span>
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="flex w-80 flex-col gap-3 p-3">
          <p className="text-label text-foreground">{problem.message}</p>
          <details open className="text-caption text-muted-foreground">
            <summary className="w-fit cursor-pointer rounded-sm select-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
              {t('settings.problem.details')}
            </summary>
            <code className="mt-1 block max-h-40 overflow-y-auto rounded-md bg-muted px-2 py-1.5 font-mono break-all whitespace-pre-wrap select-text">
              {problem.detail}
            </code>
          </details>
          <div className="flex flex-wrap justify-end gap-2">
            <Button size="md" variant="ghost" onClick={dismissProblem}>
              {t('settings.problem.dismiss')}
            </Button>
            <Button size="md" icon={<Copy size={16} />} onClick={copy}>
              {t('settings.problem.copy')}
            </Button>
            {problem.retry && (
              <Button
                size="md"
                variant="primary"
                icon={<RotateCcw size={16} />}
                busy={busy}
                onClick={() => {
                  setBusy(true);
                  void problem.retry!().finally(() => setBusy(false));
                }}
              >
                {t('settings.problem.retry')}
              </Button>
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
