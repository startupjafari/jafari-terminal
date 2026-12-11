import type {
  AccessCapabilities,
  ListParams,
  ServerListQuery,
  ServerGroupRow,
  MemberListQuery,
  DeviceListQuery,
  MyDeviceListQuery,
  BreakGlassListQuery,
  PolicyListQuery,
  RevocationListQuery,
  Paged,
  AccessDecision,
  AccessRequest,
  AccessRequestQuery,
  AdminCounts,
  AuditQuery,
  AuditRecord,
  AuditVerification,
  BreakGlassCertificate,
  BreakGlassInput,
  BreakGlassIssued,
  CaEmergencyRetireRequest,
  CaEmergencyRetired,
  CaInfo,
  Device,
  EnrollmentToken,
  LocalLoginRequest,
  LocalLoginResponse,
  LocalPasswordChangeRequest,
  Me,
  Member,
  MemberInput,
  MemberPatch,
  Meta,
  Notification,
  NotificationQuery,
  Page,
  PendingChange,
  PendingChangeStatus,
  Policy,
  PolicyInput,
  PresenceEntry,
  Revocation,
  RevocationRequest,
  ResetCredentialsRequest,
  ScimStatus,
  ScimTokenIssued,
  SecuritySettings,
  ServerDiagnostics,
  ServerGroup,
  ServerGroupInput,
  SpaceSettings,
  TeamServer,
  TeamServerInput,
  Trust,
  WebauthnKey,
  WebauthnLoginRequest,
  WebauthnRegisterFinish,
  WebauthnRegistrationChallenge,
} from '@jafari-terminal/shared-types/team';

import type { GatewayApi } from './gateway';

export type { ServerGroupInput };

/**
 * Answer of a call the four-eyes rule may hold back
 * (`SecuritySettings.fourEyes`): `applied` is the usual `200` body; `pending`
 * is the `202` + `PendingChange` the server answers when the change now waits
 * for a second administrator. Nothing has changed in the second case.
 */
export type Outcome<T> =
  { status: 'applied'; value: T } | { status: 'pending'; change: PendingChange };

/**
 * Everything the admin console asks the Team Server. One interface, two
 * implementations: `HttpTeamApi` (the real API, api/http.ts) and the in-memory
 * fake of mock mode (mock/fake-api.ts). Screens only see this interface.
 * Phase 3 (gateway, sessions, recordings) is `GatewayApi` (api/gateway.ts).
 */
export interface TeamApi extends GatewayApi {
  meta(): Promise<Meta>;
  me(): Promise<Me>;
  /**
   * One step of the local sign-in (`POST /api/v1/auth/local`, HTTP 200 for
   * every `status`): `ok` sets the session cookie; the other statuses ask for
   * a password change, a TOTP enrolment or a TOTP code and a repeated call.
   * Wrong credentials are a 401, a locked account a 429.
   */
  loginLocal(req: LocalLoginRequest): Promise<LocalLoginResponse>;
  /** Replaces an initial password (`POST /api/v1/auth/local/password`, no session needed). */
  changeLocalPassword(req: LocalPasswordChangeRequest): Promise<void>;
  logout(): Promise<void>;
  trust(): Promise<Trust>;
  /** The signed-in member's own devices (`GET /api/v1/devices`). */
  myDevices(): Promise<Device[]>;
  /** One page of the member's own devices (the same route with `?page=`). */
  pageMyDevices(query: PageQuery<MyDeviceListQuery>): Promise<Paged<Device>>;

  // ── phase 3: security keys (WebAuthn) ──

  /**
   * The second step of a local sign-in with a security key instead of the
   * TOTP code (`POST /api/v1/auth/local/webauthn`); answers like
   * `loginLocal` after a right code. The challenge came with `totp_required`
   * (`LocalLoginResponse.webauthn`).
   */
  loginWebauthn(req: WebauthnLoginRequest): Promise<LocalLoginResponse>;
  /** The caller's own keys. */
  myWebauthnKeys(): Promise<WebauthnKey[]>;
  /** One page of the caller's own keys. */
  pageMyWebauthnKeys(query: PageQuery): Promise<Paged<WebauthnKey>>;
  /** Step 1 of adding a key: needs a current TOTP code; `409` at the limit. */
  startWebauthnRegistration(totp: string): Promise<WebauthnRegistrationChallenge>;
  /** Step 2: what the key answered, and a name for it. */
  finishWebauthnRegistration(req: WebauthnRegisterFinish): Promise<WebauthnKey>;
  removeWebauthnKey(id: string): Promise<void>;

