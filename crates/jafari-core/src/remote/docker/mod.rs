//! Docker Manager (ТЗ §7): containers, images, volumes, networks, Compose
//! projects and cleanup, through the `docker` CLI on the server — no agent,
//! no Docker API port. Every command is a registry entry; every value from
//! the UI enters a script through [`Cmd::arg`]/[`Cmd::operand`] after a
//! check of its own; listings ask for JSON and are parsed in [`parse`].
//!
//! Docker often needs root (the login user not in the `docker` group):
//! every call takes the IPC sudo mode, used only when the user chose it.

pub mod parse;

use std::time::Duration;

use serde::Deserialize;
use ts_rs::TS;

use super::logs::TimeSpec;
use super::ops::now_ms;
use super::registry::{CommandDef, Danger};
use super::shell::{Cmd, Script, check_abs_path, check_name};
use super::sudo_choice::SudoChoice;
use super::{CommandOutput, RunOptions};
use crate::{Core, CoreError, CoreResult};
use parse::*;

// ---- registry -------------------------------------------------------------------

const MIN: Duration = Duration::from_secs(60);
const LONG: Duration = Duration::from_secs(600);
const MB: usize = 1024 * 1024;

pub static DOCKER_INFO: CommandDef = CommandDef::read("docker.info", "Docker: сведения о демоне")
    .with_timeout(Duration::from_secs(30))
    .with_limit(MB);
pub static DOCKER_CONTAINERS: CommandDef =
    CommandDef::read("docker.containers", "Docker: контейнеры")
        .with_timeout(MIN)
        .with_limit(16 * MB);
/// `docker stats --no-stream` samples for about two seconds.
pub static DOCKER_STATS: CommandDef =
    CommandDef::read("docker.stats", "Docker: нагрузка контейнеров")
        .with_timeout(Duration::from_secs(30))
        .with_limit(4 * MB)
        .polled();
pub static DOCKER_IMAGES: CommandDef = CommandDef::read("docker.images", "Docker: образы")
    .with_timeout(MIN)
    .with_limit(16 * MB);
pub static DOCKER_VOLUMES: CommandDef = CommandDef::read("docker.volumes", "Docker: тома")
    .with_timeout(MIN)
    .with_limit(8 * MB);
pub static DOCKER_NETWORKS: CommandDef = CommandDef::read("docker.networks", "Docker: сети")
    .with_timeout(MIN)
    .with_limit(8 * MB);
pub static DOCKER_DISK_USAGE: CommandDef =
    CommandDef::read("docker.disk_usage", "Docker: занятое место")
        .with_timeout(Duration::from_secs(180))
        .with_limit(8 * MB);
pub static DOCKER_INSPECT: CommandDef = CommandDef::read("docker.inspect", "Docker: inspect")
    .with_timeout(Duration::from_secs(30))
    .with_limit(8 * MB);
pub static DOCKER_ENV: CommandDef = CommandDef::read("docker.env", "Docker: переменные окружения")
    .with_timeout(Duration::from_secs(30))
    .with_limit(MB);
pub static DOCKER_FS_LIST: CommandDef =
    CommandDef::read("docker.fs_list", "Docker: файлы контейнера")
        .with_timeout(Duration::from_secs(30))
        .with_limit(8 * MB);
pub static DOCKER_FS_READ: CommandDef =
    CommandDef::read("docker.fs_read", "Docker: чтение файла контейнера")
        .with_timeout(Duration::from_secs(30))
        .with_limit(MB);
/// A volume's content: `ls` in a throwaway container that mounts the volume
/// read-only, without network, and never pulls (the helper image must be
/// there already — the same one the backup uses).
pub static DOCKER_VOLUME_LS: CommandDef =
    CommandDef::read("docker.volume_ls", "Docker: содержимое тома")
        .with_timeout(MIN)
        .with_limit(8 * MB);
pub static DOCKER_COMPOSE_PROJECTS: CommandDef =
    CommandDef::read("docker.compose_projects", "Compose: проекты")
        .with_timeout(Duration::from_secs(30))
        .with_limit(2 * MB);
pub static DOCKER_COMPOSE_SERVICES: CommandDef =
    CommandDef::read("docker.compose_services", "Compose: сервисы проекта")
        .with_timeout(Duration::from_secs(30))
        .with_limit(4 * MB);
pub static DOCKER_COMPOSE_CONFIG: CommandDef =
    CommandDef::read("docker.compose_config", "Compose: проверка конфигурации")
        .with_timeout(MIN)
        .with_limit(4 * MB);
pub static DOCKER_CLEANUP_PLAN: CommandDef =
    CommandDef::read("docker.cleanup_plan", "Docker: анализ очистки")
        .with_timeout(Duration::from_secs(180))
        .with_limit(16 * MB);
/// Streamed (Log Viewer): `timeout` bounds a read without follow.
pub static DOCKER_LOGS: CommandDef = CommandDef::read("docker.logs", "Docker: журнал контейнера")
    .with_timeout(Duration::from_secs(120));
pub static DOCKER_COMPOSE_LOGS: CommandDef =
    CommandDef::read("docker.compose_logs", "Compose: журнал сервисов")
        .with_timeout(Duration::from_secs(120));

const fn act(id: &'static str, label: &'static str, danger: Danger) -> CommandDef {
    CommandDef::action(id, label, danger)
        .with_timeout(Duration::from_secs(120))
        .with_limit(MB)
}

pub static DOCKER_START: CommandDef =
    act("docker.start", "Docker: запуск контейнеров", Danger::Safe);
pub static DOCKER_STOP: CommandDef = act(
    "docker.stop",
    "Docker: остановка контейнеров",
    Danger::Caution,
);
pub static DOCKER_RESTART: CommandDef = act(
    "docker.restart",
    "Docker: перезапуск контейнеров",
    Danger::Caution,
);
pub static DOCKER_PAUSE: CommandDef = act(
    "docker.pause",
    "Docker: приостановка контейнеров",
    Danger::Caution,
);
pub static DOCKER_UNPAUSE: CommandDef = act(
    "docker.unpause",
    "Docker: возобновление контейнеров",
    Danger::Safe,
);
pub static DOCKER_KILL: CommandDef = act(
    "docker.kill",
    "Docker: принудительная остановка",
    Danger::Caution,
);
pub static DOCKER_RM: CommandDef = act(
    "docker.rm",
    "Docker: удаление контейнеров",
    Danger::Destructive,
);
pub static DOCKER_IMAGE_PULL: CommandDef =
    act("docker.image_pull", "Docker: загрузка образа", Danger::Safe).with_timeout(LONG);
pub static DOCKER_IMAGE_PUSH: CommandDef = act(
    "docker.image_push",
    "Docker: публикация образа",
    Danger::Caution,
)
.with_timeout(LONG);
pub static DOCKER_IMAGE_TAG: CommandDef =
    act("docker.image_tag", "Docker: новый тег", Danger::Safe);
