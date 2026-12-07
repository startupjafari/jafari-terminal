import type {
  AuditEntry,
  MetricsSample,
  OperationInfo,
  ServerCapabilities,
  ServerInventory,
} from '@jafari-terminal/shared-types';

import { call } from './api';

/**
 * Server Workspace IPC (ТЗ §24): the UI names a registry command or asks for
 * typed data — it never builds a command line. Everything runs in the core's
 * remote engine (crates/jafari-core/src/remote).
 */
export const serverApi = {
  /** What the server behind an SSH session can do; cached per connection. */
  capabilities: (sessionId: string, refresh = false) =>
    call<ServerCapabilities>('server_capabilities', { sessionId, refresh }),
  /** One Overview poll: counters (rates are computed from two) and top processes. */
  metrics: (sessionId: string) => call<MetricsSample>('server_metrics', { sessionId }),
  /** Mounts, logged-in users, services and containers. */
  inventory: (sessionId: string) => call<ServerInventory>('server_inventory', { sessionId }),
  /** Running operations first, then recently finished ones. */
  operations: () => call<OperationInfo[]>('operations_list'),
  cancelOperation: (id: string) => call<void>('operation_cancel', { id }),
  /** Newest action-journal entries. */
  audit: (limit = 200) => call<AuditEntry[]>('audit_list', { limit }),
};
