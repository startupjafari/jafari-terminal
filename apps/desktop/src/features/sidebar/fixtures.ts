import type {
  ConnectionGroup,
  HistoryEntry,
  SessionInfo,
  SshProfile,
  TunnelProfile,
} from '@jafari-terminal/shared-types';

/** Test data for the sidebar, servers and tunnels tests. */

export function profile(over: Partial<SshProfile> & { id: string }): SshProfile {
  return {
    name: over.id,
    groupId: null,
    host: `${over.id}.example.com`,
    port: 22,
    username: 'deploy',
    authMethod: 'password',
    keyPath: '',
    passwordSaved: false,
    jumpProfileId: null,
    keepaliveSecs: 30,
    keepaliveMax: 3,
    connectTimeoutSecs: 15,
    autoReconnect: true,
    termType: 'xterm-256color',
    notes: '',
    createdAt: 1,
    updatedAt: 1,
    lastConnectedAt: null,
    favorite: false,
    environment: 'none',
    ...over,
  };
}

export function group(over: Partial<ConnectionGroup> & { id: string }): ConnectionGroup {
  return {
    name: over.id,
    color: '#38bdf8',
    icon: 'server',
    description: '',
    sortOrder: 0,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  };
}

export function tunnel(over: Partial<TunnelProfile> & { id: string }): TunnelProfile {
  return {
    name: over.id,
    profileId: 'p1',
    kind: 'local',
    bindHost: '127.0.0.1',
    bindPort: 15432,
    targetHost: 'db',
    targetPort: 5432,
    autoStart: false,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

export function historyEntry(over: Partial<HistoryEntry> & { id: string }): HistoryEntry {
  return {
    profileId: 'p1',
    profileName: 'p1',
    host: 'h',
    port: 22,
    username: 'u',
    startedAt: 1_000,
    endedAt: 2_000,
    status: 'disconnected',
    errorCode: null,
    ...over,
  };
}

export function sshSession(
  id: string,
  profileId: string,
  state: SessionInfo['state'],
): SessionInfo {
  return {
    id,
    kind: {
      type: 'ssh',
      profileId,
      profileName: profileId,
      host: 'h',
      port: 22,
      username: 'u',
      viaJump: false,
    },
    title: profileId,
    state,
    exit: null,
    error: null,
    createdAt: 1,
    revision: 1,
    logging: null,
  };
}

/** A DataTransfer stand-in for drag-and-drop events in jsdom. */
export function fakeDataTransfer() {
  const data = new Map<string, string>();
  return {
    dropEffect: 'none',
    effectAllowed: 'all',
    get types() {
      return [...data.keys()];
    },
    setData: (type: string, value: string) => void data.set(type, value),
    getData: (type: string) => data.get(type) ?? '',
  };
}
