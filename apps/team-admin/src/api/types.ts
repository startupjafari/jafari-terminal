import type {
  AuditQuery,
  AuditRecord,
  AuditVerification,
  CaInfo,
  Device,
  EnrollmentToken,
  LocalLoginRequest,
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
  ServerGroup,
  SpaceSettings,
  TeamServer,
  TeamServerInput,
  Trust,
} from '@jafari-terminal/shared-types/team';

/** Body of group create/update: the contract has no `ServerGroupInput` (see CONTRACT GAPS). */
export type ServerGroupInput = Omit<ServerGroup, 'id'>;

/**
 * Everything the admin console asks the Team Server. One interface, two
 * implementations: `HttpTeamApi` (the real API, api/http.ts) and the in-memory
 * fake of mock mode (mock/fake-api.ts). Screens only see this interface.
 */
export interface TeamApi {
  meta(): Promise<Meta>;
  me(): Promise<Me>;
  loginLocal(req: LocalLoginRequest): Promise<void>;
  logout(): Promise<void>;
  trust(): Promise<Trust>;
  /** The signed-in member's own devices (`GET /api/v1/devices`). */
  myDevices(): Promise<Device[]>;

  listMembers(): Promise<Member[]>;
  createMember(input: MemberInput): Promise<Member>;
  patchMember(id: string, patch: MemberPatch): Promise<Member>;

  listDevices(): Promise<Device[]>;
  approveDevice(id: string): Promise<void>;
  disableDevice(id: string): Promise<void>;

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

  getSettings(): Promise<SpaceSettings>;
  saveSettings(settings: SpaceSettings): Promise<SpaceSettings>;
}
