import type {
  CurlImport,
  DiagRequest,
  DiagResult,
  HttpHistoryEntry,
  HttpResponse,
  HttpSendRequest,
  HttpSpec,
  NetOverview,
  NetPorts,
  NetSource,
  NetTraffic,
  PortScope,
  SaveRequestInput,
  SavedRequest,
  SudoChoice,
} from '@jafari-terminal/shared-types';

import { call } from '../../../ipc/api';

/**
 * IPC of the Network Manager (ТЗ §10) and the HTTP client (ТЗ §11), ADR-0025.
 * Typed requests only: every server command is a registry command in the
 * core (crates/jafari-core/src/remote/net), never a line from the UI.
 */
export const netApi = {
  overview: (sessionId: string) => call<NetOverview>('net_overview', { sessionId }),
  traffic: (sessionId: string) => call<NetTraffic>('net_traffic', { sessionId }),
  ports: (sessionId: string, scope: PortScope, sudo: SudoChoice) =>
    call<NetPorts>('net_ports', { sessionId, scope, sudo }),
  diagnose: (source: NetSource, sessionId: string | null, request: DiagRequest) =>
    call<DiagResult>('net_diagnose', { source, sessionId, request }),
  diagHistory: () => call<DiagResult[]>('net_diag_history'),
  diagHistoryClear: () => call<void>('net_diag_history_clear'),

  send: (request: HttpSendRequest) => call<HttpResponse>('http_send', { request }),
  history: () => call<HttpHistoryEntry[]>('http_history'),
  historyDelete: (id: string | null) => call<void>('http_history_delete', { id }),
  saved: () => call<SavedRequest[]>('http_saved'),
  save: (input: SaveRequestInput) => call<SavedRequest>('http_save', { input }),
  savedDelete: (id: string) => call<void>('http_saved_delete', { id }),
  importCurl: (text: string) => call<CurlImport>('http_import_curl', { text }),
  exportCurl: (spec: HttpSpec, includeSecrets: boolean, savedId: string | null) =>
    call<string>('http_export_curl', { spec, includeSecrets, savedId }),
};