pub static DOCKER_IMAGE_RM: CommandDef = act(
    "docker.image_rm",
    "Docker: удаление образов",
    Danger::Destructive,
);
pub static DOCKER_VOLUME_CREATE: CommandDef = act(
    "docker.volume_create",
    "Docker: создание тома",
    Danger::Safe,
);
pub static DOCKER_VOLUME_RM: CommandDef = act(
    "docker.volume_rm",
    "Docker: удаление томов",
    Danger::Destructive,
);
pub static DOCKER_VOLUME_BACKUP: CommandDef = act(
    "docker.volume_backup",
    "Docker: резервная копия тома",
    Danger::Safe,
)
.with_timeout(LONG);
pub static DOCKER_NETWORK_CREATE: CommandDef = act(
    "docker.network_create",
    "Docker: создание сети",
    Danger::Safe,
);
pub static DOCKER_NETWORK_RM: CommandDef = act(
    "docker.network_rm",
    "Docker: удаление сетей",
    Danger::Destructive,
);
pub static DOCKER_NETWORK_CONNECT: CommandDef = act(
    "docker.network_connect",
    "Docker: подключение к сети",
    Danger::Caution,
);
pub static DOCKER_NETWORK_DISCONNECT: CommandDef = act(
    "docker.network_disconnect",
    "Docker: отключение от сети",
    Danger::Caution,
);
pub static DOCKER_COMPOSE_UP: CommandDef =
    act("docker.compose_up", "Compose: up", Danger::Caution).with_timeout(LONG);
pub static DOCKER_COMPOSE_DOWN: CommandDef =
    act("docker.compose_down", "Compose: down", Danger::Destructive).with_timeout(LONG);
pub static DOCKER_COMPOSE_RESTART: CommandDef = act(
    "docker.compose_restart",
    "Compose: перезапуск",
    Danger::Caution,
)
.with_timeout(LONG);
pub static DOCKER_COMPOSE_STOP: CommandDef =
    act("docker.compose_stop", "Compose: остановка", Danger::Caution).with_timeout(LONG);
pub static DOCKER_COMPOSE_START: CommandDef =
    act("docker.compose_start", "Compose: запуск", Danger::Safe).with_timeout(LONG);
pub static DOCKER_COMPOSE_PULL: CommandDef = act(
    "docker.compose_pull",
    "Compose: загрузка образов",
    Danger::Safe,
)
.with_timeout(LONG);
pub static DOCKER_COMPOSE_BUILD: CommandDef =
    act("docker.compose_build", "Compose: сборка", Danger::Safe).with_timeout(LONG);
pub static DOCKER_PRUNE_CONTAINERS: CommandDef = act(
    "docker.prune_containers",
    "Docker: удаление остановленных контейнеров",
    Danger::Destructive,
)
.with_timeout(LONG);
pub static DOCKER_PRUNE_IMAGES: CommandDef = act(
    "docker.prune_images",
    "Docker: удаление неиспользуемых образов",
    Danger::Destructive,
)
.with_timeout(LONG);
pub static DOCKER_PRUNE_BUILD_CACHE: CommandDef = act(
    "docker.prune_build_cache",
    "Docker: очистка кэша сборки",
    Danger::Destructive,
)
.with_timeout(LONG);
pub static DOCKER_PRUNE_NETWORKS: CommandDef = act(
    "docker.prune_networks",
    "Docker: удаление неиспользуемых сетей",
    Danger::Destructive,
)
.with_timeout(LONG);
pub static DOCKER_PRUNE_VOLUMES: CommandDef = act(
    "docker.prune_volumes",
    "Docker: удаление неиспользуемых томов",
    Danger::Destructive,
)
.with_timeout(LONG);

// ---- inputs -----------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum DockerObjectKind {
    Container,
    Image,
    Volume,
    Network,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export)]
pub enum DockerContainerAction {
    Start,
    Stop,
    Restart,
    Pause,
    Unpause,
    Kill,
    /// `force` stops a running one first; `volumes` drops its anonymous volumes.
    Remove {
        force: bool,
        volumes: bool,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export)]
pub enum DockerImageAction {
    Pull { reference: String },
    Push { reference: String },
    Tag { source: String, target: String },
    Remove { ids: Vec<String>, force: bool },
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export)]
pub enum DockerVolumeAction {
    Create {
        name: String,
        driver: Option<String>,
    },
    Remove {
        names: Vec<String>,
        force: bool,
    },
    /// A `.tar.gz` of the volume's content in `dir` on the server, written
    /// by a throwaway container of `image` (BusyBox by default).
    Backup {
        name: String,
        dir: String,
        image: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export)]
pub enum DockerNetworkAction {
    Create {
        name: String,
        driver: Option<String>,
        subnet: Option<String>,
        gateway: Option<String>,
        internal: bool,
    },
    Remove {
        names: Vec<String>,
    },
    Connect {
        network: String,
        container: String,
    },
    Disconnect {
        network: String,
        container: String,
        force: bool,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export)]
pub enum DockerComposeCommand {
    Up,
    /// `volumes` also deletes the project's named volumes (data loss).
    Down {
        volumes: bool,
    },
    Restart,
    Stop,
    Start,
    Pull,
    Build,
}

/// A Compose project as `docker compose ls` named it.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerComposeTarget {
    pub project: String,
    /// Its configuration files (absolute paths on the server).
    pub files: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, TS)]
#[serde(tag = "type", rename_all = "camelCase")]
#[ts(export)]
pub enum DockerPruneTarget {
    Containers,
    /// `all`: every image no container uses, not only untagged ones.
    Images {
        all: bool,
    },
    BuildCache {
        all: bool,
    },
    Networks,
    /// `all`: named volumes too (Docker ≥ 23 prunes only anonymous ones by default).
    Volumes {
        all: bool,
    },
}

// ---- checks -----------------------------------------------------------------------

/// At most this many objects in one action.
pub const MAX_BATCH: usize = 200;

/// An image reference: `registry:5000/org/name:tag@sha256:…` or an id.
pub fn check_ref(field: &str, value: &str) -> CoreResult<()> {
    let ok = !value.is_empty()
        && value.len() <= 512
        && !value.starts_with('-')
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/' | ':' | '@'));
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid(field, "not an image reference"))
    }
}

/// A subnet or address (`172.20.0.0/16`, `fd00::/64`).
fn check_cidr(field: &str, value: &str) -> CoreResult<()> {
    let ok = !value.is_empty()
        && value.len() <= 64
        && value
            .chars()
            .all(|c| c.is_ascii_hexdigit() || matches!(c, '.' | ':' | '/'));
    if ok {
        Ok(())
    } else {
        Err(CoreError::invalid(field, "not an address"))
    }
}

fn check_batch(field: &str, items: &[String]) -> CoreResult<()> {
    if items.is_empty() {
        return Err(CoreError::invalid(field, "nothing selected"));
    }
    if items.len() > MAX_BATCH {
        return Err(CoreError::invalid(field, "too many at once"));
    }
    Ok(())
}

fn docker() -> Cmd {
    Cmd::new("docker")
}

// ---- scripts (constant text) ---------------------------------------------------------

/// What `docker ps` does not print, one `|`-separated line per container
/// (see `parse::parse_inspected`).
pub const CONTAINER_INSPECT_FORMAT: &str = "{{.Id}}|{{.HostConfig.RestartPolicy.Name}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.State.StartedAt}}|{{.Image}}|{{range .Mounts}}{{if .Name}}{{.Name}},{{end}}{{end}}";

