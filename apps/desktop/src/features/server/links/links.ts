import { useEffect, useEffectEvent, useRef, useState } from 'react';

import type { CtxCommand } from '../../../app/contextMenu';
import { describeError } from '../../../ipc/errors';
import { t, type MessageKey } from '../../../shared/i18n';
import { useFiles, viewOf } from '../../../stores/files';
import { useLayout } from '../../../stores/layout';
import { toast } from '../../../stores/toasts';
import { useCapabilities, type CapsEntry } from '../capabilities';
import { serverFilesView } from '../files';
import { useEditorJump } from '../../files/editor/jump';
import { docKey, useServerEditor, type EditTarget } from '../../files/editor/store';
import {
  openServerSection,
  useSectionIntent,
  type SectionId,
  type SectionIntent,
} from '../navigate';
import { SECTIONS, sectionState } from '../sections';
import { linksApi } from './api';

/**
 * Links between the server's sections (ТЗ §32, ADR-0030). A link only
 * navigates or prefills; whatever it leads to still asks for its own
 * confirmation. A link to a section this server cannot open is shown
 * greyed with the reason (`linkReason`), never hidden silently.
 */

/** Where a link can lead: a section, or the tab's own terminal. */
export type LinkTarget = SectionId | 'terminal';

/** Why `target` cannot open on this server now, or null. */
export function reasonFor(target: LinkTarget, entry: CapsEntry | undefined): MessageKey | null {
  if (target === 'terminal') {
    // `cd` is typed into a POSIX shell: wait for the probe, refuse Windows.
    if (entry?.status === 'error') return 'reason.failed';
    const caps = entry && 'caps' in entry ? entry.caps : undefined;
    if (!caps) return 'reason.detecting';
    return caps.posix ? null : 'reason.notPosix';
  }
  const def = SECTIONS.find((s) => s.id === target);
  if (!def) return 'reason.failed';
  const state = sectionState(def, entry);
  return state.ok ? null : state.reason;
}

export function linkReason(sessionId: string, target: LinkTarget): MessageKey | null {
  return reasonFor(target, useCapabilities.getState().bySession[sessionId]);
}

export function useLinkReason(sessionId: string, target: LinkTarget): MessageKey | null {
  const entry = useCapabilities((s) => s.bySession[sessionId]);
  return reasonFor(target, entry);
}

/** Follows a link: opens the section with the intent, or says why it cannot. */
export function followLink(tabId: string, sessionId: string, intent: SectionIntent): boolean {
  const reason = linkReason(sessionId, intent.section);
  if (reason) {
    toast.error(t(reason));
    return false;
  }
  openServerSection(tabId, intent);
  return true;
}

/**
 * A context-menu item for a link: greyed with the reason when the target
 * cannot open (the menu rules hide unavailable commands; a link says why).
 */
export function linkItem(
  tabId: string,
  sessionId: string,
  intent: SectionIntent,
  label: string,
): CtxCommand {
  const reason = linkReason(sessionId, intent.section);
  if (reason) {
    return {
      label: t('links.unavailable', { label, reason: t(reason) }),
      enabled: false,
      action: () => {},
    };
  }
  return { label, action: () => openServerSection(tabId, intent) };
}

/** «Терминал здесь» as a menu item (greyed on a non-POSIX server). */
export function terminalItem(tabId: string, sessionId: string, dir: string): CtxCommand {
  const label = t('links.terminalHere');
  const reason = linkReason(sessionId, 'terminal');
  if (reason) {
    return {
      label: t('links.unavailable', { label, reason: t(reason) }),
      enabled: false,
      action: () => {},
    };
  }
  return { label, action: () => void openTerminalHere(tabId, sessionId, dir) };
}

/**
 * Applies the section's pending intent once, then consumes it. `apply`
 * runs in an effect (state setters are fine) and may be a new function on
 * every render.
 */
export function useIntent<S extends SectionId>(
  tabId: string,
  section: S,
  apply: (intent: Extract<SectionIntent, { section: S }>) => void,
) {
  const { intent, consume } = useSectionIntent(tabId, section);
  const run = useEffectEvent((i: Extract<SectionIntent, { section: S }>) => {
    apply(i);
    consume();
  });
  useEffect(() => {
    if (intent) run(intent);
  }, [intent]);
}

/**
 * Waits for `want` (set by a link) to appear in `rows`, then calls
 * `onFound` once per `want` (by identity); `notFound` when the loaded list
 * does not have it (the process ended, the container was removed).
 */
export function useWhenFound<T, W>(
  rows: readonly T[] | null | undefined,
  want: W | null,
  match: (row: T, want: W) => boolean,
  onFound: (row: T, want: W) => void,
  notFound?: (want: W) => string,
) {
  const handled = useRef<W | null>(null);
  const check = useEffectEvent((w: W, list: readonly T[]) => {
    handled.current = w;
    const row = list.find((r) => match(r, w));
    if (row !== undefined) onFound(row, w);
    else if (notFound) toast.info(notFound(w));
  });
  useEffect(() => {
    if (want !== null && rows && handled.current !== want) check(want, rows);
  }, [want, rows]);
}

/** `useWhenFound` with its own `want`: returns the setter an intent calls. */
export function usePending<T, W>(
  rows: readonly T[] | null | undefined,
  match: (row: T, want: W) => boolean,
  onFound: (row: T, want: W) => void,
  notFound?: (want: W) => string,
) {
  // Boxed: a new request for an equal value (a second click) is a new want.
  const [want, setWant] = useState<{ w: W } | null>(null);
  useWhenFound<T, { w: W }>(
    rows,
    want,
    (r, x) => match(r, x.w),
    (r, x) => onFound(r, x.w),
    notFound && ((x) => notFound(x.w)),
  );
  return (w: W) => setWant({ w });
}

/** Shows the terminal and types `cd -- '<dir>'` into its shell. */
export async function openTerminalHere(tabId: string, sessionId: string, dir: string) {
  const reason = linkReason(sessionId, 'terminal');
  if (reason) {
    toast.error(t(reason));
    return;
  }
  try {
    await linksApi.terminalCd(sessionId, dir);
    useLayout.getState().setServerView(tabId, { section: 'terminal' });
  } catch (e) {
    toast.error(`${t('links.terminalFailed')}: ${describeError(e)}`);
  }
}

/**
 * Opens a server file in the editor of `sessionId` (the SFTP channel is
 * opened first when «Файлы» has not done it yet), at `line` when given.
 */
export async function openRemoteFile(
  sessionId: string,
  path: string,
  where: string,
  line?: number,
): Promise<EditTarget | null> {
  const viewId = serverFilesView(sessionId);
  try {
    if (!viewOf(useFiles.getState(), viewId).browser) {
      await useFiles.getState().initLocal(viewId);
      await useFiles.getState().open(viewId, sessionId);
    }
    const v = viewOf(useFiles.getState(), viewId);
    if (!v.browser) throw new Error(v.error ?? t('links.noSftp'));
    const target: EditTarget = {
      side: 'remote',
      browserId: v.browser.id,
      path,
      name: path.slice(path.lastIndexOf('/') + 1) || path,
      where,
    };
    useServerEditor.getState().openDoc(sessionId, target);
    if (line !== undefined && line > 0) useEditorJump.getState().request(docKey(target), line);
    return target;
  } catch (e) {
    toast.error(describeError(e));
    return null;
  }
}
