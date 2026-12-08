import { create } from 'zustand';
import type { DiagResult, HttpResponse, HttpSpec, NetSource } from '@jafari-terminal/shared-types';

import { emptySpec } from './model';

export type NetTab = 'overview' | 'ports' | 'diag';
export type DiagTool = 'ping' | 'ports' | 'dns' | 'trace' | 'route' | 'tls';

/** The diagnostics form: every tool's last values, kept while switching. */
export interface DiagForm {
  tool: DiagTool;
  source: NetSource;
  host: string;
  count: number;
  maxHops: number;
  dnsName: string;
  dnsType: string;
  dnsServer: string;
  ports: string;
  portTimeoutMs: number;
  tlsPort: number;
  serverName: string;
}

export interface HttpDraft {
  spec: HttpSpec;
  /** The saved request the form was opened from. */
  savedId: string | null;
  savedName: string;
  source: NetSource;
  response: HttpResponse | null;
  /** Where the shown response was sent from (the picker may have changed since). */
  sentFrom: NetSource | null;
  /** When the response came, to show «N s ago». */
  respondedAt: number | null;
}

/** What each server tab's network and HTTP sections show (kept per tab). */
interface NetUiState {
  tab: Record<string, NetTab>;
  diag: Record<string, DiagForm>;
  /** The result shown in the diagnostics (a fresh one or from the history). */
  shown: Record<string, DiagResult | null>;
  http: Record<string, HttpDraft>;
  setTab: (tabId: string, tab: NetTab) => void;
  patchDiag: (tabId: string, patch: Partial<DiagForm>) => void;
  show: (tabId: string, result: DiagResult | null) => void;
  patchHttp: (tabId: string, patch: Partial<HttpDraft>) => void;
}

export const DEFAULT_DIAG: DiagForm = {
  tool: 'ping',
  source: 'server',
  host: '',
  count: 4,
  maxHops: 30,
  dnsName: '',
  dnsType: 'A',
  dnsServer: '',
  ports: '22,80,443',
  portTimeoutMs: 2000,
  tlsPort: 443,
  serverName: '',
};

export function defaultDraft(): HttpDraft {
  return {
    spec: emptySpec(),
    savedId: null,
    savedName: '',
    source: 'local',
    response: null,
    sentFrom: null,
    respondedAt: null,
  };
}

/** The draft a tab without its own shows (one object: a stable selector result). */
export const EMPTY_DRAFT: HttpDraft = defaultDraft();

export const useNetUi = create<NetUiState>((set) => ({
  tab: {},
  diag: {},
  shown: {},
  http: {},
  setTab: (tabId, tab) => set((s) => ({ tab: { ...s.tab, [tabId]: tab } })),
  patchDiag: (tabId, patch) =>
    set((s) => ({
      diag: { ...s.diag, [tabId]: { ...(s.diag[tabId] ?? DEFAULT_DIAG), ...patch } },
    })),
  show: (tabId, result) => set((s) => ({ shown: { ...s.shown, [tabId]: result } })),
  patchHttp: (tabId, patch) =>
    set((s) => ({
      http: { ...s.http, [tabId]: { ...(s.http[tabId] ?? defaultDraft()), ...patch } },
    })),
}));
