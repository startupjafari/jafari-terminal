// UI refactor v3, Docker agent. Spread into en.ts as one block.

import type { ui3DockerRu } from './ui3.docker.ru';

export const ui3DockerEn: Record<keyof typeof ui3DockerRu, string> = {
  // ── shared header ──
  'ui3.docker.info': 'Docker {version} · {running} of {total} running',
  'ui3.docker.info.counts':
    'Containers: {running} running, {paused} paused, {stopped} stopped · images: {images}',
  'ui3.docker.info.storage': 'Storage: {driver}, {root}',
  'ui3.docker.noCompose': 'Docker Compose v2 is not installed',
  'ui3.docker.priv.label': 'Docker privilege mode',
  'ui3.docker.priv.none': 'no sudo',
  'ui3.docker.priv.sudo': 'sudo',
  'ui3.docker.priv.root': 'root',
  'ui3.docker.priv.noneHint':
    'Docker commands run as the session user through the daemon socket. Access to the Docker daemon is itself equivalent to root on this server: «no sudo» does not mean «no elevated privileges».',
  'ui3.docker.priv.sudoHint':
    'Docker commands run through sudo, that is as root. The sudo password, if needed, is kept in memory only until the session closes.',
  'ui3.docker.priv.rootHint':
    'The session is logged in as root: Docker commands run with full privileges on the server.',
  'ui3.docker.andMore': 'and {n} more',
  'ui3.docker.noMatch': 'Nothing found',
  'ui3.docker.detailsPanel': 'Details panel',
  'ui3.docker.details': 'Details',
  'ui3.docker.groupCompose': 'Group by Compose project',
  'ui3.docker.yes': 'yes',
  'ui3.docker.no': 'no',

  // ── containers ──
  'ui3.docker.c.filter': 'Name, image, status, port, project',
  'ui3.docker.c.group': 'Compose: {project}',
  'ui3.docker.c.command': 'Command',
  'ui3.docker.c.created': 'Created',
  'ui3.docker.c.imageId': 'Image ID',
  'ui3.docker.c.mounts': 'Mounts',
  'ui3.docker.c.liveStats': 'Live load (docker stats)',
  'ui3.docker.c.load': 'Load',
  'ui3.docker.c.pick': 'Select a container to see its details',
  'ui3.docker.c.many': '{n} containers selected',
  'ui3.docker.c.noStats.notRunning': 'the container is not running',
  'ui3.docker.c.noStats.off': 'load sampling is off',
  'ui3.docker.c.noStats.waiting': 'waiting for the first docker stats sample',
  'ui3.docker.c.note.stop':
    'Containers {names} get SIGTERM and stop; their services become unavailable.',
  'ui3.docker.c.note.restart':
    'Containers {names} are stopped and started again; services are unavailable meanwhile.',
  'ui3.docker.c.note.pause':
    'All processes in containers {names} are frozen until resumed; services stop answering.',
  'ui3.docker.c.note.kill':
    'Processes in containers {names} get SIGKILL with no clean shutdown — unsaved data is lost.',
  'ui3.docker.c.note.remove':
    'Containers {names} are removed with their file system and log — this cannot be undone. Named volumes stay.',
  'ui3.docker.c.note.removeForce': 'Running containers are force-stopped (SIGKILL) first.',
  'ui3.docker.c.note.removeVolumes':
    'Their anonymous volumes are removed too — the data in them cannot be recovered.',

  // ── images ──
  'ui3.docker.i.toolbar': 'Image actions',
  'ui3.docker.i.filter': 'Repository, tag, ID, container',
  'ui3.docker.i.id': 'Image ID',
  'ui3.docker.i.state': 'State',
  'ui3.docker.i.inUse': 'in use',
  'ui3.docker.i.dangling': 'untagged',
  'ui3.docker.i.untagged': 'No repository or tag',
  'ui3.docker.i.groupRepo': 'Group by repository',
  'ui3.docker.i.copyRef': 'Copy name:tag',
  'ui3.docker.i.unusedNote':
    'Images no container was created from ({n}). Unused is not unneeded: such an image may be needed for a rollback or the next start.',
  'ui3.docker.i.note.remove':
    'Tags {refs} are removed. Image layers go only when no other tag or container refers to them.',
  'ui3.docker.i.note.used':
    'Image {ref} is used by containers: {containers}. Docker refuses to remove it while they exist.',
  'ui3.docker.i.note.usedForce':
    'Image {ref} is used by containers: {containers}. With --force the tag goes and the containers are left with a nameless image — they cannot be re-created without pulling it again.',
  'ui3.docker.i.note.push':
    'Image {ref} is published to the registry and becomes available to everyone with access to that registry.',

  // ── volumes ──
  'ui3.docker.v.toolbar': 'Volume actions',
  'ui3.docker.v.filter': 'Name, container, project',
  'ui3.docker.v.copyName': 'Copy name',
  'ui3.docker.v.attached': 'attached',
  'ui3.docker.v.detached': 'not attached',
  'ui3.docker.v.detachedHint':
    'No container mounts this volume — that does not mean its data is not needed.',
  'ui3.docker.v.sizeUnknown': 'Size not computed: press «Compute sizes» (docker system df -v)',
  'ui3.docker.v.sizeUnknownShort': 'not computed',
  'ui3.docker.v.sizesNote':
    'Volume sizes are not computed by themselves: «Compute sizes» runs docker system df -v, which takes time on large volumes.',
  'ui3.docker.v.pick': 'Select a volume to see its details',
  'ui3.docker.v.many': '{n} volumes selected',
  'ui3.docker.v.kind': 'Kind',
  'ui3.docker.v.named': 'named',
  'ui3.docker.v.note.remove':
    'Volumes {names} are removed with all their data — this cannot be undone. Back them up if the data may be needed.',
  'ui3.docker.v.note.inUse':
    'Volume {name} is attached to containers: {containers}. Docker refuses to remove it while they exist.',

  // ── networks ──
  'ui3.docker.n.toolbar': 'Network actions',
  'ui3.docker.n.filter': 'Name, subnet, container, type',
  'ui3.docker.n.type': 'Type',
  'ui3.docker.n.kind.system': 'system',
  'ui3.docker.n.kind.compose': 'Compose',
  'ui3.docker.n.kind.user': 'user-defined',
  'ui3.docker.n.systemHint':
    "Docker's built-in network (bridge, host, none): it cannot be removed; containers cannot be attached to host and none by hand.",
  'ui3.docker.n.attached': 'Attached',
  'ui3.docker.n.running': 'running',
  'ui3.docker.n.runningOnly': 'Docker reports only the running containers of a network.',
  'ui3.docker.n.configured': 'Configured but stopped',
  'ui3.docker.n.pick': 'Select a network to see its details',
  'ui3.docker.n.many': '{n} networks selected',
  'ui3.docker.n.note.remove':
    'Networks {names} are removed; containers configured for them cannot start until the network is created again.',
  'ui3.docker.n.note.inUse':
    'Containers are attached to network {name}: {containers}. Docker refuses to remove it while they are.',
  'ui3.docker.n.note.compose':
    'Network {name} belongs to Compose project {project}: the next docker compose up creates it again.',
  'ui3.docker.n.note.connect':
    'Container {container} gets an address in network {network} and becomes reachable by its members.',
  'ui3.docker.n.note.disconnect':
    'Container {container} loses contact with the members of network {network}.',

  // ── Compose ──
  'ui3.docker.p.search': 'Find a project',
  'ui3.docker.p.running': '{running}/{total}',
  'ui3.docker.p.file': 'File',
  'ui3.docker.p.noDeps': 'The services do not depend on each other (no depends_on).',
  'ui3.docker.p.note.up':
    'Project {project}: missing containers are created, changed ones re-created; services are unavailable while that happens.',
  'ui3.docker.p.note.down':
    'The containers and networks of project {project} are stopped and removed.',
  'ui3.docker.p.note.downKeepsVolumes':
    'Volumes stay (down without -v), but data in the containers’ file systems is lost.',
  'ui3.docker.p.note.downVolumes':
    "The project's volumes are removed too — the data cannot be recovered.",
  'ui3.docker.p.note.restart':
    'Every service of project {project} is restarted; they are unavailable meanwhile.',
  'ui3.docker.p.note.stop':
    'Every service of project {project} is stopped; the containers stay and can be started again.',
  'ui3.docker.p.note.pull':
    'New versions of the images of project {project} are pulled; running containers do not change until the next up.',
  'ui3.docker.p.note.build':
    'The images of project {project} are rebuilt; running containers do not change until the next up.',

  // ── cleanup ──
  'ui3.docker.cl.safe': 'Low risk',
  'ui3.docker.cl.dangerous': 'Careful: removes data or what will have to be restored',
  'ui3.docker.cl.risk.low': 'low risk',
  'ui3.docker.cl.risk.medium': 'medium risk',
  'ui3.docker.cl.risk.high': 'high risk',
  'ui3.docker.cl.estimate': 'Frees ≈ {size} (Docker’s estimate)',
  'ui3.docker.cl.estimateNote':
    'Space estimates come from Docker (docker system df); the actual result may differ.',
  'ui3.docker.cl.reclaim.imagesTogether': 'Docker estimates only all unused images together',
  'ui3.docker.cl.reclaim.networks': 'networks take no disk space',
  'ui3.docker.cl.reclaim.volumes': 'estimate for all unattached volumes',
  'ui3.docker.cl.changed':
    '«{group}»: the list changed since the analysis. Nothing was removed — check the new list.',
  'ui3.docker.cl.note.items': '{n} objects will be removed ({names}).',
  'ui3.docker.cl.cond.dangling':
    'docker image prune: untagged images no container was created from.',
  'ui3.docker.cl.cond.cache': 'docker builder prune: unused build cache. Next builds take longer.',
  'ui3.docker.cl.cond.cacheAll':
    'docker builder prune --all: the whole build cache. Next builds start from scratch.',
  'ui3.docker.cl.cond.networks':
    'docker network prune: user-defined networks with no containers attached. System networks are left alone.',
  'ui3.docker.cl.cond.containers':
    'docker container prune: every stopped container with its file system and log. Named volumes stay.',
  'ui3.docker.cl.cond.images':
    'docker image prune --all: every image no container was created from, untagged ones included. They will have to be pulled again.',
  'ui3.docker.cl.cond.volumes':
    'docker volume prune: anonymous volumes no container is attached to.',
  'ui3.docker.cl.cond.volumesAll':
    'docker volume prune --all: every volume no container is attached to, named ones included.',
  'ui3.docker.cl.cond.volumesOld':
    'docker volume prune: on Docker {version} every unattached volume goes, named ones included.',
};
