import { forwardRef, useEffect, type ReactNode } from 'react';
import { RotateCcw } from 'lucide-react';
import { SETTINGS_DEFAULTS, type Settings } from '@jafari-terminal/shared-types';

import { confirmDestructive } from '../../app/confirm';
import { Button } from '../../components/Button';
import { ListSkeleton } from '../../components/ListSkeleton';
import { SettingsPane } from '../../features/settings/panes';
import {
  paneChanged,
  paneMeta,
  resetPatch,
  type SettingsPaneId,
} from '../../features/settings/registry';
import { saveSettings } from '../../features/settings/saveStatus';

/** A setting the search picked: shown, lit for a moment, focused. `seq` repeats a pick. */
export interface SettingTarget {
  id: string;
  seq: number;
}

/** How long a found setting stays lit, ms. */
const FOUND_MS = 1600;

/**
 * The Settings window's content: the one scroll container (vertical only;
 * nothing in a pane is wider than it), the pane's header — its title (the
 * `title` role), what it is for, «Сбросить раздел» — and its groups, each a
 * panel (ADR-0035 §8) with the panel inset around them and the panel gap
 * between them, the window's full width.
 */
export const SettingsContent = forwardRef<
  HTMLDivElement,
  { pane: SettingsPaneId; settings: Settings | null; target: SettingTarget | null }
>(function SettingsContent({ pane, settings, target }, ref) {
  const meta = paneMeta(pane);
  useFoundSetting(target, ref);
  return (
    <div
      ref={ref}
      id="settings-pane"
      role="tabpanel"
      aria-labelledby={`settings-tab-${pane}`}
      tabIndex={-1}
      className="@container/content min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto focus:outline-none"
    >
      <div
        data-slot="panel-layout"
        className="flex w-full min-w-0 flex-col gap-(--panel-gap) p-(--panel-inset) pb-10"
      >
        <PageHeader
          title={meta.label}
          description={meta.description}
          action={
            settings && meta.keys.length > 0 ? <ResetPane pane={pane} settings={settings} /> : null
          }
        />
        {settings ? <SettingsPane id={pane} settings={settings} /> : <ListSkeleton rows={3} />}
      </div>
    </div>
  );
});

function PageHeader({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action: ReactNode;
}) {
  return (
    // The page's own header, not a panel: lined up with the panels' text, a step above them.
    <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 px-1 pt-2 pb-1">
      <div className="min-w-0 flex-1 basis-72">
        <h1 className="text-title text-foreground">{title}</h1>
        <p className="mt-1 text-body text-muted-foreground">{description}</p>
      </div>
      {action}
    </div>
  );
}

/** «Сбросить раздел»: the pane's settings back to the defaults, after asking. */
function ResetPane({ pane, settings }: { pane: SettingsPaneId; settings: Settings }) {
  const changed = paneChanged(pane, settings, SETTINGS_DEFAULTS);
  const label = paneMeta(pane).label;
  return (
    <Button
      size="md"
      icon={<RotateCcw className="size-(--icon)" />}
      disabled={!changed}
      title={changed ? undefined : 'Все параметры раздела — по умолчанию'}
      onClick={async () => {
        const yes = await confirmDestructive({
          title: `Сбросить раздел «${label}»?`,
          message:
            'Параметры раздела вернутся к значениям по умолчанию. Остальные разделы не изменятся.',
          action: 'Сбросить',
        }).catch(() => false);
        if (yes) await saveSettings(resetPatch(pane, SETTINGS_DEFAULTS));
      }}
    >
      Сбросить раздел
    </Button>
  );
}

/**
 * Brings the setting the search picked into view once its pane is on screen
 * (lists that load first get a few frames), lights it for a moment and puts
 * the focus on its control.
 */
function useFoundSetting(target: SettingTarget | null, ref: React.ForwardedRef<HTMLDivElement>) {
  useEffect(() => {
    if (!target) return;
    const root = typeof ref === 'object' ? ref?.current : null;
    let frame = 0;
    let tries = 0;
    let clear: ReturnType<typeof setTimeout> | undefined;
    let lit: HTMLElement | null = null;
    const find = () => {
      const el = root?.querySelector<HTMLElement>(`[data-setting="${CSS.escape(target.id)}"]`);
      if (!el) {
        if ((tries += 1) < 30) frame = requestAnimationFrame(find);
        return;
      }
      el.scrollIntoView?.({ block: 'center' });
      lit = el;
      el.setAttribute('data-found', '');
      clear = setTimeout(() => el.removeAttribute('data-found'), FOUND_MS);
      el.querySelector<HTMLElement>(
        'input, button:not([disabled]), [role="switch"], [role="radio"][aria-checked="true"], [tabindex="0"]',
      )?.focus({ preventScroll: true });
    };
    frame = requestAnimationFrame(find);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(clear);
      lit?.removeAttribute('data-found');
    };
  }, [target, ref]);
}
