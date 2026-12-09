import type {
  AuditQuery,
  AuditRecord,
  AuditVerification,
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
  Page,
  Policy,
  PolicyInput,
  PresenceEntry,
  Revocation,
  RevocationRequest,
  ResetCredentialsRequest,
  ServerGroup,
  ServerGroupInput,
  SpaceSettings,
  TeamServer,
  TeamServerInput,
  Trust,
} from '@jafari-terminal/shared-types/team';

export type { ServerGroupInput };

/**
 * Everything the admin console asks the Team Server. One interface, two
 * implementations: `HttpTeamApi` (the real API, api/http.ts) and the in-memory
 * fake of mock mode (mock/fake-api.ts). Screens only see this interface.
 */
export interface TeamApi {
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

  listMembers(): Promise<Member[]>;
  createMember(input: MemberInput): Promise<Member>;
  patchMember(id: string, patch: MemberPatch): Promise<Member>;
  /** New initial password; also clears the member's TOTP enrolment and sessions. */
  resetMemberCredentials(id: string, req: ResetCredentialsRequest): Promise<Member>;

  listDevices(): Promise<Device[]>;
  approveDevice(id: string): Promise<Device>;
  disableDevice(id: string): Promise<Device>;

  listGroups(): Promise<ServerGroup[]>;
  createGroup(input: ServerGroupInput): Promise<ServerGroup>;
  updateGroup(id: string, input: ServerGroupInput): Promise<ServerGroup>;
  deleteGroup(id: string): Promise<void>;

  listServers(): Promise<TeamServer[]>;
  createServer(input: TeamServerInput): Promise<TeamServer>;
  updateServer(id: string, input: TeamServerInput): Promise<TeamServer>;
  deleteServer(id: string): Promise<void>;
  enrollServer(id: string): Promise<EnrollmentToken>;

  listPolicies(): Promise<Policy[]>;
  createPolicy(input: PolicyInput): Promise<Policy>;
  updatePolicy(id: string, input: PolicyInput): Promise<Policy>;
  deletePolicy(id: string): Promise<void>;

  listRevocations(): Promise<Revocation[]>;
  revoke(req: RevocationRequest): Promise<Revocation>;

  audit(query: Partial<AuditQuery>): Promise<Page<AuditRecord>>;
  verifyAudit(): Promise<AuditVerification>;
  presence(): Promise<PresenceEntry[]>;
  cas(): Promise<CaInfo[]>;

  /** Owner and admin may read; only the owner may save (an admin gets 403). */
  getSettings(): Promise<SpaceSettings>;
  saveSettings(settings: SpaceSettings): Promise<SpaceSettings>;
}
