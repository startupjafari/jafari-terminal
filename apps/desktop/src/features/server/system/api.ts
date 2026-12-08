import type {
  ArchiveFormat,
  ArchiveListing,
  ProcessDetail,
  ProcessSignal,
  ProcessTable,
  ServiceAction,
  ServiceDetail,
  ServiceList,
  StorageDirUsage,
  StorageDockerUsage,
  StorageOverview,
  StorageScanKind,
  StorageScanResult,
  SystemActionOutcome,
  SudoChoice,
} from '@jafari-terminal/shared-types';

import { call } from '../../../ipc/api';

/**
 * IPC of the system tools (ТЗ §8, §9, §13, archives of §5; ADR-0024). The UI
 * names a method and typed values — never a command line: every command is
 * a registry entry of `jafari_core::remote::system`.
 */
export const systemApi = {
  // ---- services (ТЗ §8) ----
  services: (sessionId: string) => call<ServiceList>('services_list', { sessionId }),
  service: (sessionId: string, unit: string) =>
    call<ServiceDetail>('service_detail', { sessionId, unit }),
  serviceAction: (
    sessionId: string,
    unit: string,
    action: ServiceAction,
    sudo: SudoChoice,
    confirmed: boolean,
  ) => call<SystemActionOutcome>('service_action', { sessionId, unit, action, sudo, confirmed }),
  daemonReload: (sessionId: string, sudo: SudoChoice, confirmed: boolean) =>
    call<SystemActionOutcome>('services_daemon_reload', { sessionId, sudo, confirmed }),

  // ---- processes (ТЗ §9) ----
  processes: (sessionId: string) => call<ProcessTable>('processes_list', { sessionId }),
  process: (sessionId: string, pid: number, sudo: SudoChoice) =>
    call<ProcessDetail>('process_detail', { sessionId, pid, sudo }),
  signal: (
    sessionId: string,
    pids: number[],
    signal: ProcessSignal,
    sudo: SudoChoice,
    confirmed: boolean,
  ) => call<SystemActionOutcome>('process_signal', { sessionId, pids, signal, sudo, confirmed }),
  renice: (sessionId: string, pid: number, nice: number, sudo: SudoChoice, confirmed: boolean) =>
    call<SystemActionOutcome>('process_renice', { sessionId, pid, nice, sudo, confirmed }),

  // ---- storage (ТЗ §13) ----
  storage: (sessionId: string) => call<StorageOverview>('storage_overview', { sessionId }),
  usage: (sessionId: string, path: string, sudo: SudoChoice) =>
    call<StorageDirUsage>('storage_usage', { sessionId, path, sudo }),
  scan: (
    sessionId: string,
    kind: StorageScanKind,
    path: string | null,
    minMb: number | null,
    sudo: SudoChoice,
  ) => call<StorageScanResult>('storage_scan', { sessionId, kind, path, minMb, sudo }),
  docker: (sessionId: string, sudo: SudoChoice) =>
    call<StorageDockerUsage[]>('storage_docker', { sessionId, sudo }),
  removeFiles: (sessionId: string, paths: string[], sudo: SudoChoice, confirmed: boolean) =>
    call<SystemActionOutcome>('storage_remove_files', { sessionId, paths, sudo, confirmed }),

  // ---- archives (ТЗ §5) ----
  archiveList: (sessionId: string, path: string, sudo: SudoChoice) =>
    call<ArchiveListing>('archive_list', { sessionId, path, sudo }),
  archiveCreate: (
    sessionId: string,
    dir: string,
    names: string[],
    dest: string,
    format: ArchiveFormat,
    sudo: SudoChoice,
    confirmed: boolean,
  ) =>
    call<SystemActionOutcome>('archive_create', {
      sessionId,
      dir,
      names,
      dest,
      format,
      sudo,
      confirmed,
    }),
  archiveExtract: (
    sessionId: string,
    path: string,
    dest: string,
    overwrite: boolean,
    sudo: SudoChoice,
    confirmed: boolean,
  ) =>
    call<SystemActionOutcome>('archive_extract', {
      sessionId,
      path,
      dest,
      overwrite,
      sudo,
      confirmed,
    }),
};