pub fn info_script() -> Script {
    Script::new()
        .raw("echo @info; docker info --format '{{json .}}' || exit;")
        .raw("echo @version; docker version --format '{{json .}}' 2>/dev/null;")
        .raw("echo @compose; docker compose version --short 2>&1 | head -n 1;")
        .raw("echo @end")
}

pub fn containers_script() -> Script {
    Script::new()
        .raw("echo @ps; docker ps -a --no-trunc --format '{{json .}}' || exit;")
        .raw("echo @inspect; ids=$(docker ps -aq --no-trunc 2>/dev/null); if [ -n \"$ids\" ]; then docker inspect --type container --format '")
        .raw(CONTAINER_INSPECT_FORMAT)
        .raw("' $ids 2>/dev/null; fi; echo @end")
}

pub fn stats_script() -> Script {
    Script::new().raw("docker stats --no-stream --no-trunc --format '{{json .}}'")
}

pub fn images_script() -> Script {
    Script::new()
        .raw("echo @images; docker image ls --no-trunc --format '{{json .}}' || exit;")
        .raw(
            "echo @used; ids=$(docker ps -aq --no-trunc 2>/dev/null); if [ -n \"$ids\" ]; then \
docker inspect --type container --format '{{.Image}}' $ids 2>/dev/null; fi; echo @end",
        )
}

pub fn volumes_script() -> Script {
    Script::new()
        .raw("echo @volumes; docker volume ls --format '{{json .}}' || exit;")
        .raw("echo @mounts; ids=$(docker ps -aq --no-trunc 2>/dev/null); if [ -n \"$ids\" ]; then \
docker inspect --type container --format '{{.Name}}|{{range .Mounts}}{{if .Name}}{{.Name}},{{end}}{{end}}' $ids 2>/dev/null; fi; echo @end")
}

pub fn networks_script() -> Script {
    Script::new().raw(
        "echo @networks; ids=$(docker network ls -q --no-trunc) || exit; if [ -n \"$ids\" ]; then \
docker network inspect --format '{{json .}}' $ids 2>/dev/null; fi; echo @end",
    )
}

pub fn disk_usage_script() -> Script {
    Script::new()
        .raw("echo @df; docker system df --format '{{json .}}' || exit;")
        .raw("echo @verbose; docker system df -v 2>/dev/null; echo @end")
}

pub fn cleanup_script() -> Script {
    Script::new()
        .raw("echo @df; docker system df --format '{{json .}}' || exit;")
        .raw("echo @stopped; docker ps -a --no-trunc --filter status=exited --filter status=created \
--filter status=dead --format '{{json .}}' 2>/dev/null;")
        .raw("echo @images; docker image ls --no-trunc --format '{{json .}}' 2>/dev/null;")
        .raw("echo @used; ids=$(docker ps -aq --no-trunc 2>/dev/null); if [ -n \"$ids\" ]; then \
docker inspect --type container --format '{{.Image}}' $ids 2>/dev/null; fi;")
        .raw("echo @nets; docker network ls --no-trunc --format '{{json .}}' 2>/dev/null;")
        .raw("echo @netused; if [ -n \"$ids\" ]; then docker inspect --type container --format \
'{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' $ids 2>/dev/null; fi;")
        .raw("echo @vols; docker volume ls --filter dangling=true --format '{{json .}}' 2>/dev/null; echo @end")
}

pub fn inspect_script(kind: DockerObjectKind, name: &str) -> CoreResult<Script> {
    match kind {
        DockerObjectKind::Image => check_ref("name", name)?,
        _ => check_name("name", name)?,
    }
    let t = match kind {
        DockerObjectKind::Container => "container",
        DockerObjectKind::Image => "image",
        DockerObjectKind::Volume => "volume",
        DockerObjectKind::Network => "network",
    };
    Ok(Script::new().cmd(
        docker()
            .flag("inspect")
            .flag("--type")
            .arg(t)?
            .operand(name)?,
    ))
}

pub fn env_script(container: &str) -> CoreResult<Script> {
    check_name("container", container)?;
    Ok(Script::new().cmd(
        docker()
            .flag("inspect")
            .flag("--type")
            .flag("container")
            .flag("--format")
            .flag("'{{json .Config.Env}}'")
            .operand(container)?,
    ))
}

/// A directory path with one trailing `/`, so `ls` lists a linked
/// directory's content rather than the link.
fn dir_path(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    format!("{trimmed}/")
}

pub fn fs_list_script(container: &str, path: &str) -> CoreResult<Script> {
    check_name("container", container)?;
    check_abs_path("path", path)?;
    Ok(Script::new().cmd(
        docker()
            .flag("exec")
            .operand(container)?
            .flag("ls")
            .flag("-lA")
            .operand(dir_path(path))?,
    ))
}

/// The helper image of [`volume_ls_script`] and the volume backup.
pub const HELPER_IMAGE: &str = "busybox:latest";

pub fn volume_ls_script(volume: &str, path: &str, image: Option<&str>) -> CoreResult<Script> {
    check_name("volume", volume)?;
    check_abs_path("path", path)?;
    let image = image.filter(|i| !i.is_empty()).unwrap_or(HELPER_IMAGE);
    check_ref("image", image)?;
    let inner = if path == "/" {
        "/v/".to_owned()
    } else {
        dir_path(&format!("/v{path}"))
    };
    Ok(Script::new().cmd(
        docker()
            .flag("run")
            .flag("--rm")
            .flag("--pull")
            .flag("never")
            .flag("--network")
            .flag("none")
            .flag("--entrypoint")
            .flag("ls")
            .flag("-v")
            .arg(format!("{volume}:/v:ro"))?
            .operand(image)?
            .flag("-lA")
            .operand(inner)?,
    ))
}

pub fn fs_read_script(container: &str, path: &str) -> CoreResult<Script> {
    check_name("container", container)?;
    check_abs_path("path", path)?;
    Ok(Script::new().cmd(
        docker()
            .flag("exec")
            .operand(container)?
            .flag("cat")
            .operand(path)?,
    ))
}

pub fn container_action_script(
    action: DockerContainerAction,
    ids: &[String],
) -> CoreResult<(&'static CommandDef, Script)> {
    check_batch("ids", ids)?;
    let (def, mut cmd) = match action {
        DockerContainerAction::Start => (&DOCKER_START, docker().flag("start")),
        DockerContainerAction::Stop => (&DOCKER_STOP, docker().flag("stop")),
        DockerContainerAction::Restart => (&DOCKER_RESTART, docker().flag("restart")),
        DockerContainerAction::Pause => (&DOCKER_PAUSE, docker().flag("pause")),
        DockerContainerAction::Unpause => (&DOCKER_UNPAUSE, docker().flag("unpause")),
        DockerContainerAction::Kill => (&DOCKER_KILL, docker().flag("kill")),
        DockerContainerAction::Remove { force, volumes } => {
            let mut c = docker().flag("rm");
            if force {
                c = c.flag("--force");
            }
            if volumes {
                c = c.flag("--volumes");
            }
            (&DOCKER_RM, c)
        }
    };
    for id in ids {
        check_name("ids", id)?;
        cmd = cmd.operand(id)?;
    }
    Ok((def, Script::new().cmd(cmd)))
}

