import { Settings } from 'lucide-react';

import { runAction } from '../../app/actions';
import { formatChord } from '../../app/platform';
import { actionById, chordFor, useBindings } from '../../app/shortcuts';
import { useAppVersion } from '../../app/version';

/**
 * The bottom of the sidebar: Настройки and, at the right, the version. Pinned
 * — the tree above scrolls, this does not — and on its own: it does not
 * depend on the status bar, only shares its height (`--h-status`, 36 px) and
 * top line, so with a connection open both run along one line.
 */
export function SidebarFooter() {
  // The chord in the hint follows the bindings.
  useBindings();
  const version = useAppVersion();
  const c = chordFor('settings');
  const chord = c ? formatChord(c) : null;
  return (
    <div
      data-slot="sidebar-footer"
      className="flex h-(--h-status) shrink-0 items-center justify-between gap-2 border-t border-border px-(--pad-x) text-xs text-muted-foreground"
    >
      <button
        type="button"
        title={chord ? `Настройки (${chord})` : 'Настройки'}
        onClick={() => {
          const def = actionById('settings');
          if (def) void runAction(def.action);
        }}
        className="-ml-1.5 flex h-7 min-w-0 items-center gap-1.5 rounded-md px-1.5 transition-colors outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Settings className="size-(--icon) shrink-0" strokeWidth={1.75} aria-hidden />
        <span className="truncate">Настройки</span>
      </button>
      {version && (
        <span className="shrink-0 tabular-nums" title={`Версия ${version}`}>
          v{version}
        </span>
      )}
    </div>
  );
}
