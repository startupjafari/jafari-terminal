import { Channel } from '@tauri-apps/api/core';
import type { LogQuery, LogSources, StreamEvent, SudoChoice } from '@jafari-terminal/shared-types';

import { api, call } from '../../../ipc/api';

/** Log Viewer IPC (ТЗ §12): sources, live streams, export. */
export const logsApi = {
  /** The journal (and how much of it the login user may read) and files under /var/log. */
  sources: (sessionId: string) => call<LogSources>('logs_sources', { sessionId }),
  /** Units that wrote to the journal. */
  journalUnits: (sessionId: string, sudo: SudoChoice) =>
    call<string[]>('logs_journal_units', { sessionId, sudo }),
  stop: (streamId: string) => call<boolean>('logs_stream_stop', { streamId }),
  /** Writes `text` to a file the user chose in the save dialog. */
  export: (path: string, text: string) => call<void>('logs_export', { path, text }),
};

export interface StreamHandle {
  readonly id: string;
  stop: () => void;
}

const decoder = new TextDecoder();

/**
 * Starts a live stream (`tail -F`, `journalctl -f`, `docker logs -f`): its
 * frames arrive on a Channel as JSON bytes and are acknowledged as they are
 * handled (credit flow control, ADR-0007), so a flood cannot pile up in the
 * webview. Frames that come before the id is known are acknowledged once
 * it is.
 */
export async function openStream(
  sessionId: string,
  query: LogQuery,
  onEvent: (e: StreamEvent) => void,
): Promise<StreamHandle> {
  let id: string | null = null;
  let owed = 0;
  const ack = (n: number) => {
    if (id) void api.streamAck(id, n).catch(() => {});
    else owed += n;
  };
  const ch = new Channel<ArrayBuffer>();
  ch.onmessage = (frame) => {
    const bytes = frame.byteLength;
    try {
      onEvent(JSON.parse(decoder.decode(frame)) as StreamEvent);
    } finally {
      ack(bytes);
    }
  };
  id = await call<string>('logs_stream_start', { sessionId, query, onFrame: ch });
  if (owed) {
    void api.streamAck(id, owed).catch(() => {});
    owed = 0;
  }
  const streamId = id;
  return {
    id: streamId,
    stop: () => void logsApi.stop(streamId).catch(() => {}),
  };
}