pub fn image_action_script(
    action: &DockerImageAction,
) -> CoreResult<(&'static CommandDef, Script)> {
    Ok(match action {
        DockerImageAction::Pull { reference } => {
            check_ref("reference", reference)?;
            (
                &DOCKER_IMAGE_PULL,
                Script::new().cmd(docker().flag("pull").operand(reference)?),
            )
        }
        DockerImageAction::Push { reference } => {
            check_ref("reference", reference)?;
            (
                &DOCKER_IMAGE_PUSH,
                Script::new().cmd(docker().flag("push").operand(reference)?),
            )
        }
        DockerImageAction::Tag { source, target } => {
            check_ref("source", source)?;
            check_ref("target", target)?;
            (
                &DOCKER_IMAGE_TAG,
                Script::new().cmd(docker().flag("tag").operand(source)?.operand(target)?),
            )
        }
        DockerImageAction::Remove { ids, force } => {
            check_batch("ids", ids)?;
            let mut c = docker().flag("image").flag("rm");
            if *force {
                c = c.flag("--force");
            }
            for id in ids {
                check_ref("ids", id)?;
                c = c.operand(id)?;
            }
            (&DOCKER_IMAGE_RM, Script::new().cmd(c))
        }
    })
}

/// The backup directory without its trailing `/` (the root stays `/`).
fn backup_dir(dir: &str) -> &str {
    let d = dir.trim_end_matches('/');
    if d.is_empty() { "/" } else { d }
}

/// `<volume>-<unix seconds>.tar.gz`.
fn backup_name(volume: &str, at_ms: i64) -> String {
    format!("{volume}-{}.tar.gz", at_ms / 1000)
}

pub fn volume_action_script(
    action: &DockerVolumeAction,
    at_ms: i64,
) -> CoreResult<(&'static CommandDef, Script)> {
    Ok(match action {
        DockerVolumeAction::Create { name, driver } => {
            check_name("name", name)?;
            let mut c = docker().flag("volume").flag("create");
            if let Some(d) = driver.as_deref().filter(|d| !d.is_empty()) {
                check_name("driver", d)?;
                c = c.flag("--driver").arg(d)?;
            }
            (&DOCKER_VOLUME_CREATE, Script::new().cmd(c.operand(name)?))
        }
        DockerVolumeAction::Remove { names, force } => {
            check_batch("names", names)?;
            let mut c = docker().flag("volume").flag("rm");
            if *force {
                c = c.flag("--force");
            }
            for n in names {
                check_name("names", n)?;
                c = c.operand(n)?;
            }
            (&DOCKER_VOLUME_RM, Script::new().cmd(c))
        }
        DockerVolumeAction::Backup { name, dir, image } => {
            check_name("name", name)?;
            check_abs_path("dir", dir)?;
            if dir.contains(',') || dir.contains(':') {
                // `-v src:dst` would read them as separators.
                return Err(CoreError::invalid("dir", "must not contain ':' or ','"));
            }
            let image = image
                .as_deref()
                .filter(|i| !i.is_empty())
                .unwrap_or(HELPER_IMAGE);
            check_ref("image", image)?;
            let file = backup_name(name, at_ms);
            let c = docker()
                .flag("run")
                .flag("--rm")
                .flag("--network")
                .flag("none")
                .flag("-v")
                .arg(format!("{name}:/source:ro"))?
                .flag("-v")
                .arg(format!("{}:/backup", backup_dir(dir)))?
                .operand(image)?
                .flag("tar")
                .flag("czf")
                .arg(format!("/backup/{file}"))?
                .flag("-C")
                .flag("/source")
                .flag(".");
            (&DOCKER_VOLUME_BACKUP, Script::new().cmd(c))
        }
    })
}

pub fn network_action_script(
    action: &DockerNetworkAction,
) -> CoreResult<(&'static CommandDef, Script)> {
    Ok(match action {
        DockerNetworkAction::Create {
            name,
            driver,
            subnet,
            gateway,
            internal,
        } => {
            check_name("name", name)?;
            let mut c = docker().flag("network").flag("create");
            if let Some(d) = driver.as_deref().filter(|d| !d.is_empty()) {
                check_name("driver", d)?;
                c = c.flag("--driver").arg(d)?;
            }
            if let Some(s) = subnet.as_deref().filter(|s| !s.is_empty()) {
                check_cidr("subnet", s)?;
                c = c.flag("--subnet").arg(s)?;
            }
            if let Some(g) = gateway.as_deref().filter(|g| !g.is_empty()) {
                check_cidr("gateway", g)?;
                c = c.flag("--gateway").arg(g)?;
            }
            if *internal {
                c = c.flag("--internal");
            }
            (&DOCKER_NETWORK_CREATE, Script::new().cmd(c.operand(name)?))
        }
        DockerNetworkAction::Remove { names } => {
            check_batch("names", names)?;
            let mut c = docker().flag("network").flag("rm");
            for n in names {
                check_name("names", n)?;
                if matches!(n.as_str(), "bridge" | "host" | "none") {
                    return Err(CoreError::invalid("names", "Docker's own network"));
                }
                c = c.operand(n)?;
            }
            (&DOCKER_NETWORK_RM, Script::new().cmd(c))
        }
        DockerNetworkAction::Connect { network, container } => {
            check_name("network", network)?;
            check_name("container", container)?;
            (
                &DOCKER_NETWORK_CONNECT,
                Script::new().cmd(
                    docker()
                        .flag("network")
                        .flag("connect")
                        .operand(network)?
                        .operand(container)?,
                ),
            )
        }
        DockerNetworkAction::Disconnect {
            network,
            container,
            force,
        } => {
            check_name("network", network)?;
            check_name("container", container)?;
            let mut c = docker().flag("network").flag("disconnect");
            if *force {
                c = c.flag("--force");
            }
            (
                &DOCKER_NETWORK_DISCONNECT,
                Script::new().cmd(c.operand(network)?.operand(container)?),
            )
        }
    })
}

/// At most this many configuration files per project.
const MAX_COMPOSE_FILES: usize = 16;

/// `docker compose -p <project> [-f <file>…]`.
fn compose_base(target: &DockerComposeTarget, with_files: bool) -> CoreResult<Cmd> {
    check_name("project", &target.project)?;
    let mut c = docker()
        .flag("compose")
        .flag("--project-name")
        .arg(&target.project)?;
    if with_files {
        if target.files.is_empty() {
            return Err(CoreError::invalid(
                "files",
                "the project's configuration files are not known",
            ));
        }
        if target.files.len() > MAX_COMPOSE_FILES {
            return Err(CoreError::invalid("files", "too many files"));
        }
        for f in &target.files {
            check_abs_path("files", f)?;
            c = c.flag("--file").arg(f)?;
        }
    }
    Ok(c)
}

pub fn compose_services_script(project: &str) -> CoreResult<Script> {
    let target = DockerComposeTarget {
        project: project.to_owned(),
        files: vec![],
    };
    Ok(Script::new().cmd(
        compose_base(&target, false)?
            .flag("ps")
            .flag("-a")
            .flag("--format")
            .flag("json"),
    ))
}

