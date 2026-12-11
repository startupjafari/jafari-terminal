import type {
  EnrollmentToken,
  Gateway,
  GatewayInput,
  GatewaySession,
  GatewaySessionQuery,
  GatewaySettings,
  HostCertificateIssued,
  GatewayListQuery,
  HostCertificateRequest,
  Page,
  Paged,
  ServerGatewayInfo,
  ServerPreparation,
  ServerGatewaySettings,
} from '@jafari-terminal/shared-types/team';

import { routes, withId } from './routes';
import type { PageQuery } from './types';

/**
 * Phase 3 routes (`gateway::routes` in crates/jafari-team-proto/src/gateway.rs;
 * ts-rs exports the types but not the constants). Only the admin routes: the
 * gateway's own routes are not the console's business.
 */
export const gatewayRoutes = {
  ADMIN_GATEWAYS: '/api/v1/admin/gateways',
  ADMIN_GATEWAY: '/api/v1/admin/gateways/{id}',
  ADMIN_GATEWAY_ENROLL: '/api/v1/admin/gateways/{id}/enroll',
  ADMIN_GATEWAY_SETTINGS: '/api/v1/admin/gateway-settings',
  ADMIN_SERVER_GATEWAY: '/api/v1/admin/servers/{id}/gateway',
  ADMIN_SERVER_HOST_CERTIFICATE: '/api/v1/admin/servers/{id}/host-certificate',
  ADMIN_GATEWAY_SESSIONS: '/api/v1/admin/gateway-sessions',
  ADMIN_GATEWAY_SESSION: '/api/v1/admin/gateway-sessions/{id}',
  ADMIN_GATEWAY_SESSION_TERMINATE: '/api/v1/admin/gateway-sessions/{id}/terminate',
  ADMIN_RECORDINGS: '/api/v1/admin/recordings',
  ADMIN_RECORDING: '/api/v1/admin/recordings/{id}',
  ADMIN_RECORDING_CAST: '/api/v1/admin/recordings/{id}/cast',
} as const;

/** `RECORDING_CONTENT_TYPE` of the contract. */
export const RECORDING_CONTENT_TYPE = 'application/x-asciicast';

export type SessionQuery = Partial<GatewaySessionQuery>;

/** `GatewaySessionQuery` as the query string; empty values are left out. */
export function sessionQueryString(query: SessionQuery): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== null && value !== undefined && value !== '') params.set(key, String(value));
  }
  return params.toString();
}

/** A streamed cast download. */
export interface CastDownload {
  stream: ReadableStream<Uint8Array>;
  /** `Content-Length` when the server sent one (it streams, so usually not). */
  size: number | null;
}

/**
 * The phase 3 part of `TeamApi`. Roles as the server checks them
 * (crates/jafari-team-server/src/http/gateway.rs): reads for owner, admin and
 * auditor; changes for owner and admin; the space's gateway settings for the
 * owner only.
 */
export interface GatewayApi {
  listGateways(): Promise<Gateway[]>;
  /** One page of the gateways table: the server searches, sorts and counts the states. */
  pageGateways(query: PageQuery<GatewayListQuery>): Promise<Paged<Gateway>>;
  createGateway(input: GatewayInput): Promise<Gateway>;
  /** A changed host re-issues the gateway's host certificate. */
  updateGateway(id: string, input: GatewayInput): Promise<Gateway>;
  /** Its token stops working; it ends its sessions. */
  deleteGateway(id: string): Promise<void>;
  /** One-time token (1 hour) and install command, shown once. */
  enrollGateway(id: string): Promise<EnrollmentToken>;

  getGatewaySettings(): Promise<GatewaySettings>;
  /** Owner only. */
  saveGatewaySettings(settings: GatewaySettings): Promise<GatewaySettings>;

  getServerGateway(serverId: string): Promise<ServerGatewayInfo>;
  saveServerGateway(serverId: string, settings: ServerGatewaySettings): Promise<ServerGatewayInfo>;
  /** Servers without an agent only (`409` otherwise). The certificate is shown once. */
  signHostCertificate(
    serverId: string,
    req: HostCertificateRequest,
  ): Promise<HostCertificateIssued>;

  /**
   * What a server without the agent needs to accept team certificates
   * (`GET /admin/servers/{id}/prepare`, TD-041): public material only; owner
   * and admin; `409` for a server with an agent, `404` on an older server.
   */
  serverPreparation(serverId: string): Promise<ServerPreparation>;

