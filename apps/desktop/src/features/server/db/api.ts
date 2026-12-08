import type {
  DbConnection,
  DbConnectionInput,
  DbConnections,
  DbDiagnostics,
  DbHistoryEntry,
  DbPing,
  DbQueryResult,
  DbRedisKey,
  DbRedisKeys,
  DbResultSet,
  DbSchema,
  DbTableInfo,
} from '@jafari-terminal/shared-types';

import { call } from '../../../ipc/api';

/**
 * Database Manager IPC (ТЗ §21). Queries run on the server through its own
 * client; the core lexes and classifies the text, keeps writes behind a
 * confirmation (`runConfirmed`) and passwords in the secret store.
 */
export const dbApi = {
  connections: (sessionId: string) => call<DbConnections>('db_connections', { sessionId }),
  save: (sessionId: string, id: string | null, input: DbConnectionInput) =>
    call<DbConnection>('db_connection_save', { sessionId, id, input }),
  remove: (sessionId: string, id: string) => call<void>('db_connection_delete', { sessionId, id }),
  ping: (sessionId: string, id: string) => call<DbPing>('db_ping', { sessionId, id }),
  schema: (sessionId: string, id: string) => call<DbSchema>('db_schema', { sessionId, id }),
  table: (sessionId: string, id: string, schema: string, table: string) =>
    call<DbTableInfo>('db_table', { sessionId, id, schema, table }),
  browse: (
    sessionId: string,
    id: string,
    schema: string,
    table: string,
    filter: string,
    offset: number,
    limit: number,
  ) => call<DbResultSet>('db_browse', { sessionId, id, schema, table, filter, offset, limit }),
  query: (sessionId: string, id: string, text: string, maxRows: number, confirmed: boolean) =>
    call<DbQueryResult>('db_query', { sessionId, id, text, maxRows, confirmed }),
  activity: (sessionId: string, id: string) => call<DbResultSet>('db_activity', { sessionId, id }),
  diagnostics: (sessionId: string, id: string) =>
    call<DbDiagnostics>('db_diagnostics', { sessionId, id }),
  redisKeys: (sessionId: string, id: string, pattern: string, limit: number) =>
    call<DbRedisKeys>('db_redis_keys', { sessionId, id, pattern, limit }),
  redisKey: (sessionId: string, id: string, key: string) =>
    call<DbRedisKey>('db_redis_key', { sessionId, id, key }),
  history: (sessionId: string, id: string) =>
    call<DbHistoryEntry[]>('db_history', { sessionId, id }),
  clearHistory: (sessionId: string, id: string) =>
    call<void>('db_history_clear', { sessionId, id }),
};