pub fn compose_config_script(target: &DockerComposeTarget) -> CoreResult<Script> {
    let base = compose_base(target, true)?;
    Ok(Script::new()
        .raw("echo @yaml;")
        .cmd(base.clone().flag("config"))
        .raw("; echo \"@rc $?\"; echo @json;")
        .cmd(base.flag("config").flag("--format").flag("json"))
        .raw("2>/dev/null; echo @end"))
}

pub fn compose_action_script(
    target: &DockerComposeTarget,
    command: DockerComposeCommand,
) -> CoreResult<(&'static CommandDef, Script)> {
    // `down` finds the project by its labels: it works even when the files
    // are gone. Everything else reads the files.
    let with_files = !matches!(command, DockerComposeCommand::Down { .. });
    let base = compose_base(target, with_files)?;
    let (def, cmd) = match command {
        DockerComposeCommand::Up => (&DOCKER_COMPOSE_UP, base.flag("up").flag("--detach")),
        DockerComposeCommand::Down { volumes } => {
            let c = base.flag("down");
            (
                &DOCKER_COMPOSE_DOWN,
                if volumes { c.flag("--volumes") } else { c },
            )
        }
        DockerComposeCommand::Restart => (&DOCKER_COMPOSE_RESTART, base.flag("restart")),
        DockerComposeCommand::Stop => (&DOCKER_COMPOSE_STOP, base.flag("stop")),
        DockerComposeCommand::Start => (&DOCKER_COMPOSE_START, base.flag("start")),
        DockerComposeCommand::Pull => (&DOCKER_COMPOSE_PULL, base.flag("pull")),
        DockerComposeCommand::Build => (&DOCKER_COMPOSE_BUILD, base.flag("build")),
    };
    // Progress bars and colours are for terminals.
    Ok((
        def,
        Script::new()
            .raw("COMPOSE_ANSI=never; export COMPOSE_ANSI;")
            .cmd(cmd),
    ))
}

pub fn prune_script(target: DockerPruneTarget) -> (&'static CommandDef, Script) {
    let (def, text) = match target {
        DockerPruneTarget::Containers => {
            (&DOCKER_PRUNE_CONTAINERS, "docker container prune --force")
        }
        DockerPruneTarget::Images { all: false } => {
            (&DOCKER_PRUNE_IMAGES, "docker image prune --force")
        }
        DockerPruneTarget::Images { all: true } => {
            (&DOCKER_PRUNE_IMAGES, "docker image prune --force --all")
        }
        DockerPruneTarget::BuildCache { all: false } => {
            (&DOCKER_PRUNE_BUILD_CACHE, "docker builder prune --force")
        }
        DockerPruneTarget::BuildCache { all: true } => (
            &DOCKER_PRUNE_BUILD_CACHE,
            "docker builder prune --force --all",
        ),
        DockerPruneTarget::Networks => (&DOCKER_PRUNE_NETWORKS, "docker network prune --force"),
        DockerPruneTarget::Volumes { all: false } => {
            (&DOCKER_PRUNE_VOLUMES, "docker volume prune --force")
        }
        DockerPruneTarget::Volumes { all: true } => {
            (&DOCKER_PRUNE_VOLUMES, "docker volume prune --force --all")
        }
    };
    (def, Script::new().raw(text))
}

/// `docker logs` for the Log Viewer: history, then (with `follow`) what comes.
pub fn container_logs_script(
    id: &str,
    tail: &str,
    follow: bool,
    since: Option<&TimeSpec>,
    until: Option<&TimeSpec>,
) -> CoreResult<Script> {
    check_name("container", id)?;
    let mut c = Cmd::new("exec")
        .flag("docker")
        .flag("logs")
        .flag("--timestamps")
        .flag("--tail")
        .arg(tail)?;
    if follow {
        c = c.flag("--follow");
    }
    if let Some(s) = since {
        c = c.flag("--since").arg(s.docker())?;
    }
    if let Some(u) = until {
        c = c.flag("--until").arg(u.docker())?;
    }
    Ok(Script::new().cmd(c.operand(id)?))
}

/// `docker compose logs` of every service of a project, interleaved.
pub fn compose_logs_script(
    project: &str,
    tail: &str,
    follow: bool,
    since: Option<&TimeSpec>,
    until: Option<&TimeSpec>,
) -> CoreResult<Script> {
    check_name("project", project)?;
    let mut c = Cmd::new("exec")
        .flag("docker")
        .flag("compose")
        .flag("--project-name")
        .arg(project)?
        .flag("logs")
        .flag("--timestamps")
        .flag("--no-color")
        .flag("--tail")
        .arg(tail)?;
    if follow {
        c = c.flag("--follow");
    }
    if let Some(s) = since {
        c = c.flag("--since").arg(s.docker())?;
    }
    if let Some(u) = until {
        c = c.flag("--until").arg(u.docker())?;
    }
    Ok(Script::new().cmd(c))
}

/// What a container terminal runs: bash when the image has it, else sh.
const SHELL_PICK: &str = "if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi";

/// The line typed into the tab's own shell for «Открыть терминал»: an
/// interactive `docker exec` (its sudo, if any, asks in the terminal).
pub fn terminal_line(container: &str, sudo: bool) -> CoreResult<String> {
    check_name("container", container)?;
    let c = docker()
        .flag("exec")
        .flag("-it")
        .flag("--env")
        .flag("TERM=xterm-256color")
        .operand(container)?
        .flag("sh")
        .flag("-c")
        .arg(SHELL_PICK)?;
    let line = c.line();
    Ok(if sudo { format!("sudo {line}") } else { line })
}

// ---- results ----------------------------------------------------------------------------

/// A failed read becomes an error naming the cause.
fn checked(out: CommandOutput) -> CoreResult<CommandOutput> {
    if out.success() {
        return Ok(out);
    }
    Err(failure(&out.stderr, out.exit_code))
}

/// Names a Docker failure from its stderr.
pub fn failure(stderr: &str, exit_code: Option<u32>) -> CoreError {
    let lower = stderr.to_ascii_lowercase();
    let last = stderr
        .lines()
        .rev()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .chars()
        .take(500)
        .collect::<String>();
    let message = if last.is_empty() {
        format!("docker exited with code {}", exit_code.unwrap_or_default())
    } else {
        last
    };
    let code = if lower.contains("docker.sock") && lower.contains("permission denied") {
        "docker.permission_denied"
    } else if lower.contains("cannot connect to the docker daemon") {
        "docker.daemon_down"
    } else if lower.contains("docker: not found") || lower.contains("docker: command not found") {
        "docker.missing"
    } else if lower.contains("'compose' is not a docker command")
        || lower.contains("unknown command: docker compose")
    {
        "docker.compose_missing"
    } else if lower.contains("is not running") {
        "docker.not_running"
    } else if lower.contains("no such") || lower.contains("not found") {
        "docker.not_found"
    } else if lower.contains("permission denied") {
        "remote.permission_denied"
    } else {
        "docker.failed"
    };
    CoreError::domain(code, message)
}

