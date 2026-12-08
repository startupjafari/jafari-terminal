import { Channel, invoke } from '@tauri-apps/api/core';
import type {
  AppInfo,
  BenchReport,
  BenchRequest,
  CloseReport,
  CommandName,
  ConnectionGroup,
  GroupInput,
  ImportReport,
  KnownHost,
  SecretStatus,
  SessionInfo,
  Settings,
  ShellSpec,
  SshProfile,
  SshProfileInput,
  Workspace,
  WorkspaceLayout,
  ConflictPolicy,
  FileEntry,
  SftpBrowser,
  TransferInfo,
  TunnelInput,
  TunnelProfile,
  TunnelStatus,
  Snippet,
  SnippetInput,
  DangerReport,
  BroadcastResult,
  LogFileInfo,
  HistoryEntry,
  HostProbe,
  ProfileProbe,
  SshConfigImport,
  ReportOptions,
  FileSide,
  SearchResult,
  CompareResult,
  SyncDirection,
  SyncItem,
  SyncReport,
  ChmodScope,
  CopyProgress,
  CopyReport,
  ChmodReport,
  TextFile,
  UpdateCheck,
} from '@jafari-terminal/shared-types';

/** Secrets typed for one connection attempt: sent to the core, never returned. */
export interface Credentials {
  password?: string;
  passphrase?: string;
  jumpPassword?: string;
  jumpPassphrase?: string;
  savePassword?: boolean;
}

import { toIpcError, type IpcError } from './errors';

// ── s7e: failed-command listeners (ADR-0034: a refused sudo password is not resent) ──
type IpcErrorListener = (
  cmd: CommandName,
  args: Record<string, unknown> | undefined,
  error: IpcError,
) => void;
const errorListeners = new Set<IpcErrorListener>();

/** Hears every failed command; returns the unsubscribe. */
export function onIpcError(listener: IpcErrorListener): () => void {
  errorListeners.add(listener);
  return () => errorListeners.delete(listener);
}
// ── end s7e ──

/** The only place that calls `invoke`: command names are checked against the Rust list. */
export async function call<T>(cmd: CommandName, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    const err = toIpcError(e);
    for (const l of errorListeners) l(cmd, args, err);
    throw err;
  }
}

function channel(onFrame: (frame: ArrayBuffer) => void): Channel<ArrayBuffer> {
  const ch = new Channel<ArrayBuffer>();
  ch.onmessage = onFrame;
  return ch;
}

