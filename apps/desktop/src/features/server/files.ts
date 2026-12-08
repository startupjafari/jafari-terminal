import { useEffect, useRef } from 'react';

import { useFiles, viewOf } from '../../stores/files';
import { useLayout } from '../../stores/layout';
import { useSessions } from '../../stores/sessions';
import { useServerEditor, type EditTarget } from '../files/editor/store';

/** The files store's view of a server's own file browser (one per SSH session). */
export const serverFilesView = (sessionId: string) => `srv:${sessionId}`;

/**
 * Keeps the server's SFTP channel open over its SSH session (no second
 * login): opens it once connected, reopens it after a reconnect. A failure
 * is shown with a retry, not retried in a loop.
 */
export function useServerFiles(sessionId: string) {
  const viewId = serverFilesView(sessionId);
  const view = useFiles((s) => viewOf(s, viewId));
  const connected = useSessions((s) => s.sessions[sessionId]?.state === 'connected');
  const wasDown = useRef(false);

  useEffect(() => {
    void useFiles.getState().initLocal(viewId);
  }, [viewId]);

  useEffect(() => {
    const v = viewOf(useFiles.getState(), viewId);
    if (!connected) {
      if (v.browser) wasDown.current = true;
      return;
    }
    if (wasDown.current && v.browser) {
      wasDown.current = false;
      void useFiles.getState().reopen(viewId);
      return;
    }
    if (v.browser || v.opening || v.error) return;
    void useFiles.getState().open(viewId, sessionId);
  }, [viewId, sessionId, connected]);

  return { viewId, view, connected };
}

/** Opens a file in the server's editor and shows the editor. */
export function editInServer(tabId: string, sessionId: string, target: EditTarget) {
  useServerEditor.getState().openDoc(sessionId, target);
  useLayout.getState().setServerView(tabId, { section: 'editor' });
}
