import { create } from 'zustand';
import type {
  KnownHost,
  SecretStatus,
  SshProfile,
  SshProfileInput,
} from '@jafari-terminal/shared-types';

import { api } from '../ipc/api';

interface ProfilesState {
  profiles: SshProfile[];
  knownHosts: KnownHost[];
  secrets: SecretStatus | null;
  loaded: boolean;
  load: () => Promise<void>;
  loadKnownHosts: () => Promise<void>;
  loadSecrets: () => Promise<void>;
  create: (input: SshProfileInput) => Promise<SshProfile>;
  update: (id: string, input: SshProfileInput) => Promise<SshProfile>;
  remove: (id: string) => Promise<void>;
}

export const useProfiles = create<ProfilesState>((set, get) => ({
  profiles: [],
  knownHosts: [],
  secrets: null,
  loaded: false,
  load: async () => set({ profiles: await api.profilesList(), loaded: true }),
  loadKnownHosts: async () => set({ knownHosts: await api.knownHostsList() }),
  loadSecrets: async () => set({ secrets: await api.secretsStatus() }),
  create: async (input) => {
    const p = await api.profileCreate(input);
    await get().load();
    return p;
  },
  update: async (id, input) => {
    const p = await api.profileUpdate(id, input);
    await get().load();
    return p;
  },
  remove: async (id) => {
    await api.profileDelete(id);
    set((s) => ({ profiles: s.profiles.filter((p) => p.id !== id) }));
  },
}));

export function defaultProfileInput(): SshProfileInput {
  return {
    name: '',
    groupId: null,
    host: '',
    port: 22,
    username: '',
    authMethod: 'password',
    keyPath: '',
    jumpProfileId: null,
    keepaliveSecs: 30,
    keepaliveMax: 3,
    connectTimeoutSecs: 15,
    autoReconnect: true,
    termType: 'xterm-256color',
    notes: '',
    environment: 'none',
  };
}

export function toInput(p: SshProfile): SshProfileInput {
  return {
    name: p.name,
    groupId: p.groupId,
    host: p.host,
    port: p.port,
    username: p.username,
    authMethod: p.authMethod,
    keyPath: p.keyPath,
    jumpProfileId: p.jumpProfileId,
    keepaliveSecs: p.keepaliveSecs,
    keepaliveMax: p.keepaliveMax,
    connectTimeoutSecs: p.connectTimeoutSecs,
    autoReconnect: p.autoReconnect,
    termType: p.termType,
    notes: p.notes,
    environment: p.environment,
  };
}
