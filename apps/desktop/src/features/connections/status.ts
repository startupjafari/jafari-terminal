import type { SessionState } from '@jafari-terminal/shared-types';

import type { Status } from '../../shared/ui/status-indicator';

/** A server's session state for people (dot tooltips, the inspector). */
export const SESSION_TEXT: Record<SessionState, string> = {
  idle: 'сессия не запущена',
  connecting: 'подключение…',
  connected: 'подключён',
  reconnecting: 'переподключение…',
  disconnected: 'сессия завершена',
  error: 'ошибка подключения',
  closing: 'сессия закрывается',
};

/** The dot next to a server with an open session (the status bar uses the same colours). */
export const SESSION_DOT: Record<SessionState, string> = {
  idle: 'bg-muted-foreground/50',
  connecting: 'bg-warning',
  connected: 'bg-success',
  reconnecting: 'bg-warning',
  disconnected: 'bg-muted-foreground/50',
  error: 'bg-destructive',
  closing: 'bg-muted-foreground/50',
};

/** The session state as a `StatusIndicator` mark (shape + colour, UI refactor v3). */
export const SESSION_STATUS: Record<SessionState, Status> = {
  idle: 'stopped',
  connecting: 'connecting',
  connected: 'ok',
  reconnecting: 'connecting',
  disconnected: 'stopped',
  error: 'error',
  closing: 'stopped',
};
