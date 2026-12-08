import type {
  DockerActionResult,
  DockerCleanupPlan,
  DockerComposeCommand,
  DockerComposeConfig,
  DockerComposeProject,
  DockerComposeService,
  DockerComposeTarget,
  DockerContainer,
  DockerContainerAction,
  DockerDiskUsage,
  DockerEnvVar,
  DockerFileText,
  DockerFsEntry,
  DockerImage,
  DockerImageAction,
  DockerInfo,
  DockerNetwork,
  DockerNetworkAction,
  DockerObjectKind,
  DockerPruneTarget,
  DockerStats,
  DockerVolume,
  DockerVolumeAction,
  SudoChoice,
} from '@jafari-terminal/shared-types';

import { call } from '../../../ipc/api';

/**
 * Docker Manager IPC (ТЗ §7). Every call names a registry command through
 * typed parameters; the core builds and quotes the command line
 * (crates/jafari-core/src/remote/docker). Actions take `confirmed` for the
 * engine's confirmation round trip (`runConfirmed`).
 */
export const dockerApi = {
  info: (sessionId: string, sudo: SudoChoice) =>
    call<DockerInfo>('docker_info', { sessionId, sudo }),
  containers: (sessionId: string, sudo: SudoChoice) =>
    call<DockerContainer[]>('docker_containers', { sessionId, sudo }),
  stats: (sessionId: string, sudo: SudoChoice) =>
    call<DockerStats[]>('docker_stats', { sessionId, sudo }),
  images: (sessionId: string, sudo: SudoChoice) =>
    call<DockerImage[]>('docker_images', { sessionId, sudo }),
  volumes: (sessionId: string, sudo: SudoChoice) =>
    call<DockerVolume[]>('docker_volumes', { sessionId, sudo }),
  networks: (sessionId: string, sudo: SudoChoice) =>
    call<DockerNetwork[]>('docker_networks', { sessionId, sudo }),
  diskUsage: (sessionId: string, sudo: SudoChoice) =>
    call<DockerDiskUsage>('docker_disk_usage', { sessionId, sudo }),
  inspect: (sessionId: string, kind: DockerObjectKind, name: string, sudo: SudoChoice) =>
    call<string>('docker_inspect', { sessionId, kind, name, sudo }),
  env: (sessionId: string, container: string, sudo: SudoChoice) =>
    call<DockerEnvVar[]>('docker_container_env', { sessionId, container, sudo }),
  ls: (sessionId: string, container: string, path: string, sudo: SudoChoice) =>
    call<DockerFsEntry[]>('docker_container_ls', { sessionId, container, path, sudo }),
  volumeLs: (sessionId: string, volume: string, path: string, sudo: SudoChoice) =>
    call<DockerFsEntry[]>('docker_volume_ls', { sessionId, volume, path, sudo }),
  cat: (sessionId: string, container: string, path: string, sudo: SudoChoice) =>
    call<DockerFileText>('docker_container_cat', { sessionId, container, path, sudo }),
  containerAction: (
    sessionId: string,
    action: DockerContainerAction,
    ids: string[],
    sudo: SudoChoice,
    confirmed: boolean,
  ) =>
    call<DockerActionResult>('docker_container_action', {
      sessionId,
      action,
      ids,
      sudo,
      confirmed,
    }),
  imageAction: (
    sessionId: string,
    action: DockerImageAction,
    sudo: SudoChoice,
    confirmed: boolean,
  ) => call<DockerActionResult>('docker_image_action', { sessionId, action, sudo, confirmed }),
  volumeAction: (
    sessionId: string,
    action: DockerVolumeAction,
    sudo: SudoChoice,
    confirmed: boolean,
  ) => call<DockerActionResult>('docker_volume_action', { sessionId, action, sudo, confirmed }),
  networkAction: (
    sessionId: string,
    action: DockerNetworkAction,
    sudo: SudoChoice,
    confirmed: boolean,
  ) => call<DockerActionResult>('docker_network_action', { sessionId, action, sudo, confirmed }),
  composeProjects: (sessionId: string, sudo: SudoChoice) =>
    call<DockerComposeProject[]>('docker_compose_projects', { sessionId, sudo }),
  composeServices: (sessionId: string, project: string, sudo: SudoChoice) =>
    call<DockerComposeService[]>('docker_compose_services', { sessionId, project, sudo }),
  composeConfig: (sessionId: string, target: DockerComposeTarget, sudo: SudoChoice) =>
    call<DockerComposeConfig>('docker_compose_config', { sessionId, target, sudo }),
  composeAction: (
    sessionId: string,
    target: DockerComposeTarget,
    command: DockerComposeCommand,
    sudo: SudoChoice,
    confirmed: boolean,
  ) =>
    call<DockerActionResult>('docker_compose_action', {
      sessionId,
      target,
      command,
      sudo,
      confirmed,
    }),
  cleanupPlan: (sessionId: string, sudo: SudoChoice) =>
    call<DockerCleanupPlan>('docker_cleanup_plan', { sessionId, sudo }),
  prune: (sessionId: string, target: DockerPruneTarget, sudo: SudoChoice, confirmed: boolean) =>
    call<DockerActionResult>('docker_prune', { sessionId, target, sudo, confirmed }),
  /** Types `docker exec -it … sh` into the tab's shell (sudo: `sudo docker …`). */
  openTerminal: (sessionId: string, container: string, sudo: boolean) =>
    call<void>('docker_open_terminal', { sessionId, container, sudo }),
};