  listMembers(): Promise<Member[]>;
  /** One page of the members table: the server searches, filters, sorts and counts. */
  pageMembers(query: PageQuery<MemberListQuery>): Promise<Paged<Member>>;
  createMember(input: MemberInput): Promise<Member>;
  /** Four-eyes: a role change to admin/owner may answer `pending`. */
  patchMember(id: string, patch: MemberPatch): Promise<Outcome<Member>>;
  /**
   * A new initial password and/or a cleared TOTP enrolment (separately since
   * phase 2); ends the member's sessions. Four-eyes: a reset of an admin/owner
   * or a full reset may answer `pending`.
   */
  resetMemberCredentials(id: string, req: ResetCredentialsRequest): Promise<Outcome<Member>>;

  listDevices(): Promise<Device[]>;
  /** One page of the devices table: the server searches (owner too), filters, sorts and counts. */
  pageDevices(query: PageQuery<DeviceListQuery>): Promise<Paged<Device>>;
  approveDevice(id: string): Promise<Device>;
  disableDevice(id: string): Promise<Device>;

  listGroups(): Promise<ServerGroup[]>;
  /** One page of the groups table, each group with the servers and policies that refer to it. */
  pageGroups(query: PageQuery): Promise<Paged<ServerGroupRow>>;
  createGroup(input: ServerGroupInput): Promise<ServerGroup>;
  updateGroup(id: string, input: ServerGroupInput): Promise<ServerGroup>;
  deleteGroup(id: string): Promise<void>;

  listServers(): Promise<TeamServer[]>;
  /** One page of the servers table: the server searches (group names too), filters, sorts and counts agents. */
  pageServers(query: PageQuery<ServerListQuery>): Promise<Paged<TeamServer>>;
  createServer(input: TeamServerInput): Promise<TeamServer>;
  /** Four-eyes: a change of who gets into a production server may answer `pending`. */
  updateServer(id: string, input: TeamServerInput): Promise<Outcome<TeamServer>>;
  deleteServer(id: string): Promise<void>;
  enrollServer(id: string): Promise<EnrollmentToken>;

  listPolicies(): Promise<Policy[]>;
  /** One page of the policies table: the server searches, filters, sorts and counts. */
  pagePolicies(query: PageQuery<PolicyListQuery>): Promise<Paged<Policy>>;
  /** Four-eyes: an enabled policy that grants production may answer `pending`. */
  createPolicy(input: PolicyInput): Promise<Outcome<Policy>>;
  updatePolicy(id: string, input: PolicyInput): Promise<Outcome<Policy>>;
  deletePolicy(id: string): Promise<void>;

  listRevocations(): Promise<Revocation[]>;
  /** One page of the revocations table: the server searches, filters, sorts and counts. */
  pageRevocations(query: PageQuery<RevocationListQuery>): Promise<Paged<Revocation>>;
  revoke(req: RevocationRequest): Promise<Revocation>;

  audit(query: Partial<AuditQuery>): Promise<Page<AuditRecord>>;
  /**
   * One numbered page of the audit log, cut by the store: newest first (`sort`
   * `at`/`seq` with `dir`), the `AuditQuery` filters, no search and no counts.
   * A `cursor` bounds it to the records before that sequence number.
   */
  pageAudit(query: PageQuery<AuditQuery>): Promise<Paged<AuditRecord>>;
  verifyAudit(): Promise<AuditVerification>;
  presence(): Promise<PresenceEntry[]>;
  /** One page of who is connected now: search, sort, distinct `members`/`servers`/`devices`. */
  pagePresence(query: PageQuery): Promise<Paged<PresenceEntry>>;
  cas(): Promise<CaInfo[]>;
  /** One page of the CA table, in its own order unless sorted (no filters of its own). */
  pageCas(query: PageQuery): Promise<Paged<CaInfo>>;

  /** Owner and admin may read; only the owner may save (an admin gets 403). */
  getSettings(): Promise<SpaceSettings>;
  saveSettings(settings: SpaceSettings): Promise<SpaceSettings>;

  // ── phase 2 ──

  /**
   * Pending access requests the caller may decide (`GET /access/requests?scope=approve`):
   * any signed-in member; never the caller's own requests.
   */
  accessRequestsToDecide(): Promise<AccessRequest[]>;
  /** One page of the inbox (`scope=approve`): the server searches, filters, sorts and counts. */
  pageAccessRequestsToDecide(query: PageQuery<AccessRequestFilter>): Promise<Paged<AccessRequest>>;
  /** Every request, newest first (admin, owner, auditor). */
  listAccessRequests(
    query?: Partial<Pick<AccessRequestQuery, 'status' | 'memberId'>>,
  ): Promise<AccessRequest[]>;
  /** One page of every request (admin, owner, auditor); `id` focuses one request. */
  pageAccessRequests(query: PageQuery<AccessRequestFilter>): Promise<Paged<AccessRequest>>;
  /** An admin, the owner or a named approver; the requester gets `403`. */
  decideAccessRequest(id: string, decision: AccessDecision): Promise<AccessRequest>;
  /** Ends an approved grant early (admin, owner). Issued certificates live on until they expire. */
  revokeAccessGrant(id: string, comment: string): Promise<AccessRequest>;