fn action_result(out: CommandOutput) -> DockerActionResult {
    let mut output = super::logs::strip_ansi_block(&out.stdout);
    let err = super::logs::strip_ansi_block(&out.stderr);
    if !err.is_empty() {
        if !output.is_empty() && !output.ends_with('\n') {
            output.push('\n');
        }
        output.push_str(&err);
    }
    DockerActionResult {
        ok: out.success(),
        exit_code: out.exit_code,
        output,
        truncated: out.truncated,
    }
}

fn opts(sudo: Option<SudoChoice>, confirmed: bool) -> RunOptions {
    RunOptions {
        sudo: sudo.unwrap_or_default().into_sudo(),
        confirmed,
        ..RunOptions::default()
    }
}

// ── st3a: Docker Manager — Core API ──
impl Core {
    async fn docker_read(
        &self,
        session_id: &str,
        def: &'static CommandDef,
        script: Script,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<CommandOutput> {
        let out = self
            .remote()
            .run(self.sessions(), session_id, def, script, opts(sudo, false))
            .await?;
        checked(out)
    }

    async fn docker_act(
        &self,
        session_id: &str,
        def: &'static CommandDef,
        script: Script,
        sudo: Option<SudoChoice>,
        confirmed: bool,
    ) -> CoreResult<DockerActionResult> {
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                def,
                script,
                opts(sudo, confirmed),
            )
            .await?;
        Ok(action_result(out))
    }

