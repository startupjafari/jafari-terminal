import { useCallback, useEffect, useRef, useState } from 'react';

import { onPaneRequest, requestedPane } from '../app/auxWindows';
import { isMac } from '../app/platform';
import { Toasts } from '../components/Toasts';
import { UpdateDialog } from '../features/updates/UpdateDialog';
import {
  isSettingsPane,
  paneLabel,
  type SettingEntry,
  type SettingsPaneId,
} from '../features/settings/registry';
import { useShortcuts } from '../features/shortcuts/store';
import { onCoreEvent } from '../ipc/events';
import { describeError } from '../ipc/errors';
import { startWindowChrome } from '../layouts/windowChrome';
import { useProfiles } from '../stores/profiles';
import { toast } from '../stores/toasts';
import { setWindowTitle, useAuxWindowShell } from './auxShell';
import { SettingsContent, type SettingTarget } from './settings/SettingsContent';
import { SettingsHeader } from './settings/SettingsHeader';
import { SettingsSidebar } from './settings/SettingsSidebar';

/** localStorage: the pane shown last (Apple HIG: reopen on the most recently viewed pane). */
export const SETTINGS_PANE_KEY = 'jafari-terminal.settings.pane';

function storedPane(): SettingsPaneId {
  try {
    const v = localStorage.getItem(SETTINGS_PANE_KEY);
    if (isSettingsPane(v)) return v;
  } catch {
    // Storage unavailable: the first pane.
  }
  return 'general';
}

function storePane(pane: SettingsPaneId) {
  try {
    localStorage.setItem(SETTINGS_PANE_KEY, pane);
  } catch {
    // Storage unavailable: the choice lasts while the window is open.
  }
}

/** The window opened for a pane (`openAuxWindow('settings', pane)`), else the last one. */
function initialPane(): SettingsPaneId {
  const asked = requestedPane();
  return isSettingsPane(asked) ? asked : storedPane();
}

/** A pane someone asked for: kept as the last one; the hotkeys row takes the focus. */
function paneAsked(pane: SettingsPaneId) {
  storePane(pane);
  if (pane === 'hotkeys') useShortcuts.setState({ revealHotkeys: true });
}

/**
 * The Settings window (task 18, redesign): three parts that do not depend on
 * one another —
 * - `SettingsHeader`: the window's title row in the app's style (the
 *   integrated title bar by default, ADR-0019; the system one when chosen);
 * - `SettingsSidebar`: 220 px, the search over every setting, the panes in
 *   groups, the version;
 * - `SettingsContent`: the pane, the only part that scrolls.
 * Every change is saved at once through one path (`saveSettings`) and the
 * header shows how it went; it reaches the main window through the core's
 * `settingsChanged`. The same layout on Windows, Linux and macOS.
 *
 * The last pane is remembered. Asked for a pane (Справка → Сочетания клавиш
 * → «Изменить сочетания…» asks for `hotkeys`), it shows it; for `hotkeys` the
 * first row also takes the focus. Ctrl+F (⌘F) goes to the search.
 */
export function SettingsWindow() {
  const settings = useAuxWindowShell();
  const [pane, setPane] = useState<SettingsPaneId>(initialPane);
  const [query, setQuery] = useState('');
  const [target, setTarget] = useState<SettingTarget | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const first = useRef(true);

  const show = useCallback((next: SettingsPaneId) => {
    setPane(next);
    storePane(next);
  }, []);

  const found = useCallback(
    (entry: SettingEntry) => {
      show(entry.pane);
      setTarget((t) => ({ id: entry.id, seq: (t?.seq ?? 0) + 1 }));
    },
    [show],
  );

  // The title row follows the main windows' title bar (live on Windows/Linux).
  useEffect(() => startWindowChrome(), []);

  useEffect(() => {
    // Opened for a pane: it is on screen already (`initialPane`).
    const asked = requestedPane();
    if (isSettingsPane(asked)) paneAsked(asked);
    const stopPanes = onPaneRequest((p) => {
      if (!isSettingsPane(p)) return;
      show(p);
      paneAsked(p);
    });
    // The lists here change from the main window too (a key trusted while
    // connecting, the vault unlocked from a prompt) and after our own deletes.
    const fail = (e: unknown) => toast.error(describeError(e));
    const stopEvents = onCoreEvent((event) => {
      if (event.type === 'knownHostsChanged') useProfiles.getState().loadKnownHosts().catch(fail);
      if (event.type === 'secretsChanged') useProfiles.getState().loadSecrets().catch(fail);
    });
    return () => {
      stopPanes();
      void stopEvents.then((f) => f()).catch(() => {});
    };
  }, [show]);

  // Ctrl+F / ⌘F: the search.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const primary = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (!primary || e.altKey || e.shiftKey || e.code !== 'KeyF') return;
      e.preventDefault();
      search.current?.focus();
      search.current?.select();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // macOS names the window after the pane; elsewhere it stays «Настройки».
  useEffect(() => {
    if (isMac) setWindowTitle(paneLabel(pane));
  }, [pane]);

  // A new pane starts at its top (a found setting scrolls itself into view).
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    content.current?.scrollTo?.({ top: 0 });
  }, [pane]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <SettingsHeader />
      <div className="flex min-h-0 flex-1">
        <SettingsSidebar
          ref={search}
          pane={pane}
          query={query}
          onQuery={setQuery}
          onSelect={show}
          onFound={found}
        />
        <SettingsContent ref={content} pane={pane} settings={settings} target={target} />
      </div>
      <UpdateDialog />
      <Toasts />
    </div>
  );
}
