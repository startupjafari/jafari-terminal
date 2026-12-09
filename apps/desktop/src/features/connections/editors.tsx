import { useEffect, useState } from 'react';
import { create } from 'zustand';
import type {
  ConnectionGroup,
  SshProfile,
  SshProfileInput,
  TunnelProfile,
} from '@jafari-terminal/shared-types';

import { api, type Credentials } from '../../ipc/api';
import { describeError } from '../../ipc/errors';
import { useGroups } from '../../stores/groups';
import { toast } from '../../stores/toasts';
import { useTunnels } from '../../stores/tunnels';
import { useCreateRequest } from '../../stores/ui';
import { VaultDialog } from '../security/VaultDialog';
import { CredentialDialog, HostKeyDialog } from '../terminal/SessionBanner';
import { GroupDialog } from './GroupDialog';
import { ProfileDialog } from './ProfileDialog';
import { TunnelDialog } from './TunnelDialog';
import { refusePersonalServers } from '../team/personal';

/**
 * The server, group and tunnel dialogs, open over whatever the window shows:
 * the sidebar, the servers table, the inspector, the tunnels view and the
 * palette («Создать → …») all edit through here.
 */
interface EditorsState {
  profile: SshProfile | 'new' | null;
  /** The group a new server starts in. */
  profileGroup: string | null;
  /** Fields a new server starts with (Домой's quick connect: host, port, user). */
  profilePrefill: Partial<SshProfileInput> | null;
  group: ConnectionGroup | 'new' | null;
  tunnel: TunnelProfile | 'new' | null;
  /** The vault must be unlocked first; this runs once it is. */
  vaultThen: (() => void) | null;
}

export const useEditors = create<EditorsState>(() => ({
  profile: null,
  profileGroup: null,
  profilePrefill: null,
  group: null,
  tunnel: null,
  vaultThen: null,
}));

/** Edits a server, or creates one (in `groupId`, with `prefill`, when given). */
export function editProfile(
  profile: SshProfile | 'new',
  groupId: string | null = null,
  prefill: Partial<SshProfileInput> | null = null,
) {
  // Team mode: the space may forbid personal servers (enforced by the UI).
  if (profile === 'new' && refusePersonalServers()) return;
  useEditors.setState({ profile, profileGroup: groupId, profilePrefill: prefill });
}

export function editGroup(group: ConnectionGroup | 'new') {
  useEditors.setState({ group });
}

export function editTunnel(tunnel: TunnelProfile | 'new') {
  useEditors.setState({ tunnel });
}

/** Asks for the master password, then runs `then` (an action that met a locked vault). */
export function unlockVault(then: () => void) {
  useEditors.setState({ vaultThen: then });
}

/** Mounted once (App): the dialogs and the tunnel login prompts. */
export function ConnectionEditors() {
  const { profile, profileGroup, profilePrefill, group, tunnel, vaultThen } = useEditors();
  const { create, update } = useGroups();
  useCreateRequest('server', () => editProfile('new'));
  useCreateRequest('group', () => editGroup('new'));
  useCreateRequest('tunnel', () => editTunnel('new'));

  return (
    <>
      <ProfileDialog
        open={profile !== null}
        initial={profile === 'new' ? null : profile}
        defaultGroupId={profileGroup}
        prefill={profilePrefill}
        onClose={() =>
          useEditors.setState({ profile: null, profileGroup: null, profilePrefill: null })
        }
      />
      <GroupDialog
        open={group !== null}
        initial={group === 'new' ? null : group}
        onClose={() => useEditors.setState({ group: null })}
        onSubmit={async (input) => {
          if (group && group !== 'new') {
            await update(group.id, input);
            toast.success(`Группа «${input.name.trim()}» сохранена`);
          } else {
            await create(input);
            toast.success(`Группа «${input.name.trim()}» создана`);
          }
        }}
      />
      <TunnelDialog
        open={tunnel !== null}
        initial={tunnel === 'new' ? null : tunnel}
        onClose={() => useEditors.setState({ tunnel: null })}
      />
      <VaultDialog
        open={vaultThen !== null}
        mode="unlock"
        onClose={() => useEditors.setState({ vaultThen: null })}
        onDone={() => {
          useEditors.setState({ vaultThen: null });
          vaultThen?.();
        }}
      />
      <TunnelPrompts />
    </>
  );
}

/**
 * A tunnel that stopped on an unknown host key, a missing/wrong password or
 * an encrypted key asks for it (once per new error), wherever it was started.
 */
function TunnelPrompts() {
  const statuses = useTunnels((s) => s.statuses);
  const [prompt, setPrompt] = useState<{
    tunnel: TunnelProfile;
    kind: 'hostkey' | 'password' | 'passphrase';
  } | null>(null);

  useEffect(
    () =>
      useTunnels.subscribe((st, prev) => {
        for (const t of st.tunnels) {
          const now = st.statuses[t.id];
          if (now?.state !== 'error' || now === prev.statuses[t.id] || !now.error) continue;
          const code = now.error.code;
          if (code === 'ssh.hostkey_unknown') setPrompt({ tunnel: t, kind: 'hostkey' });
          if (code === 'ssh.password_required' || code === 'ssh.auth_failed')
            setPrompt({ tunnel: t, kind: 'password' });
          if (code === 'ssh.passphrase_required' || code === 'ssh.wrong_passphrase')
            setPrompt({ tunnel: t, kind: 'passphrase' });
          // The saved password is in the locked vault: unlock, then start again.
          if (code === 'secrets.vault_locked')
            unlockVault(() => {
              api.tunnelStart(t.id, null).catch((e) => toast.error(describeError(e)));
            });
        }
      }),
    [],
  );

  const start = (t: TunnelProfile, credentials: Credentials | null = null) =>
    api.tunnelStart(t.id, credentials).catch((e) => toast.error(describeError(e)));
  const status = prompt ? statuses[prompt.tunnel.id] : undefined;
  if (!prompt || !status?.error) return null;
  const error = status.error;
  return (
    <>
      <HostKeyDialog
        open={prompt.kind === 'hostkey'}
        error={error}
        onClose={() => setPrompt(null)}
        onTrusted={() => {
          setPrompt(null);
          void start(prompt.tunnel);
        }}
      />
      <CredentialDialog
        open={prompt.kind === 'password' || prompt.kind === 'passphrase'}
        kind={prompt.kind === 'passphrase' ? 'passphrase' : 'password'}
        who={`${String(error.details?.username)}@${String(error.details?.host)}`}
        failed={error.code === 'ssh.auth_failed' || error.code === 'ssh.wrong_passphrase'}
        onClose={() => setPrompt(null)}
        onSubmit={(secret, save) => {
          setPrompt(null);
          const via = error.details?.viaJump === true;
          // A passphrase is never saved (it stays in memory for reconnects).
          const credentials: Credentials =
            prompt.kind === 'passphrase'
              ? via
                ? { jumpPassphrase: secret }
                : { passphrase: secret }
              : via
                ? { jumpPassword: secret, savePassword: save }
                : { password: secret, savePassword: save };
          void start(prompt.tunnel, credentials);
        }}
      />
    </>
  );
}
