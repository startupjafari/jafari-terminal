import { useEffect } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';

import { useFiles, viewOf } from '../../stores/files';
import { toast } from '../../stores/toasts';

/**
 * Files dropped from the OS onto the remote panel of the file browser
 * `viewId` (an element `[data-sftp-tab=viewId]` around a
 * `[data-panel="remote"]`) are uploaded to its current folder.
 */
export function useOsDropUpload(viewId: string) {
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    try {
      void getCurrentWebview()
        .onDragDropEvent((event) => {
          if (event.payload.type !== 'drop') return;
          const { x, y } = event.payload.position;
          const el = document.elementFromPoint(x / devicePixelRatio, y / devicePixelRatio);
          if (!el?.closest(`[data-sftp-tab="${viewId}"] [data-panel="remote"]`)) return;
          if (viewOf(useFiles.getState(), viewId).browser)
            void useFiles.getState().uploadPaths(viewId, event.payload.paths);
          else toast.info('SFTP ещё не открыт');
        })
        .then(
          (f) => (cancelled ? f() : (unlisten = f)),
          () => {},
        );
    } catch {
      // Not running inside Tauri (tests).
    }
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [viewId]);
}