  // ── phase 3, client side (additive: an older server answers `404`) ──

  /** Whether the caller decides access requests at all (`GET /access/capabilities`): anybody. */
  accessCapabilities(): Promise<AccessCapabilities>;
  /**
   * Running grants of others the caller may end early
   * (`GET /access/requests?scope=granted`): anybody; never the caller's own.
   */
  accessGrantsToEnd(): Promise<AccessRequest[]>;
  /** One page of the running grants the caller may end (`scope=granted`). */
  pageAccessGrantsToEnd(query: PageQuery<AccessRequestFilter>): Promise<Paged<AccessRequest>>;
  /**
   * An approver ends a running grant early (`POST /access/requests/{id}/end`,
   * TD-040): an admin, the owner or a member the policy names now; the
   * requester gets `403`, an outsider `404`, a grant that no longer runs `409`.
   */
  endAccessGrant(id: string, comment: string): Promise<AccessRequest>;
  /** The numbers behind the badges in one call (`GET /admin/counts`): admin, owner, auditor. */
  adminCounts(): Promise<AdminCounts>;

  /** Admin, owner, auditor. */
  listPendingChanges(status?: PendingChangeStatus): Promise<PendingChange[]>;
  /** An admin or the owner who is not the author (`403` for the author). */
  approvePendingChange(id: string, comment: string): Promise<PendingChange>;
  rejectPendingChange(id: string, comment: string): Promise<PendingChange>;
  /** The author only. */
  cancelPendingChange(id: string): Promise<PendingChange>;

  /** Admin and owner read; only the owner saves, and with four-eyes on the save is `pending`. */
  getSecuritySettings(): Promise<SecuritySettings>;
  saveSecuritySettings(settings: SecuritySettings): Promise<Outcome<SecuritySettings>>;
  /** Admin, owner. */
  diagnostics(): Promise<ServerDiagnostics>;

  /** Owner only; `409` while a rotation of that kind is still open. */
  rotateCa(kind: 'user' | 'host'): Promise<CaInfo[]>;
  /** Owner only; `409` with the reasons while the CA is still needed. */
  retireCa(id: string): Promise<CaInfo[]>;
  /**
   * Owner only: retires a trust-only CA at once after its key leaked (D-46),
   * whatever still needs it. With four-eyes on the call is `pending`.
   */
  emergencyRetireCa(
    id: string,
    req: CaEmergencyRetireRequest,
  ): Promise<Outcome<CaEmergencyRetired>>;

  /** Admin, owner, auditor. */
  listNotifications(query?: Partial<NotificationQuery>): Promise<Notification[]>;
  /** Admin, owner. The read state is shared by all administrators. */
  readNotification(id: string): Promise<Notification>;
  readAllNotifications(): Promise<void>;

  /** Admin, owner, auditor. */
  listBreakGlass(): Promise<BreakGlassCertificate[]>;
  /** One page of the break-glass table; the state is taken by the server's clock. */
  pageBreakGlass(query: PageQuery<BreakGlassListQuery>): Promise<Paged<BreakGlassCertificate>>;
  /** Owner only. The certificate in the answer is shown once and stored nowhere. */
  issueBreakGlass(input: BreakGlassInput): Promise<BreakGlassIssued>;
  revokeBreakGlass(id: string, comment: string): Promise<BreakGlassCertificate>;

  /** Admin, owner. */
  scimStatus(): Promise<ScimStatus>;
  /** Owner only. Creates or replaces the token (shown once). */
  createScimToken(): Promise<ScimTokenIssued>;
  /** Owner only. Turns SCIM off. */
  deleteScimToken(): Promise<void>;
}

/**
 * The query of a server-paged table: the paging part (`page` is required — it is
 * what makes a list route answer with a page) and the list's own filters.
 */
export type PageQuery<F = object> = Partial<F> & Partial<ListParams> & { page: number };

/** The filters of the paged access-request tables (the member route's `scope` is the method's). */
export type AccessRequestFilter = Pick<AccessRequestQuery, 'status' | 'memberId' | 'id'>;