export const api = {
  appInfo: () => call<AppInfo>('app_info'),

  // Application updates (ADR-0036).
  updateCheck: () => call<UpdateCheck>('update_check'),
  updateInstall: () => call<null>('update_install'),
  updateOpenReleases: () => call<null>('update_open_releases'),

  settingsGet: () => call<Settings>('settings_get'),
  settingsSave: (settings: Settings) => call<Settings>('settings_save', { settings }),

  groupsList: () => call<ConnectionGroup[]>('groups_list'),
  groupCreate: (input: GroupInput) => call<ConnectionGroup>('group_create', { input }),
  groupUpdate: (id: string, input: GroupInput) =>
    call<ConnectionGroup>('group_update', { id, input }),
  groupDelete: (id: string) => call<void>('group_delete', { id }),
  groupsReorder: (ids: string[]) => call<ConnectionGroup[]>('groups_reorder', { ids }),

  ipcPing: (seq: number) => call<number>('ipc_ping', { seq }),
  streamAck: (streamId: string, bytes: number) => call<boolean>('stream_ack', { streamId, bytes }),

  shellsList: () => call<ShellSpec[]>('shells_list'),
  sessionsList: () => call<SessionInfo[]>('sessions_list'),
  /** Opens a local shell; output arrives as binary frames on `onOutput`. */
  sessionOpenLocal: (
    shellId: string | null,
    cols: number,
    rows: number,
    onOutput: (frame: ArrayBuffer) => void,
  ) =>
    call<SessionInfo>('session_open_local', { shellId, cols, rows, onOutput: channel(onOutput) }),
  sessionAttach: (id: string, onOutput: (frame: ArrayBuffer) => void) =>
    call<void>('session_attach', { id, onOutput: channel(onOutput) }),
  sessionWrite: (id: string, data: string, binary = false) =>
    call<void>('session_write', { id, data, binary }),
  sessionResize: (id: string, cols: number, rows: number) =>
    call<void>('session_resize', { id, cols, rows }),
  sessionClose: (id: string) => call<CloseReport>('session_close', { id }),
  /**
   * Host metrics of a connected SSH session, no agent: a fixed read-only command
   * on its own channel (`metrics` every few seconds, `top` on demand, `info` once).
   */
  sessionHostProbe: (sessionId: string, kind: 'metrics' | 'top' | 'info') =>
    call<HostProbe>('session_host_probe', { sessionId, kind }),

  sessionOpenSsh: (
    profileId: string,
    cols: number,
    rows: number,
    credentials: Credentials | null,
    onOutput: (frame: ArrayBuffer) => void,
  ) =>
    call<SessionInfo>('session_open_ssh', {
      profileId,
      cols,
      rows,
      credentials,
      onOutput: channel(onOutput),
    }),
  sessionReconnect: (id: string, credentials: Credentials | null = null) =>
    call<void>('session_reconnect', { id, credentials }),

  profilesList: () => call<SshProfile[]>('profiles_list'),
  profileCreate: (input: SshProfileInput) => call<SshProfile>('profile_create', { input }),
  profileUpdate: (id: string, input: SshProfileInput) =>
    call<SshProfile>('profile_update', { id, input }),
  profileDelete: (id: string) => call<void>('profile_delete', { id }),
  profileForgetPassword: (id: string) => call<void>('profile_forget_password', { id }),
  profileSetFavorite: (id: string, favorite: boolean) =>
    call<SshProfile>('profile_set_favorite', { id, favorite }),

  workspacesList: () => call<Workspace[]>('workspaces_list'),
  workspaceSave: (name: string, layout: WorkspaceLayout, autoConnect: boolean) =>
    call<Workspace>('workspace_save', { name, layout, autoConnect }),
  workspaceOpen: (id: string) => call<Workspace>('workspace_open', { id }),
  workspaceDelete: (id: string) => call<void>('workspace_delete', { id }),
  workspaceAutosavePut: (layout: WorkspaceLayout) =>
    call<void>('workspace_autosave_put', { layout }),
  workspaceAutosaveGet: () => call<Workspace | null>('workspace_autosave_get'),

  knownHostsList: () => call<KnownHost[]>('known_hosts_list'),
  knownHostDelete: (id: string) => call<void>('known_host_delete', { id }),
  knownHostTrust: (token: string) => call<KnownHost>('known_host_trust', { token }),
  knownHostsImport: (path: string | null) => call<ImportReport>('known_hosts_import', { path }),
  /** Hosts of `~/.ssh/config` (or an absolute `path`) as profiles; saved ones are skipped. */
  profilesImportSshConfig: (path: string | null = null) =>
    call<SshConfigImport>('profiles_import_ssh_config', { path }),

  secretsStatus: () => call<SecretStatus>('secrets_status'),
  vaultCreate: (master: string) => call<SecretStatus>('vault_create', { master }),
  vaultUnlock: (master: string) => call<SecretStatus>('vault_unlock', { master }),
  vaultLock: () => call<SecretStatus>('vault_lock'),

  sftpOpen: (sessionId: string) => call<SftpBrowser>('sftp_open', { sessionId }),
  sftpReopen: (browserId: string) => call<SftpBrowser>('sftp_reopen', { browserId }),
  sftpClose: (browserId: string) => call<void>('sftp_close', { browserId }),
  sftpList: (browserId: string, path: string) =>
    call<FileEntry[]>('sftp_list', { browserId, path }),
  sftpMkdir: (browserId: string, dir: string, name: string) =>
    call<string>('sftp_mkdir', { browserId, dir, name }),
  sftpRename: (browserId: string, path: string, name: string) =>
    call<string>('sftp_rename', { browserId, path, name }),
  sftpRemove: (browserId: string, path: string) => call<void>('sftp_remove', { browserId, path }),
  sftpChmod: (browserId: string, path: string, mode: number) =>
    call<void>('sftp_chmod', { browserId, path, mode }),
  localHome: () => call<string>('local_home'),
  localList: (path: string) => call<FileEntry[]>('local_list', { path }),
  localMkdir: (dir: string, name: string) => call<string>('local_mkdir', { dir, name }),
  localRename: (path: string, name: string) => call<string>('local_rename', { path, name }),
  localRemove: (path: string) => call<void>('local_remove', { path }),
  localChmod: (path: string, mode: number) => call<void>('local_chmod', { path, mode }),
  transferUpload: (
    browserId: string,
    localPaths: string[],
    remoteDir: string,
    policy: ConflictPolicy,
  ) => call<TransferInfo[]>('transfer_upload', { browserId, localPaths, remoteDir, policy }),
  transferDownload: (
    browserId: string,
    remotePaths: string[],
    localDir: string,
    policy: ConflictPolicy,
  ) => call<TransferInfo[]>('transfer_download', { browserId, remotePaths, localDir, policy }),
  transfersList: () => call<TransferInfo[]>('transfers_list'),
  transferCancel: (id: string) => call<boolean>('transfer_cancel', { id }),
  transferRetry: (id: string) => call<TransferInfo>('transfer_retry', { id }),
  transferResolve: (id: string, policy: ConflictPolicy) =>
    call<boolean>('transfer_resolve', { id, policy }),
  transfersClear: () => call<void>('transfers_clear'),

  // File manager: long operations take a caller-chosen `requestId` that
  // `filesCancel` stops. `browserId` is null for the local side.
  filesSearch: (
    requestId: string,
    side: FileSide,
    browserId: string | null,
    root: string,
    pattern: string,
    includeHidden: boolean,
  ) =>
    call<SearchResult>('files_search', {
      requestId,
      side,
      browserId,
      root,
      pattern,
      includeHidden,
    }),
  filesCancel: (requestId: string) => call<boolean>('files_cancel', { requestId }),
  filesCompare: (
    requestId: string,
    browserId: string,
    localRoot: string,
    remoteRoot: string,
    includeHidden: boolean,
  ) =>
    call<CompareResult>('files_compare', {
      requestId,
      browserId,
      localRoot,
      remoteRoot,
      includeHidden,
    }),
  filesSync: (
    browserId: string,
    localRoot: string,
    remoteRoot: string,
    direction: SyncDirection,
    items: SyncItem[],
    policy: ConflictPolicy,
    allowDelete: boolean,
  ) =>
    call<SyncReport>('files_sync', {
      browserId,
      localRoot,
      remoteRoot,
      direction,
      items,
      policy,
      allowDelete,
    }),
  filesChmodRecursive: (
    requestId: string,
    side: FileSide,
    browserId: string | null,
    path: string,
    mode: number,
    scope: ChmodScope,
  ) =>
    call<ChmodReport>('files_chmod_recursive', {
      requestId,
      side,
      browserId,
      path,
      mode,
      scope,
    }),
  filesReadText: (side: FileSide, browserId: string | null, path: string) =>
    call<TextFile>('files_read_text', { side, browserId, path }),
  /** `expectedVersion` null overwrites whatever the file holds now. */
  filesWriteText: (
    side: FileSide,
    browserId: string | null,
    path: string,
    content: string,
    expectedVersion: string | null,
  ) => call<TextFile>('files_write_text', { side, browserId, path, content, expectedVersion }),
  /** An empty file, only if the name is free (`sftp.exists` otherwise). */
  filesCreateFile: (side: FileSide, browserId: string | null, dir: string, name: string) =>
    call<string>('files_create_file', { side, browserId, dir, name }),
  /**
   * Copies (or moves) items into a folder of the same side. Never replaces
   * anything: `policy` `ask` stops with `sftp.exists` before any change,
   * `skip` leaves taken names, `rename` keeps both. Cancel with `filesCancel`.
   */
  filesPlace: (
    op: 'copy' | 'move',
    requestId: string,
    side: FileSide,
    browserId: string | null,
    sources: string[],
    destDir: string,
    newName: string | null,
    policy: Exclude<ConflictPolicy, 'overwrite'>,
    onProgress: (p: CopyProgress) => void,
  ) => {
    const channel = new Channel<CopyProgress>();
    channel.onmessage = onProgress;
    return call<CopyReport>(op === 'copy' ? 'files_copy' : 'files_move', {
      requestId,
      side,
      browserId,
      sources,
      destDir,
      newName,
      policy,
      onProgress: channel,
    });
  },

  tunnelsList: () => call<TunnelProfile[]>('tunnels_list'),
  tunnelStatuses: () => call<TunnelStatus[]>('tunnel_statuses'),
  tunnelCreate: (input: TunnelInput) => call<TunnelProfile>('tunnel_create', { input }),
  tunnelUpdate: (id: string, input: TunnelInput) =>
    call<TunnelProfile>('tunnel_update', { id, input }),
  tunnelDelete: (id: string) => call<void>('tunnel_delete', { id }),
  tunnelStart: (id: string, credentials: Credentials | null = null) =>
    call<TunnelStatus>('tunnel_start', { id, credentials }),
  tunnelStop: (id: string) => call<TunnelStatus>('tunnel_stop', { id }),
  tunnelCheckPort: (host: string, port: number) =>
    call<boolean>('tunnel_check_port', { host, port }),

  snippetsList: () => call<Snippet[]>('snippets_list'),
  snippetCreate: (input: SnippetInput) => call<Snippet>('snippet_create', { input }),
  snippetUpdate: (id: string, input: SnippetInput) =>
    call<Snippet>('snippet_update', { id, input }),
  snippetDelete: (id: string) => call<void>('snippet_delete', { id }),
  snippetsExport: (path: string) => call<number>('snippets_export', { path }),
  snippetsImport: (path: string) => call<number>('snippets_import', { path }),
  commandAssess: (command: string) => call<DangerReport>('command_assess', { command }),
  sessionBroadcast: (ids: string[], data: string) =>
    call<BroadcastResult[]>('session_broadcast', { ids, data }),
  sessionSetLogging: (id: string, enable: boolean) =>
    call<string | null>('session_set_logging', { id, enable }),
  sessionLogs: () => call<LogFileInfo[]>('session_logs'),
  sessionLogExport: (name: string, destDir: string) =>
    call<string>('session_log_export', { name, destDir }),
  sessionLogDelete: (name: string) => call<void>('session_log_delete', { name }),
  historyList: (limit?: number) => call<HistoryEntry[]>('history_list', { limit: limit ?? null }),
  historyClear: () => call<void>('history_clear'),
  appTakeStartupWorkspace: () => call<string | null>('app_take_startup_workspace'),
  profileProbe: (id: string) => call<ProfileProbe>('profile_probe', { id }),
  diagnosticReport: (options: ReportOptions) => call<string>('diagnostic_report', { options }),
  diagnosticReportExport: (destDir: string, options: ReportOptions) =>
    call<string>('diagnostic_report_export', { destDir, options }),

  /** Streams binary frames to `onFrame`; each frame is acknowledged after processing. */
  ipcBenchmark: (
    request: BenchRequest,
    streamId: string,
    onFrame: (frame: ArrayBuffer) => void,
  ): Promise<BenchReport> => {
    const channel = new Channel<ArrayBuffer>();
    channel.onmessage = onFrame;
    return call<BenchReport>('ipc_benchmark', { request, streamId, onFrame: channel });
  },
};