  listGatewaySessions(query?: SessionQuery): Promise<Page<GatewaySession>>;
  /**
   * One numbered page of the sessions, cut by the store: newest first (`sort`
   * `started` with `dir`), the `GatewaySessionQuery` filters, no search; count `live`.
   */
  pageGatewaySessions(query: PageQuery<GatewaySessionQuery>): Promise<Paged<GatewaySession>>;
  getGatewaySession(id: string): Promise<GatewaySession>;
  /** Owner, admin; `409` when it has ended already. */
  terminateGatewaySession(id: string, reason: string): Promise<GatewaySession>;

  /** Only recorded sessions (`recorded` forced to true). */
  listRecordings(query?: SessionQuery): Promise<Page<GatewaySession>>;
  /** `pageGatewaySessions` of the recorded sessions only. */
  pageRecordings(query: PageQuery<GatewaySessionQuery>): Promise<Paged<GatewaySession>>;
  getRecording(id: string): Promise<GatewaySession>;
  /**
   * The cast, streamed. Every call is an audit record (`recording.download`)
   * written before the first byte; `404` once retention removed it.
   */
  openRecordingCast(id: string, signal?: AbortSignal): Promise<CastDownload>;
  /** A same-origin URL to save the cast as a file (also audited); null when there is none (mock). */
  recordingCastUrl(id: string): string | null;
}

/** What the HTTP client lends the phase 3 routes. */
export interface GatewayHttpDeps {
  baseUrl: string;
  get<T>(path: string): Promise<T>;
  request<T>(method: string, path: string, opts?: { body?: unknown }): Promise<T>;
  stream(path: string, signal?: AbortSignal): Promise<CastDownload>;
}

export function createGatewayHttp(deps: GatewayHttpDeps): GatewayApi {
  const r = gatewayRoutes;
  const { get, request } = deps;
  const withQuery = (path: string, query: SessionQuery = {}) => {
    const qs = sessionQueryString(query);
    return qs ? `${path}?${qs}` : path;
  };
  return {
    listGateways: () => get(r.ADMIN_GATEWAYS),
    // The same «leave out empty values» query string as the session filters.
    pageGateways: (query) => get(withQuery(r.ADMIN_GATEWAYS, query as SessionQuery)),
    createGateway: (input) => request('POST', r.ADMIN_GATEWAYS, { body: input }),
    updateGateway: (id, input) => request('PUT', withId(r.ADMIN_GATEWAY, id), { body: input }),
    deleteGateway: (id) => request('DELETE', withId(r.ADMIN_GATEWAY, id)),
    enrollGateway: (id) => request('POST', withId(r.ADMIN_GATEWAY_ENROLL, id)),

    getGatewaySettings: () => get(r.ADMIN_GATEWAY_SETTINGS),
    saveGatewaySettings: (settings) => request('PUT', r.ADMIN_GATEWAY_SETTINGS, { body: settings }),

    getServerGateway: (id) => get(withId(r.ADMIN_SERVER_GATEWAY, id)),
    saveServerGateway: (id, settings) =>
      request('PUT', withId(r.ADMIN_SERVER_GATEWAY, id), { body: settings }),
    signHostCertificate: (id, req) =>
      request('POST', withId(r.ADMIN_SERVER_HOST_CERTIFICATE, id), { body: req }),
    serverPreparation: (id) => get(withId(routes.ADMIN_SERVER_PREPARE, id)),

    listGatewaySessions: (query) => get(withQuery(r.ADMIN_GATEWAY_SESSIONS, query)),
    pageGatewaySessions: (query) => get(withQuery(r.ADMIN_GATEWAY_SESSIONS, query as SessionQuery)),
    getGatewaySession: (id) => get(withId(r.ADMIN_GATEWAY_SESSION, id)),
    terminateGatewaySession: (id, reason) =>
      request('POST', withId(r.ADMIN_GATEWAY_SESSION_TERMINATE, id), { body: { reason } }),

    listRecordings: (query) => get(withQuery(r.ADMIN_RECORDINGS, query)),
    pageRecordings: (query) => get(withQuery(r.ADMIN_RECORDINGS, query as SessionQuery)),
    getRecording: (id) => get(withId(r.ADMIN_RECORDING, id)),
    openRecordingCast: (id, signal) => deps.stream(withId(r.ADMIN_RECORDING_CAST, id), signal),
    recordingCastUrl: (id) => deps.baseUrl + withId(r.ADMIN_RECORDING_CAST, id),
  };
}