    pub async fn docker_info(
        &self,
        session_id: &str,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<DockerInfo> {
        let out = self
            .docker_read(session_id, &DOCKER_INFO, info_script(), sudo)
            .await?;
        Ok(parse_info(&out.stdout))
    }

    pub async fn docker_containers(
        &self,
        session_id: &str,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<Vec<DockerContainer>> {
        let out = self
            .docker_read(session_id, &DOCKER_CONTAINERS, containers_script(), sudo)
            .await?;
        Ok(parse_containers(&out.stdout))
    }

    pub async fn docker_stats(
        &self,
        session_id: &str,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<Vec<DockerStats>> {
        let out = self
            .docker_read(session_id, &DOCKER_STATS, stats_script(), sudo)
            .await?;
        Ok(parse_stats(&out.stdout))
    }

    pub async fn docker_images(
        &self,
        session_id: &str,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<Vec<DockerImage>> {
        let out = self
            .docker_read(session_id, &DOCKER_IMAGES, images_script(), sudo)
            .await?;
        Ok(parse_images(&out.stdout))
    }

    pub async fn docker_volumes(
        &self,
        session_id: &str,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<Vec<DockerVolume>> {
        let out = self
            .docker_read(session_id, &DOCKER_VOLUMES, volumes_script(), sudo)
            .await?;
        Ok(parse_volumes(&out.stdout))
    }

    pub async fn docker_networks(
        &self,
        session_id: &str,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<Vec<DockerNetwork>> {
        let out = self
            .docker_read(session_id, &DOCKER_NETWORKS, networks_script(), sudo)
            .await?;
        Ok(parse_networks(&out.stdout))
    }

    pub async fn docker_disk_usage(
        &self,
        session_id: &str,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<DockerDiskUsage> {
        let out = self
            .docker_read(session_id, &DOCKER_DISK_USAGE, disk_usage_script(), sudo)
            .await?;
        Ok(parse_disk_usage(&out.stdout))
    }

    /// `docker inspect`, pretty, secrets in the environment masked.
    pub async fn docker_inspect(
        &self,
        session_id: &str,
        kind: DockerObjectKind,
        name: &str,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<String> {
        let out = self
            .docker_read(
                session_id,
                &DOCKER_INSPECT,
                inspect_script(kind, name)?,
                sudo,
            )
            .await?;
        Ok(masked_inspect(&out.stdout))
    }

    pub async fn docker_container_env(
        &self,
        session_id: &str,
        container: &str,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<Vec<DockerEnvVar>> {
        let out = self
            .docker_read(session_id, &DOCKER_ENV, env_script(container)?, sudo)
            .await?;
        Ok(parse_env(&out.stdout))
    }

    /// A directory inside a running container.
    pub async fn docker_container_ls(
        &self,
        session_id: &str,
        container: &str,
        path: &str,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<Vec<DockerFsEntry>> {
        let out = self
            .docker_read(
                session_id,
                &DOCKER_FS_LIST,
                fs_list_script(container, path)?,
                sudo,
            )
            .await?;
        Ok(parse_ls(&out.stdout))
    }

    /// A file inside a running container, at most 1 MiB of it.
    /// A directory of a volume (seen read-only from a throwaway container).
    pub async fn docker_volume_ls(
        &self,
        session_id: &str,
        volume: &str,
        path: &str,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<Vec<DockerFsEntry>> {
        let out = self
            .docker_read(
                session_id,
                &DOCKER_VOLUME_LS,
                volume_ls_script(volume, path, None)?,
                sudo,
            )
            .await?;
        Ok(parse_ls(&out.stdout))
    }

    pub async fn docker_container_cat(
        &self,
        session_id: &str,
        container: &str,
        path: &str,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<DockerFileText> {
        let out = self
            .docker_read(
                session_id,
                &DOCKER_FS_READ,
                fs_read_script(container, path)?,
                sudo,
            )
            .await?;
        let binary = out.stdout.contains('\0');
        Ok(DockerFileText {
            text: if binary { String::new() } else { out.stdout },
            truncated: out.truncated,
            binary,
        })
    }

    pub async fn docker_container_action(
        &self,
        session_id: &str,
        action: DockerContainerAction,
        ids: &[String],
        sudo: Option<SudoChoice>,
        confirmed: bool,
    ) -> CoreResult<DockerActionResult> {
        let (def, script) = container_action_script(action, ids)?;
        self.docker_act(session_id, def, script, sudo, confirmed)
            .await
    }

    pub async fn docker_image_action(
        &self,
        session_id: &str,
        action: &DockerImageAction,
        sudo: Option<SudoChoice>,
        confirmed: bool,
    ) -> CoreResult<DockerActionResult> {
        let (def, script) = image_action_script(action)?;
        self.docker_act(session_id, def, script, sudo, confirmed)
            .await
    }

    pub async fn docker_volume_action(
        &self,
        session_id: &str,
        action: &DockerVolumeAction,
        sudo: Option<SudoChoice>,
        confirmed: bool,
    ) -> CoreResult<DockerActionResult> {
        let (def, script) = volume_action_script(action, now_ms())?;
        self.docker_act(session_id, def, script, sudo, confirmed)
            .await
    }

    pub async fn docker_network_action(
        &self,
        session_id: &str,
        action: &DockerNetworkAction,
        sudo: Option<SudoChoice>,
        confirmed: bool,
    ) -> CoreResult<DockerActionResult> {
        let (def, script) = network_action_script(action)?;
        self.docker_act(session_id, def, script, sudo, confirmed)
            .await
    }

    pub async fn docker_compose_projects(
        &self,
        session_id: &str,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<Vec<DockerComposeProject>> {
        let out = self
            .docker_read(
                session_id,
                &DOCKER_COMPOSE_PROJECTS,
                Script::new().raw("docker compose ls -a --format json"),
                sudo,
            )
            .await?;
        Ok(parse_compose_projects(&out.stdout))
    }

    pub async fn docker_compose_services(
        &self,
        session_id: &str,
        project: &str,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<Vec<DockerComposeService>> {
        let out = self
            .docker_read(
                session_id,
                &DOCKER_COMPOSE_SERVICES,
                compose_services_script(project)?,
                sudo,
            )
            .await?;
        Ok(parse_compose_services(&out.stdout))
    }

    /// Validates the project's files (`docker compose config`); an invalid
    /// file is a result, not an error.
    pub async fn docker_compose_config(
        &self,
        session_id: &str,
        target: &DockerComposeTarget,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<DockerComposeConfig> {
        let out = self
            .remote()
            .run(
                self.sessions(),
                session_id,
                &DOCKER_COMPOSE_CONFIG,
                compose_config_script(target)?,
                opts(sudo, false),
            )
            .await?;
        if !out.stdout.contains("@yaml") {
            return Err(failure(&out.stderr, out.exit_code));
        }
        Ok(parse_compose_config(&out.stdout, &out.stderr))
    }

    pub async fn docker_compose_action(
        &self,
        session_id: &str,
        target: &DockerComposeTarget,
        command: DockerComposeCommand,
        sudo: Option<SudoChoice>,
        confirmed: bool,
    ) -> CoreResult<DockerActionResult> {
        let (def, script) = compose_action_script(target, command)?;
        self.docker_act(session_id, def, script, sudo, confirmed)
            .await
    }

    pub async fn docker_cleanup_plan(
        &self,
        session_id: &str,
        sudo: Option<SudoChoice>,
    ) -> CoreResult<DockerCleanupPlan> {
        let out = self
            .docker_read(session_id, &DOCKER_CLEANUP_PLAN, cleanup_script(), sudo)
            .await?;
        Ok(parse_cleanup(&out.stdout))
    }

    pub async fn docker_prune(
        &self,
        session_id: &str,
        target: DockerPruneTarget,
        sudo: Option<SudoChoice>,
        confirmed: bool,
    ) -> CoreResult<DockerActionResult> {
        let (def, script) = prune_script(target);
        self.docker_act(session_id, def, script, sudo, confirmed)
            .await
    }

    /// Types an interactive `docker exec` into the tab's shell (it must be
    /// at a prompt): the container's terminal stays in the user's own
    /// terminal, with its history and scrollback.
    pub async fn docker_open_terminal(
        &self,
        session_id: &str,
        container: &str,
        sudo: bool,
    ) -> CoreResult<()> {
        let mut line = terminal_line(container, sudo)?;
        // Make sure it is an SSH session of this app (not a local shell).
        self.remote().target(self.sessions(), session_id).await?;
        line.push('\r');
        self.sessions().write(session_id, line.into_bytes()).await
    }
}
// ── end st3a ──

#[cfg(test)]
mod tests {
    use super::*;
    use crate::remote::registry::CommandKind;
    use crate::remote::shell::{SudoWrap, quote};

    fn sh_word(v: &str) -> String {
        quote(v).unwrap()
    }

    fn body((_, s): (&'static CommandDef, Script)) -> String {
        s.body()
    }

    #[test]
    fn listings_are_constant_and_read_only() {
        for s in [
            info_script(),
            containers_script(),
            stats_script(),
            images_script(),
            volumes_script(),
            networks_script(),
            disk_usage_script(),
            cleanup_script(),
        ] {
            let b = s.body();
            for bad in [" rm ", "prune", "kill", " stop", "sudo", " >", "tee "] {
                assert!(!b.contains(bad), "{bad} in {b}");
            }
            assert!(s.command_line(SudoWrap::None).is_ok());
        }
        assert!(
            containers_script()
                .body()
                .contains(CONTAINER_INSPECT_FORMAT)
        );
    }

    #[test]
    fn container_actions_quote_and_check_ids() {
        let ids = vec!["web".to_owned(), "3f2a9c1d".to_owned()];
        assert_eq!(
            body(container_action_script(DockerContainerAction::Restart, &ids).unwrap()),
            "docker restart web 3f2a9c1d"
        );
        let (def, s) = container_action_script(
            DockerContainerAction::Remove {
                force: true,
                volumes: true,
            },
            &ids,
        )
        .unwrap();
        assert_eq!(def.id, "docker.rm");
        assert_eq!(def.danger, Danger::Destructive);
        assert_eq!(s.body(), "docker rm --force --volumes web 3f2a9c1d");
        for bad in ["-f", "a;reboot", "$(id)", "a b", ""] {
            assert!(
                container_action_script(DockerContainerAction::Stop, &[bad.to_owned()]).is_err(),
                "{bad}"
            );
        }
        assert!(container_action_script(DockerContainerAction::Stop, &[]).is_err());
        let many: Vec<String> = (0..=MAX_BATCH).map(|i| format!("c{i}")).collect();
        assert!(container_action_script(DockerContainerAction::Stop, &many).is_err());
    }

    #[test]
    fn image_references_are_checked() {
        for good in [
            "nginx",
            "nginx:1.27",
            "registry.local:5000/team/web:prod",
            "ghcr.io/org/app@sha256:0123abcd",
            "sha256:9f8e",
        ] {
            assert!(check_ref("r", good).is_ok(), "{good}");
        }
        for bad in ["-x", "a b", "a;b", "$(id)", "", "a\nb"] {
            assert!(check_ref("r", bad).is_err(), "{bad}");
        }
        assert_eq!(
            body(
                image_action_script(&DockerImageAction::Tag {
                    source: "web:dev".into(),
                    target: "registry.local:5000/web:prod".into()
                })
                .unwrap()
            ),
            "docker tag web:dev registry.local:5000/web:prod"
        );
        assert_eq!(
            body(
                image_action_script(&DockerImageAction::Remove {
                    ids: vec!["sha256:9f8e".into()],
                    force: false
                })
                .unwrap()
            ),
            "docker image rm sha256:9f8e"
        );
    }

    #[test]
    fn volume_backup_runs_tar_in_a_throwaway_container() {
        let (def, s) = volume_action_script(
            &DockerVolumeAction::Backup {
                name: "shop_db".into(),
                dir: "/srv/backups/".into(),
                image: None,
            },
            1_796_637_600_000,
        )
        .unwrap();
        assert_eq!(def.id, "docker.volume_backup");
        assert_eq!(
            s.body(),
            "docker run --rm --network none -v shop_db:/source:ro -v /srv/backups:/backup \
busybox:latest tar czf /backup/shop_db-1796637600.tar.gz -C /source ."
        );
        assert!(
            volume_action_script(
                &DockerVolumeAction::Backup {
                    name: "v".into(),
                    dir: "/a:/etc".into(),
                    image: None
                },
                0
            )
            .is_err()
        );
        assert!(
            volume_action_script(
                &DockerVolumeAction::Backup {
                    name: "v".into(),
                    dir: "relative".into(),
                    image: None
                },
                0
            )
            .is_err()
        );
    }

    #[test]
    fn networks_are_created_with_checked_options() {
        assert_eq!(
            body(
                network_action_script(&DockerNetworkAction::Create {
                    name: "backend".into(),
                    driver: Some("bridge".into()),
                    subnet: Some("172.30.0.0/16".into()),
                    gateway: Some("172.30.0.1".into()),
                    internal: true
                })
                .unwrap()
            ),
            "docker network create --driver bridge --subnet 172.30.0.0/16 --gateway 172.30.0.1 --internal backend"
        );
        assert!(
            network_action_script(&DockerNetworkAction::Create {
                name: "x".into(),
                driver: None,
                subnet: Some("1.2.3.0/24; reboot".into()),
                gateway: None,
                internal: false
            })
            .is_err()
        );
        assert!(
            network_action_script(&DockerNetworkAction::Remove {
                names: vec!["bridge".into()]
            })
            .is_err(),
            "Docker's own networks stay"
        );
    }

    #[test]
    fn compose_commands_use_project_and_files() {
        let t = DockerComposeTarget {
            project: "shop".into(),
            files: vec!["/srv/my shop/compose.yml".into()],
        };
        let (def, s) = compose_action_script(&t, DockerComposeCommand::Up).unwrap();
        assert_eq!(def.id, "docker.compose_up");
        assert_eq!(
            s.body(),
            "COMPOSE_ANSI=never; export COMPOSE_ANSI; docker compose --project-name shop \
--file '/srv/my shop/compose.yml' up --detach"
        );
        let (def, s) =
            compose_action_script(&t, DockerComposeCommand::Down { volumes: true }).unwrap();
        assert_eq!(def.danger, Danger::Destructive);
        assert!(
            s.body()
                .ends_with("docker compose --project-name shop down --volumes")
        );
        let no_files = DockerComposeTarget {
            project: "shop".into(),
            files: vec![],
        };
        assert!(compose_action_script(&no_files, DockerComposeCommand::Up).is_err());
        assert!(
            compose_action_script(&no_files, DockerComposeCommand::Down { volumes: false }).is_ok()
        );
        let bad = DockerComposeTarget {
            project: "shop".into(),
            files: vec!["compose.yml".into()],
        };
        assert!(compose_config_script(&bad).is_err());
        let cfg = compose_config_script(&t).unwrap().body();
        assert!(cfg.contains("config ; echo \"@rc $?\""));
        assert!(cfg.contains("config --format json 2>/dev/null"));
    }

    #[test]
    fn prune_targets_map_to_their_commands() {
        assert_eq!(
            prune_script(DockerPruneTarget::Images { all: true })
                .1
                .body(),
            "docker image prune --force --all"
        );
        assert_eq!(
            prune_script(DockerPruneTarget::Volumes { all: false })
                .1
                .body(),
            "docker volume prune --force"
        );
        for t in [
            DockerPruneTarget::Containers,
            DockerPruneTarget::Images { all: false },
            DockerPruneTarget::BuildCache { all: true },
            DockerPruneTarget::Networks,
            DockerPruneTarget::Volumes { all: true },
        ] {
            assert_eq!(prune_script(t).0.danger, Danger::Destructive);
        }
    }

    #[test]
    fn container_files_and_logs() {
        assert_eq!(
            fs_list_script("web", "/etc/nginx").unwrap().body(),
            "docker exec web ls -lA /etc/nginx/"
        );
        assert_eq!(
            fs_list_script("web", "/").unwrap().body(),
            "docker exec web ls -lA /"
        );
        assert_eq!(
            fs_read_script("web", "/etc/my conf").unwrap().body(),
            format!("docker exec web cat {}", sh_word("/etc/my conf"))
        );
        assert!(fs_list_script("web", "etc").is_err());
        assert_eq!(
            container_logs_script(
                "web",
                "500",
                true,
                Some(&TimeSpec::Ago { minutes: 30 }),
                None
            )
            .unwrap()
            .body(),
            "exec docker logs --timestamps --tail 500 --follow --since 30m web"
        );
        assert_eq!(
            compose_logs_script("shop", "100", false, None, None)
                .unwrap()
                .body(),
            "exec docker compose --project-name shop logs --timestamps --no-color --tail 100"
        );
    }

    #[test]
    fn volume_content_is_listed_read_only_without_pulling() {
        assert_eq!(
            volume_ls_script("pgdata", "/", None).unwrap().body(),
            "docker run --rm --pull never --network none --entrypoint ls -v pgdata:/v:ro \
busybox:latest -lA /v/"
        );
        assert_eq!(
            volume_ls_script("pgdata", "/base/my dir", Some("alpine:3.20"))
                .unwrap()
                .body(),
            format!(
                "docker run --rm --pull never --network none --entrypoint ls -v pgdata:/v:ro \
alpine:3.20 -lA {}",
                sh_word("/v/base/my dir/")
            )
        );
        assert!(volume_ls_script("pg;rm", "/", None).is_err());
        assert!(volume_ls_script("pgdata", "base", None).is_err());
        assert_eq!(DOCKER_VOLUME_LS.kind, CommandKind::Read);
    }

    #[test]
    fn terminal_line_is_quoted() {
        assert_eq!(
            terminal_line("web", false).unwrap(),
            "docker exec -it --env TERM=xterm-256color web sh -c \
'if command -v bash >/dev/null 2>&1; then exec bash; else exec sh; fi'"
        );
        assert!(
            terminal_line("web", true)
                .unwrap()
                .starts_with("sudo docker exec")
        );
        assert!(terminal_line("a;b", false).is_err());
    }

    #[test]
    fn failures_are_named() {
        let c = |s: &str| failure(s, Some(1)).code();
        assert_eq!(
            c(
                "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: Get \"http://%2Fvar%2Frun%2Fdocker.sock/v1.47/containers/json\": dial unix /var/run/docker.sock: connect: permission denied"
            ),
            "docker.permission_denied"
        );
        assert_eq!(
            c(
                "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"
            ),
            "docker.daemon_down"
        );
        assert_eq!(c("Error: No such container: web"), "docker.not_found");
        assert_eq!(
            c("Error response from daemon: container 3f2a is not running"),
            "docker.not_running"
        );
        assert_eq!(
            c("docker: 'compose' is not a docker command.\nSee 'docker --help'"),
            "docker.compose_missing"
        );
        assert_eq!(c("sh: docker: not found"), "docker.missing");
        assert_eq!(c("something odd"), "docker.failed");
        assert!(failure("", Some(3)).to_string().contains("code 3"));
    }

    #[test]
    fn danger_levels_are_honest() {
        for d in [
            &DOCKER_RM,
            &DOCKER_IMAGE_RM,
            &DOCKER_VOLUME_RM,
            &DOCKER_NETWORK_RM,
            &DOCKER_COMPOSE_DOWN,
        ] {
            assert_eq!(d.danger, Danger::Destructive, "{}", d.id);
        }
        for d in [
            &DOCKER_STOP,
            &DOCKER_RESTART,
            &DOCKER_KILL,
            &DOCKER_PAUSE,
            &DOCKER_IMAGE_PUSH,
        ] {
            assert_eq!(d.danger, Danger::Caution, "{}", d.id);
        }
    }

    #[test]
    fn action_output_has_no_colours() {
        let r = action_result(CommandOutput {
            stdout: "\x1b[32mPulled\x1b[0m\n".into(),
            stderr: "warn".into(),
            exit_code: Some(0),
            truncated: false,
            duration_ms: 1,
        });
        assert!(r.ok);
        assert_eq!(r.output, "Pulled\nwarn");
    }
}
