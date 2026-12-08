//! What the Docker Manager shows, and how the `docker` CLI's output becomes
//! it. Listings ask for `--format '{{json .}}'` (one object per line) where
//! the CLI has it; fields differ between versions (booleans as `true` or
//! `"true"`, numbers as strings), so parsing is lenient: a line that is not
//! a JSON object (a warning) is skipped, a missing field is empty.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::Serialize;
use serde_json::{Map, Value};
use ts_rs::TS;

use crate::remote::logs::parse_rfc3339;

// ---- DTOs ---------------------------------------------------------------------

/// The daemon and its tools (`docker info`, `docker compose version`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerInfo {
    pub server_version: String,
    pub client_version: String,
    /// `docker compose` (the v2 plugin), when installed.
    pub compose_version: Option<String>,
    pub os: String,
    pub kernel: String,
    pub arch: String,
    pub cpus: Option<u32>,
    #[ts(type = "number | null")]
    pub mem_total: Option<u64>,
    pub storage_driver: String,
    pub root_dir: String,
    pub containers: u32,
    pub running: u32,
    pub paused: u32,
    pub stopped: u32,
    pub images: u32,
    /// The daemon's own warnings (no swap limit support …).
    pub warnings: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerContainer {
    /// Full id.
    pub id: String,
    pub name: String,
    pub image: String,
    /// The image's id (`sha256:…`), from inspect.
    pub image_id: String,
    pub command: String,
    pub created_at: String,
    /// `running`, `exited`, `paused`, `restarting`, `created`, `dead`, `removing`.
    pub state: String,
    /// Docker's own words: «Up 2 hours (healthy)».
    pub status: String,
    /// `healthy`, `unhealthy`, `starting`; null without a health check.
    pub health: Option<String>,
    /// When it last started (ms since the epoch), while running.
    #[ts(type = "number | null")]
    pub started_at: Option<i64>,
    /// `no`, `always`, `unless-stopped`, `on-failure`.
    pub restart_policy: String,
    pub ports: String,
    pub networks: Vec<String>,
    pub mounts: Vec<String>,
    pub compose_project: Option<String>,
    pub compose_service: Option<String>,
}

/// One `docker stats --no-stream` row.
#[derive(Clone, Debug, Default, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerStats {
    pub id: String,
    pub name: String,
    pub cpu_percent: Option<f64>,
    pub mem_percent: Option<f64>,
    /// «12.5MiB / 1.94GiB».
    pub mem_usage: String,
    /// «1.2kB / 3.4kB» (received / sent).
    pub net_io: String,
    /// «1.2MB / 0B» (read / written).
    pub block_io: String,
    pub pids: Option<u32>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerImage {
    /// `sha256:…`.
    pub id: String,
    pub repository: String,
    pub tag: String,
    pub digest: String,
    pub created_at: String,
    pub created_since: String,
    pub size: String,
    #[ts(type = "number | null")]
    pub size_bytes: Option<u64>,
    /// Containers (running or not) made from it.
    pub containers: u32,
    /// Untagged (`<none>:<none>`).
    pub dangling: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerVolume {
    pub name: String,
    pub driver: String,
    pub scope: String,
    pub mountpoint: String,
    pub compose_project: Option<String>,
    /// Anonymous (a container's unnamed volume).
    pub anonymous: bool,
    /// Containers (running or not) that mount it, by name.
    pub containers: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerNetworkMember {
    pub id: String,
    pub name: String,
    /// `172.18.0.2/16`.
    pub ipv4: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerNetwork {
    pub id: String,
    pub name: String,
    pub driver: String,
    pub scope: String,
    pub internal: bool,
    pub ipv6: bool,
    pub subnets: Vec<String>,
    pub gateways: Vec<String>,
    /// Running containers attached (Docker lists only those).
    pub containers: Vec<DockerNetworkMember>,
    /// `bridge`, `host`, `none`: Docker's own, never removed.
    pub builtin: bool,
    pub compose_project: Option<String>,
}

/// `docker system df -v`: what each kind takes, volume sizes, build cache.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerDiskUsage {
    pub kinds: Vec<DockerDfRow>,
    /// Volume name → size as Docker prints it.
    pub volume_sizes: BTreeMap<String, String>,
}

/// One row of `docker system df`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerDfRow {
    /// `Images`, `Containers`, `Local Volumes`, `Build Cache`.
    pub kind: String,
    pub total: String,
    pub active: String,
    pub size: String,
    /// «1.2GB (50%)».
    pub reclaimable: String,
    #[ts(type = "number | null")]
    pub reclaimable_bytes: Option<u64>,
}

/// A Compose project (`docker compose ls -a`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerComposeProject {
    pub name: String,
    /// «running(2), exited(1)».
    pub status: String,
    pub config_files: Vec<String>,
}

/// A container of a Compose project (`docker compose ps -a`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerComposeService {
    pub service: String,
    pub container: String,
    pub id: String,
    pub image: String,
    pub state: String,
    pub status: String,
    pub health: Option<String>,
    pub ports: String,
}

/// A service of the effective configuration and what it waits for.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerComposeNode {
    pub name: String,
    pub image: Option<String>,
    pub build: bool,
    pub depends_on: Vec<String>,
}

/// `docker compose config`: the merged file, or why it is invalid.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerComposeConfig {
    pub valid: bool,
    /// The effective YAML when valid.
    pub yaml: String,
    /// Compose's complaint when not.
    pub error: Option<String>,
    /// Services and their `depends_on` (empty when Compose cannot print JSON).
    pub services: Vec<DockerComposeNode>,
}

/// An environment variable of a container.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerEnvVar {
    pub key: String,
    pub value: String,
    /// Looks like a password, token or key: shown masked until asked.
    pub secret: bool,
}

/// An entry of a directory inside a container (`ls -lA`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerFsEntry {
    pub name: String,
    /// `d` directory, `l` link, `-` file, `c`/`b` devices, `p` fifo, `s` socket.
    pub kind: String,
    pub mode: String,
    pub owner: String,
    pub group: String,
    #[ts(type = "number | null")]
    pub size: Option<u64>,
    /// As `ls` printed it (the container's own locale and zone).
    pub modified: String,
    pub link_target: Option<String>,
}

/// A text file read from a container.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerFileText {
    pub text: String,
    pub truncated: bool,
    /// NUL bytes: not text (the text is then empty).
    pub binary: bool,
}

/// What a cleanup would remove (ТЗ §7 «Docker Cleanup»): shown before
/// anything is pruned, with Docker's own estimate of the space.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerCleanupPlan {
    pub stopped_containers: Vec<DockerCleanupItem>,
    /// Untagged images (`image prune`).
    pub dangling_images: Vec<DockerCleanupItem>,
    /// Tagged images no container uses (`image prune --all` adds these).
    pub unused_images: Vec<DockerCleanupItem>,
    /// Custom networks no container is attached to.
    pub unused_networks: Vec<DockerCleanupItem>,
    /// Volumes no container mounts (anonymous ones first: plain
    /// `volume prune` takes only those on Docker ≥ 23).
    pub unused_volumes: Vec<DockerCleanupItem>,
    pub disk: Vec<DockerDfRow>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerCleanupItem {
    pub id: String,
    pub name: String,
    /// Size as Docker prints it, when known.
    pub size: Option<String>,
    /// Extra fact: an image's tag, a volume being anonymous, a container's status.
    pub note: Option<String>,
}

/// What an action printed (pull, build, up …).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DockerActionResult {
    pub ok: bool,
    pub exit_code: Option<u32>,
    /// stdout then stderr, colours removed.
    pub output: String,
    pub truncated: bool,
}

// ---- helpers --------------------------------------------------------------------

/// Every line of `text` that is a JSON object.
pub fn json_lines(text: &str) -> Vec<Map<String, Value>> {
    text.lines()
        .map(str::trim)
        .filter(|l| l.starts_with('{'))
        .filter_map(|l| serde_json::from_str::<Map<String, Value>>(l).ok())
        .collect()
}

/// A field as text whatever JSON type it has; `""` when missing or null.
fn s(obj: &Map<String, Value>, key: &str) -> String {
    match obj.get(key) {
        Some(Value::String(v)) => v.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn b(obj: &Map<String, Value>, key: &str) -> bool {
    match obj.get(key) {
        Some(Value::Bool(v)) => *v,
        Some(Value::String(v)) => v.eq_ignore_ascii_case("true"),
        _ => false,
    }
}

fn n(obj: &Map<String, Value>, key: &str) -> Option<u64> {
    match obj.get(key) {
        Some(Value::Number(v)) => v.as_u64(),
        Some(Value::String(v)) => v.trim().parse().ok(),
        _ => None,
    }
}

/// `"12.34%"` → 12.34; `"--"` → None.
fn percent(text: &str) -> Option<f64> {
    text.trim().trim_end_matches('%').trim().parse().ok()
}

/// `k=v,k2=v2` (docker's label list) → the value of `key`.
pub fn label(labels: &str, key: &str) -> Option<String> {
    labels.split(',').find_map(|pair| {
        let (k, v) = pair.split_once('=')?;
        (k.trim() == key).then(|| v.to_owned())
    })
}

/// A comma list → its non-empty items.
fn list(text: &str) -> Vec<String> {
    text.split(',')
        .map(str::trim)
        .filter(|x| !x.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Docker's human sizes («1.2GB», «512kB», «3.4MiB», «0B») → bytes.
pub fn parse_size(text: &str) -> Option<u64> {
    let t = text.trim();
    let split = t
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(t.len());
    let (num, unit) = t.split_at(split);
    let v: f64 = num.parse().ok()?;
    let mult: f64 = match unit.trim() {
        "B" | "" => 1.0,
        "kB" | "KB" => 1e3,
        "MB" => 1e6,
        "GB" => 1e9,
        "TB" => 1e12,
        "KiB" => 1024.0,
        "MiB" => 1024.0 * 1024.0,
        "GiB" => 1024.0 * 1024.0 * 1024.0,
        "TiB" => 1024.0 * 1024.0 * 1024.0 * 1024.0,
        _ => return None,
    };
    Some((v * mult).round() as u64)
}

/// The output split by `@marker` lines (markers are fixed words in the
/// scripts; an output line that happens to start with `@` and is not one of
/// `known` stays content).
fn sections<'a>(out: &'a str, known: &[&str]) -> HashMap<String, Vec<&'a str>> {
    let mut map: HashMap<String, Vec<&str>> = HashMap::new();
    let mut cur: Option<String> = None;
    for line in out.lines() {
        let line = line.trim_end_matches('\r');
        if let Some(m) = line.strip_prefix('@')
            && known.contains(&m)
        {
            cur = Some(m.to_owned());
            map.entry(m.to_owned()).or_default();
            continue;
        }
        if let Some(c) = &cur {
            map.entry(c.clone()).or_default().push(line);
        }
    }
    map
}

fn joined(sec: &HashMap<String, Vec<&str>>, key: &str) -> String {
    sec.get(key).map(|v| v.join("\n")).unwrap_or_default()
}

// ---- parsers --------------------------------------------------------------------

/// `@info` = `docker info --format '{{json .}}'`, `@version` = `docker
/// version --format '{{json .}}'`, `@compose` = `docker compose version --short`.
pub fn parse_info(out: &str) -> DockerInfo {
    let sec = sections(out, &["info", "version", "compose", "end"]);
    let info = json_lines(&joined(&sec, "info"))
        .into_iter()
        .next()
        .unwrap_or_default();
    let version = json_lines(&joined(&sec, "version"))
        .into_iter()
        .next()
        .unwrap_or_default();
    let client = version
        .get("Client")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let compose = sec
        .get("compose")
        .and_then(|l| l.iter().map(|x| x.trim()).find(|x| !x.is_empty()))
        .map(|v| v.trim_start_matches('v').to_owned())
        .filter(|v| v.chars().next().is_some_and(|c| c.is_ascii_digit()));
    let warnings = info
        .get("Warnings")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let count = |k: &str| n(&info, k).and_then(|v| u32::try_from(v).ok()).unwrap_or(0);
    DockerInfo {
        server_version: s(&info, "ServerVersion"),
        client_version: s(&client, "Version"),
        compose_version: compose,
        os: s(&info, "OperatingSystem"),
        kernel: s(&info, "KernelVersion"),
        arch: s(&info, "Architecture"),
        cpus: n(&info, "NCPU").and_then(|v| u32::try_from(v).ok()),
        mem_total: n(&info, "MemTotal"),
        storage_driver: s(&info, "Driver"),
        root_dir: s(&info, "DockerRootDir"),
        containers: count("Containers"),
        running: count("ContainersRunning"),
        paused: count("ContainersPaused"),
        stopped: count("ContainersStopped"),
        images: count("Images"),
        warnings,
    }
}

/// Facts `docker ps` does not print, from `docker inspect --format`
/// [`INSPECT_FORMAT`](super::CONTAINER_INSPECT_FORMAT): id, restart policy,
/// health, start time, image id, mounts' volume names, separated by `|`.
#[derive(Debug, Default)]
struct Inspected {
    restart: String,
    health: Option<String>,
    started_at: Option<i64>,
    image_id: String,
    volumes: Vec<String>,
}

fn parse_inspected(lines: &[&str]) -> HashMap<String, Inspected> {
    let mut map = HashMap::new();
    for line in lines {
        let f: Vec<&str> = line.split('|').collect();
        if f.len() < 5 || f[0].is_empty() {
            continue;
        }
        map.insert(
            f[0].to_owned(),
            Inspected {
                restart: f[1].to_owned(),
                health: Some(f[2].trim())
                    .filter(|h| !h.is_empty())
                    .map(str::to_owned),
                started_at: parse_rfc3339(f[3]).filter(|t| *t > 0),
                image_id: f[4].to_owned(),
                volumes: f.get(5).map(|v| list(v)).unwrap_or_default(),
            },
        );
    }
    map
}

/// `@ps` = `docker ps -a --no-trunc --format '{{json .}}'`, `@inspect` =
/// one [`Inspected`] line per container.
pub fn parse_containers(out: &str) -> Vec<DockerContainer> {
    let sec = sections(out, &["ps", "inspect", "end"]);
    let inspected = parse_inspected(sec.get("inspect").map_or(&[][..], Vec::as_slice));
    json_lines(&joined(&sec, "ps"))
        .iter()
        .map(|o| {
            let labels = s(o, "Labels");
            let id = s(o, "ID");
            let state = s(o, "State").to_lowercase();
            let status = s(o, "Status");
            let more = inspected.get(&id);
            // Older CLIs have no State field: derive it from the status.
            let state = if state.is_empty() {
                state_from_status(&status)
            } else {
                state
            };
            DockerContainer {
                name: s(o, "Names")
                    .split(',')
                    .next()
                    .unwrap_or("")
                    .trim_start_matches('/')
                    .to_owned(),
                image: s(o, "Image"),
                image_id: more.map(|m| m.image_id.clone()).unwrap_or_default(),
                command: s(o, "Command").trim_matches('"').to_owned(),
                created_at: s(o, "CreatedAt"),
                health: more.and_then(|m| m.health.clone()).or_else(|| {
                    ["(healthy)", "(unhealthy)", "(health: starting)"]
                        .iter()
                        .find(|h| status.contains(*h))
                        .map(|h| {
                            h.trim_matches(['(', ')'])
                                .trim_start_matches("health: ")
                                .to_owned()
                        })
                }),
                started_at: if state == "running" || state == "paused" {
                    more.and_then(|m| m.started_at)
                } else {
                    None
                },
                restart_policy: more.map(|m| m.restart.clone()).unwrap_or_default(),
                ports: s(o, "Ports"),
                networks: list(&s(o, "Networks")),
                // `docker ps` cuts long volume names; inspect has them whole.
                mounts: more
                    .map(|m| m.volumes.clone())
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| list(&s(o, "Mounts"))),
                compose_project: label(&labels, "com.docker.compose.project"),
                compose_service: label(&labels, "com.docker.compose.service"),
                state,
                status,
                id,
            }
        })
        .filter(|c| !c.id.is_empty())
        .collect()
}

fn state_from_status(status: &str) -> String {
    let st = status.to_ascii_lowercase();
    if st.starts_with("up") {
        if st.contains("(paused)") {
            "paused"
        } else {
            "running"
        }
    } else if st.starts_with("exited") {
        "exited"
    } else if st.starts_with("restarting") {
        "restarting"
    } else if st.starts_with("created") {
        "created"
    } else if st.starts_with("dead") {
        "dead"
    } else {
        ""
    }
    .to_owned()
}

pub fn parse_stats(text: &str) -> Vec<DockerStats> {
    json_lines(text)
        .iter()
        .map(|o| DockerStats {
            id: s(o, "ID"),
            name: s(o, "Name"),
            cpu_percent: percent(&s(o, "CPUPerc")),
            mem_percent: percent(&s(o, "MemPerc")),
            mem_usage: s(o, "MemUsage"),
            net_io: s(o, "NetIO"),
            block_io: s(o, "BlockIO"),
            pids: s(o, "PIDs").parse().ok(),
        })
        .filter(|x| !x.id.is_empty())
        .collect()
}

/// `@images` = `docker image ls --no-trunc --format '{{json .}}'`, `@used`
/// = the image id of every container.
pub fn parse_images(out: &str) -> Vec<DockerImage> {
    let sec = sections(out, &["images", "used", "end"]);
    let mut used: HashMap<&str, u32> = HashMap::new();
    for id in sec.get("used").map_or(&[][..], Vec::as_slice) {
        let id = id.trim();
        if !id.is_empty() {
            *used.entry(id).or_default() += 1;
        }
    }
    let mut seen = HashSet::new();
    json_lines(&joined(&sec, "images"))
        .iter()
        .map(|o| {
            let id = s(o, "ID");
            let repository = s(o, "Repository");
            let tag = s(o, "Tag");
            let size = s(o, "Size");
            DockerImage {
                containers: used.get(id.as_str()).copied().unwrap_or(0),
                dangling: repository == "<none>" && tag == "<none>",
                size_bytes: parse_size(&size),
                digest: s(o, "Digest"),
                created_at: s(o, "CreatedAt"),
                created_since: s(o, "CreatedSince"),
                size,
                repository,
                tag,
                id,
            }
        })
        // One image tagged twice is listed twice (by tag): keep both, but
        // not the exact same row twice.
        .filter(|i| !i.id.is_empty() && seen.insert(format!("{}|{}|{}", i.id, i.repository, i.tag)))
        .collect()
}

/// A volume name Docker generated (64 hex digits).
fn looks_anonymous(name: &str) -> bool {
    name.len() == 64 && name.bytes().all(|c| c.is_ascii_hexdigit())
}

/// `@volumes` = `docker volume ls --format '{{json .}}'`, `@mounts` = one
/// line per container: `name|vol1,vol2`.
pub fn parse_volumes(out: &str) -> Vec<DockerVolume> {
    let sec = sections(out, &["volumes", "mounts", "end"]);
    let mut users: HashMap<String, Vec<String>> = HashMap::new();
    for line in sec.get("mounts").map_or(&[][..], Vec::as_slice) {
        if let Some((container, vols)) = line.split_once('|') {
            for v in list(vols) {
                users
                    .entry(v)
                    .or_default()
                    .push(container.trim_start_matches('/').to_owned());
            }
        }
    }
    json_lines(&joined(&sec, "volumes"))
        .iter()
        .map(|o| {
            let name = s(o, "Name");
            let labels = s(o, "Labels");
            DockerVolume {
                driver: s(o, "Driver"),
                scope: s(o, "Scope"),
                mountpoint: s(o, "Mountpoint"),
                compose_project: label(&labels, "com.docker.compose.project"),
                anonymous: label(&labels, "com.docker.volume.anonymous").is_some()
                    || looks_anonymous(&name),
                containers: users.remove(&name).unwrap_or_default(),
                name,
            }
        })
        .filter(|v| !v.name.is_empty())
        .collect()
}

/// `@networks` = `docker network inspect --format '{{json .}}'` of every network.
pub fn parse_networks(out: &str) -> Vec<DockerNetwork> {
    let sec = sections(out, &["networks", "end"]);
    let mut nets: Vec<DockerNetwork> = json_lines(&joined(&sec, "networks"))
        .iter()
        .map(|o| {
            let ipam = o
                .get("IPAM")
                .and_then(|v| v.get("Config"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let pick = |k: &str| -> Vec<String> {
                ipam.iter()
                    .filter_map(|c| c.get(k).and_then(Value::as_str))
                    .filter(|v| !v.is_empty())
                    .map(str::to_owned)
                    .collect()
            };
            let mut containers: Vec<DockerNetworkMember> = o
                .get("Containers")
                .and_then(Value::as_object)
                .map(|m| {
                    m.iter()
                        .map(|(id, c)| DockerNetworkMember {
                            id: id.clone(),
                            name: c
                                .get("Name")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_owned(),
                            ipv4: c
                                .get("IPv4Address")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_owned(),
                        })
                        .collect()
                })
                .unwrap_or_default();
            containers.sort_by(|a, b| a.name.cmp(&b.name));
            let name = s(o, "Name");
            let labels = o.get("Labels").and_then(Value::as_object);
            DockerNetwork {
                id: s(o, "Id"),
                driver: s(o, "Driver"),
                scope: s(o, "Scope"),
                internal: b(o, "Internal"),
                ipv6: b(o, "EnableIPv6"),
                subnets: pick("Subnet"),
                gateways: pick("Gateway"),
                containers,
                builtin: matches!(name.as_str(), "bridge" | "host" | "none"),
                compose_project: labels
                    .and_then(|l| l.get("com.docker.compose.project"))
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                name,
            }
        })
        .filter(|n| !n.id.is_empty())
        .collect();
    nets.sort_by(|a, b| a.name.cmp(&b.name));
    nets
}

/// `docker system df --format '{{json .}}'`.
pub fn parse_df(text: &str) -> Vec<DockerDfRow> {
    json_lines(text)
        .iter()
        .map(|o| {
            let reclaimable = s(o, "Reclaimable");
            DockerDfRow {
                kind: s(o, "Type"),
                total: s(o, "TotalCount"),
                active: s(o, "Active"),
                size: s(o, "Size"),
                reclaimable_bytes: parse_size(reclaimable.split(' ').next().unwrap_or("")),
                reclaimable,
            }
        })
        .filter(|r| !r.kind.is_empty())
        .collect()
}

/// `@df` = [`parse_df`]'s input, `@verbose` = `docker system df -v` (a
/// table; only the volumes part is read).
pub fn parse_disk_usage(out: &str) -> DockerDiskUsage {
    let sec = sections(out, &["df", "verbose", "end"]);
    let mut volume_sizes = BTreeMap::new();
    let mut in_volumes = false;
    for line in sec.get("verbose").map_or(&[][..], Vec::as_slice) {
        let t = line.trim();
        if t.starts_with("VOLUME NAME") {
            in_volumes = true;
            continue;
        }
        if in_volumes {
            if t.is_empty() || t.ends_with("space usage:") || t.starts_with("Build cache") {
                in_volumes = false;
                continue;
            }
            let f: Vec<&str> = t.split_whitespace().collect();
            if f.len() >= 3 {
                volume_sizes.insert(f[0].to_owned(), f[f.len() - 1].to_owned());
            }
        }
    }
    DockerDiskUsage {
        kinds: parse_df(&joined(&sec, "df")),
        volume_sizes,
    }
}

/// `docker compose ls --format json`: one JSON array (most versions) or one
/// object per line.
pub fn parse_compose_projects(text: &str) -> Vec<DockerComposeProject> {
    let objects = json_array_or_lines(text);
    let mut out: Vec<DockerComposeProject> = objects
        .iter()
        .map(|o| DockerComposeProject {
            name: s(o, "Name"),
            status: s(o, "Status"),
            config_files: list(&s(o, "ConfigFiles")),
        })
        .filter(|p| !p.name.is_empty())
        .collect();
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn json_array_or_lines(text: &str) -> Vec<Map<String, Value>> {
    text.lines()
        .map(str::trim)
        .find(|l| l.starts_with('['))
        .and_then(|l| serde_json::from_str::<Vec<Map<String, Value>>>(l).ok())
        .unwrap_or_else(|| json_lines(text))
}

/// `docker compose ps -a --format json`: an array (Compose < 2.21) or one
/// object per line (later).
pub fn parse_compose_services(text: &str) -> Vec<DockerComposeService> {
    let mut out: Vec<DockerComposeService> = json_array_or_lines(text)
        .iter()
        .map(|o| {
            // `Publishers` is structured; older versions print `Ports`.
            let ports = match o.get("Publishers").and_then(Value::as_array) {
                Some(p) if !p.is_empty() => p
                    .iter()
                    .filter_map(|x| {
                        let published = x.get("PublishedPort").and_then(Value::as_u64)?;
                        if published == 0 {
                            return None;
                        }
                        let target = x.get("TargetPort").and_then(Value::as_u64).unwrap_or(0);
                        let proto = x.get("Protocol").and_then(Value::as_str).unwrap_or("tcp");
                        let url = x.get("URL").and_then(Value::as_str).unwrap_or("");
                        Some(format!("{url}:{published}->{target}/{proto}"))
                    })
                    .collect::<Vec<_>>()
                    .join(", "),
                _ => s(o, "Ports"),
            };
            let health = s(o, "Health");
            DockerComposeService {
                service: s(o, "Service"),
                container: s(o, "Name"),
                id: s(o, "ID"),
                image: s(o, "Image"),
                state: s(o, "State").to_lowercase(),
                status: s(o, "Status"),
                health: Some(health).filter(|h| !h.is_empty()),
                ports,
            }
        })
        .filter(|x| !x.container.is_empty() || !x.service.is_empty())
        .collect();
    out.sort_by(|a, b| {
        a.service
            .cmp(&b.service)
            .then(a.container.cmp(&b.container))
    });
    out
}

/// `@yaml` = `docker compose config` (then `@rc <status>`), `@json` = the
/// same with `--format json` (absent on old Compose).
pub fn parse_compose_config(out: &str, stderr: &str) -> DockerComposeConfig {
    let sec = sections(out, &["yaml", "json", "end"]);
    let yaml_lines = sec.get("yaml").cloned().unwrap_or_default();
    let rc = yaml_lines
        .iter()
        .rev()
        .find_map(|l| l.strip_prefix("@rc "))
        .and_then(|v| v.trim().parse::<i32>().ok());
    let yaml: Vec<&str> = yaml_lines
        .iter()
        .filter(|l| !l.starts_with("@rc "))
        .copied()
        .collect();
    let valid = rc == Some(0);
    let mut services = Vec::new();
    if valid
        && let Ok(Value::Object(root)) = serde_json::from_str::<Value>(joined(&sec, "json").trim())
        && let Some(Value::Object(svcs)) = root.get("services")
    {
        for (name, svc) in svcs {
            let depends_on = match svc.get("depends_on") {
                Some(Value::Object(m)) => m.keys().cloned().collect(),
                Some(Value::Array(a)) => a
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect(),
                _ => Vec::new(),
            };
            services.push(DockerComposeNode {
                name: name.clone(),
                image: svc.get("image").and_then(Value::as_str).map(str::to_owned),
                build: svc.get("build").is_some(),
                depends_on,
            });
        }
        services.sort_by(|a, b| a.name.cmp(&b.name));
    }
    let error = (!valid).then(|| {
        let e = stderr
            .lines()
            .filter(|l| !l.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        if e.is_empty() {
            "docker compose config failed".to_owned()
        } else {
            e
        }
    });
    DockerComposeConfig {
        valid,
        yaml: if valid {
            yaml.join("\n")
        } else {
            String::new()
        },
        error,
        services,
    }
}

/// Words that make an environment variable a secret.
const SECRET_WORDS: &[&str] = &[
    "PASSWORD",
    "PASSWD",
    "PASS",
    "PWD",
    "SECRET",
    "TOKEN",
    "KEY",
    "CREDENTIAL",
    "AUTH",
    "PRIVATE",
    "SALT",
    "SIGNATURE",
    "COOKIE",
    "SESSION",
    "DSN",
];

/// Whether `key=value` should be masked: the name says so, or the value is
/// a URL with a password in it (`postgres://app:pw@db/app`).
pub fn is_secret(key: &str, value: &str) -> bool {
    let k = key.to_ascii_uppercase();
    // The shell's working directories, not passwords.
    let by_name = !matches!(k.as_str(), "PWD" | "OLDPWD")
        && k.split(|c: char| !c.is_ascii_alphanumeric())
            .any(|w| SECRET_WORDS.iter().any(|s| w == *s || w.ends_with(s)));
    let by_value = value
        .split_once("://")
        .and_then(|(_, rest)| rest.split('/').next())
        .is_some_and(|authority| {
            authority
                .rsplit_once('@')
                .is_some_and(|(cred, _)| cred.contains(':'))
        });
    (by_name && !value.is_empty()) || by_value
}

/// `["K=V", …]` (`docker inspect --format '{{json .Config.Env}}'`).
pub fn parse_env(text: &str) -> Vec<DockerEnvVar> {
    let arr: Vec<String> = serde_json::from_str(text.trim()).unwrap_or_default();
    arr.into_iter()
        .map(|kv| {
            let (k, v) = kv.split_once('=').unwrap_or((kv.as_str(), ""));
            DockerEnvVar {
                secret: is_secret(k, v),
                key: k.to_owned(),
                value: v.to_owned(),
            }
        })
        .collect()
}

pub const MASK: &str = "••••••";

/// `docker inspect` output, pretty, with secret environment values masked
/// (they are revealed only in the environment view, on request).
pub fn masked_inspect(text: &str) -> String {
    let Ok(mut v) = serde_json::from_str::<Value>(text.trim()) else {
        return text.to_owned();
    };
    if let Value::Array(items) = &mut v {
        for item in items {
            if let Some(Value::Array(env)) = item.pointer_mut("/Config/Env") {
                for e in env {
                    if let Value::String(kv) = e
                        && let Some((k, val)) = kv.split_once('=')
                        && is_secret(k, val)
                    {
                        *kv = format!("{k}={MASK}");
                    }
                }
            }
        }
    }
    serde_json::to_string_pretty(&v).unwrap_or_else(|_| text.to_owned())
}

/// `ls -lA` of GNU coreutils or BusyBox: `mode links owner group size
/// month day time|year name[ -> target]`; device files print `major, minor`
/// instead of a size. The first `total N` line and anything unparsable are
/// skipped.
pub fn parse_ls(text: &str) -> Vec<DockerFsEntry> {
    let mut out = Vec::new();
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        if line.starts_with("total ") || line.len() < 10 {
            continue;
        }
        let kind = &line[..1];
        if !matches!(kind, "-" | "d" | "l" | "c" | "b" | "p" | "s") {
            continue;
        }
        // Walk whitespace-separated fields keeping the rest as the name.
        let mut rest = line;
        let mut fields: Vec<&str> = Vec::new();
        let device = matches!(kind, "c" | "b");
        let want = if device { 9 } else { 8 };
        while fields.len() < want {
            rest = rest.trim_start();
            let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
            if end == 0 {
                break;
            }
            fields.push(&rest[..end]);
            rest = &rest[end..];
        }
        if fields.len() < want {
            continue;
        }
        // Exactly one separating space before the name (names may start
        // with spaces).
        let name_part = rest.strip_prefix(' ').unwrap_or(rest);
        let (name, target) = if kind == "l" {
            match name_part.split_once(" -> ") {
                Some((n, t)) => (n, Some(t.to_owned())),
                None => (name_part, None),
            }
        } else {
            (name_part, None)
        };
        if name.is_empty() || name == "." || name == ".." {
            continue;
        }
        let (size, date) = if device {
            (None, &fields[6..9])
        } else {
            (fields[4].parse().ok(), &fields[5..8])
        };
        out.push(DockerFsEntry {
            name: name.to_owned(),
            kind: kind.to_owned(),
            mode: fields[0].to_owned(),
            owner: fields[2].to_owned(),
            group: fields[3].to_owned(),
            size,
            modified: date.join(" "),
            link_target: target,
        });
    }
    out.sort_by(|a, b| {
        (a.kind != "d")
            .cmp(&(b.kind != "d"))
            .then_with(|| a.name.cmp(&b.name))
    });
    out
}

/// The cleanup plan's script output: `@df`, `@stopped` (ps json),
/// `@images` (image ls json), `@used` (image ids of containers), `@nets`
/// (custom networks json), `@netused` (network names of containers),
/// `@vols` (dangling volumes json).
pub fn parse_cleanup(out: &str) -> DockerCleanupPlan {
    let sec = sections(
        out,
        &[
            "df", "stopped", "images", "used", "nets", "netused", "vols", "end",
        ],
    );
    let stopped_containers = json_lines(&joined(&sec, "stopped"))
        .iter()
        .map(|o| DockerCleanupItem {
            id: s(o, "ID"),
            name: s(o, "Names"),
            size: Some(s(o, "Size")).filter(|x| !x.is_empty()),
            note: Some(s(o, "Status")).filter(|x| !x.is_empty()),
        })
        .filter(|c| !c.id.is_empty())
        .collect();
    let images = parse_images(&format!(
        "@images\n{}\n@used\n{}\n",
        joined(&sec, "images"),
        joined(&sec, "used")
    ));
    let mut dangling_images = Vec::new();
    let mut unused_images = Vec::new();
    let mut seen = HashSet::new();
    for i in images {
        if i.containers > 0 {
            continue;
        }
        let item = DockerCleanupItem {
            id: i.id.clone(),
            name: if i.dangling {
                short_id(&i.id)
            } else {
                format!("{}:{}", i.repository, i.tag)
            },
            size: Some(i.size.clone()).filter(|x| !x.is_empty()),
            note: Some(i.created_since.clone()).filter(|x| !x.is_empty()),
        };
        if i.dangling {
            if seen.insert(i.id.clone()) {
                dangling_images.push(item);
            }
        } else {
            unused_images.push(item);
        }
    }
    let used_nets: HashSet<String> = sec
        .get("netused")
        .map_or(&[][..], Vec::as_slice)
        .iter()
        .flat_map(|l| l.split_whitespace())
        .map(str::to_owned)
        .collect();
    let unused_networks = json_lines(&joined(&sec, "nets"))
        .iter()
        .filter(|o| {
            let name = s(o, "Name");
            !matches!(name.as_str(), "bridge" | "host" | "none") && !used_nets.contains(&name)
        })
        .map(|o| DockerCleanupItem {
            id: s(o, "ID"),
            name: s(o, "Name"),
            size: None,
            note: Some(s(o, "Driver")).filter(|x| !x.is_empty()),
        })
        .filter(|x| !x.id.is_empty())
        .collect();
    let mut unused_volumes: Vec<DockerCleanupItem> = json_lines(&joined(&sec, "vols"))
        .iter()
        .map(|o| {
            let name = s(o, "Name");
            let anonymous = label(&s(o, "Labels"), "com.docker.volume.anonymous").is_some()
                || looks_anonymous(&name);
            DockerCleanupItem {
                id: name.clone(),
                name,
                size: None,
                note: anonymous.then(|| "anonymous".to_owned()),
            }
        })
        .filter(|x| !x.id.is_empty())
        .collect();
    unused_volumes.sort_by_key(|v| v.note.is_none());
    DockerCleanupPlan {
        stopped_containers,
        dangling_images,
        unused_images,
        unused_networks,
        unused_volumes,
        disk: parse_df(&joined(&sec, "df")),
    }
}

fn short_id(id: &str) -> String {
    id.trim_start_matches("sha256:").chars().take(12).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Recorded: Docker 27.3 (Ubuntu 24.04), a Compose project and a plain container.
    const PS_27: &str = r#"@ps
{"Command":"\"/docker-entrypoint.…\"","CreatedAt":"2026-12-01 10:00:00 +0000 UTC","ID":"3f2a9c1d0e4b5a6978aa","Image":"nginx:1.27","Labels":"com.docker.compose.project=shop,com.docker.compose.service=web,maintainer=NGINX Docker Maintainers <docker-maint@nginx.com>","LocalVolumes":"0","Mounts":"","Names":"shop-web-1","Networks":"shop_default","Ports":"0.0.0.0:8080->80/tcp, [::]:8080->80/tcp","RunningFor":"2 hours ago","Size":"0B","State":"running","Status":"Up 2 hours (healthy)"}
WARNING: Error loading config file: /home/deploy/.docker/config.json: permission denied
{"Command":"\"docker-entrypoint.s…\"","CreatedAt":"2026-12-01 09:00:00 +0000 UTC","ID":"aa11bb22","Image":"redis:7","Labels":"","Mounts":"cache_data,4f1e0c7a9b2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f","Names":"cache","Networks":"bridge","Ports":"","State":"exited","Status":"Exited (0) 5 minutes ago"}
@inspect
3f2a9c1d0e4b5a6978aa|unless-stopped|healthy|2026-12-07T08:00:00.123456789Z|sha256:9f8e|
aa11bb22|no||2026-12-07T07:00:00Z|sha256:7a6b|cache_data,4f1e0c7a9b2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f
@end
"#;

    #[test]
    fn containers_merge_ps_and_inspect() {
        let c = parse_containers(PS_27);
        assert_eq!(c.len(), 2);
        let web = &c[0];
        assert_eq!(web.name, "shop-web-1");
        assert_eq!(web.state, "running");
        assert_eq!(web.health.as_deref(), Some("healthy"));
        assert_eq!(web.restart_policy, "unless-stopped");
        assert_eq!(web.started_at, parse_rfc3339("2026-12-07T08:00:00.123Z"));
        assert_eq!(web.compose_project.as_deref(), Some("shop"));
        assert_eq!(web.compose_service.as_deref(), Some("web"));
        assert_eq!(web.image_id, "sha256:9f8e");
        assert_eq!(web.networks, ["shop_default"]);
        assert_eq!(web.command, "/docker-entrypoint.…");
        let cache = &c[1];
        assert_eq!(cache.state, "exited");
        assert_eq!(cache.started_at, None, "not running: no uptime");
        assert_eq!(cache.health, None);
        assert_eq!(cache.mounts.len(), 2);
    }

    /// Docker 19.03 (CentOS 7): no State field, health only in the status,
    /// no inspect section (it failed).
    #[test]
    fn old_docker_without_state_field() {
        let out = "@ps\n{\"ID\":\"c1\",\"Names\":\"db\",\"Image\":\"postgres:12\",\"Status\":\"Up 3 days (unhealthy)\",\"Labels\":\"\"}\n\
{\"ID\":\"c2\",\"Names\":\"old\",\"Image\":\"busybox\",\"Status\":\"Up 1 second (Paused)\"}\n\
{\"ID\":\"c3\",\"Names\":\"x\",\"Image\":\"x\",\"Status\":\"Created\"}\n@inspect\n@end\n";
        let c = parse_containers(out);
        assert_eq!(c[0].state, "running");
        assert_eq!(c[0].health.as_deref(), Some("unhealthy"));
        assert_eq!(c[0].restart_policy, "");
        assert_eq!(c[1].state, "paused");
        assert_eq!(c[2].state, "created");
    }

    #[test]
    fn empty_and_garbage_yield_nothing() {
        assert!(parse_containers("").is_empty());
        assert!(parse_containers("@ps\npermission denied\n{not json}\n@end").is_empty());
        assert!(parse_images("@images\n{}\n@end").is_empty());
        assert!(parse_volumes("").is_empty());
        assert!(parse_networks("@networks\n@end\n").is_empty());
        assert!(parse_stats("").is_empty());
        assert!(parse_compose_projects("").is_empty());
        assert!(parse_compose_services("[]").is_empty());
    }

    #[test]
    fn a_truncated_listing_keeps_whole_lines_only() {
        let cut = "@ps\n{\"ID\":\"a\",\"Names\":\"one\",\"State\":\"running\"}\n{\"ID\":\"b\",\"Na";
        let c = parse_containers(cut);
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].name, "one");
    }

    #[test]
    fn many_containers_parse_quickly() {
        let mut out = String::from("@ps\n");
        for i in 0..5000 {
            out.push_str(&format!(
                "{{\"ID\":\"id{i}\",\"Names\":\"c{i}\",\"State\":\"running\",\"Status\":\"Up\"}}\n"
            ));
        }
        out.push_str("@inspect\n@end\n");
        let started = std::time::Instant::now();
        assert_eq!(parse_containers(&out).len(), 5000);
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
    }

    #[test]
    fn stats_parse_percentages_and_pids() {
        let st = parse_stats(
            r#"{"BlockIO":"1.2MB / 0B","CPUPerc":"12.34%","Container":"3f2a","ID":"3f2a","MemPerc":"0.64%","MemUsage":"12.5MiB / 1.94GiB","Name":"web","NetIO":"1kB / 2kB","PIDs":"5"}
{"CPUPerc":"--","ID":"bb","MemPerc":"--","Name":"starting","PIDs":"--"}"#,
        );
        assert_eq!(st[0].cpu_percent, Some(12.34));
        assert_eq!(st[0].mem_percent, Some(0.64));
        assert_eq!(st[0].pids, Some(5));
        assert_eq!(st[0].net_io, "1kB / 2kB");
        assert_eq!(st[1].cpu_percent, None);
        assert_eq!(st[1].pids, None);
    }

    #[test]
    fn images_count_their_containers() {
        let out = r#"@images
{"Containers":"N/A","CreatedAt":"2026-11-20 12:00:00 +0000 UTC","CreatedSince":"2 weeks ago","Digest":"<none>","ID":"sha256:9f8e","Repository":"nginx","SharedSize":"N/A","Size":"192MB","Tag":"1.27","UniqueSize":"N/A","VirtualSize":"192MB"}
{"Containers":"N/A","ID":"sha256:0000","Repository":"<none>","Tag":"<none>","Size":"5.3MB"}
{"ID":"sha256:9f8e","Repository":"registry.local:5000/web","Tag":"prod","Size":"192MB"}
@used
sha256:9f8e
sha256:9f8e
@end
"#;
        let i = parse_images(out);
        assert_eq!(i.len(), 3);
        assert_eq!(i[0].containers, 2);
        assert_eq!(i[0].size_bytes, Some(192_000_000));
        assert!(i[1].dangling);
        assert_eq!(i[1].containers, 0);
        assert_eq!(i[2].repository, "registry.local:5000/web");
    }

    #[test]
    fn sizes_parse_in_both_unit_systems() {
        assert_eq!(parse_size("0B"), Some(0));
        assert_eq!(parse_size("512kB"), Some(512_000));
        assert_eq!(parse_size("1.5GB"), Some(1_500_000_000));
        assert_eq!(parse_size("12.5MiB"), Some(13_107_200));
        assert_eq!(parse_size("N/A"), None);
        assert_eq!(parse_size(""), None);
    }

    #[test]
    fn volumes_know_their_containers() {
        let out = r#"@volumes
{"Driver":"local","Labels":"com.docker.compose.project=shop,com.docker.compose.volume=db","Mountpoint":"/var/lib/docker/volumes/shop_db/_data","Name":"shop_db","Scope":"local"}
{"Driver":"local","Labels":"com.docker.volume.anonymous=","Mountpoint":"/x","Name":"4f1e0c7a9b2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f","Scope":"local"}
{"Driver":"local","Labels":"","Mountpoint":"/y","Name":"orphan","Scope":"local"}
@mounts
/shop-db-1|shop_db
/other|shop_db,
@end
"#;
        let v = parse_volumes(out);
        assert_eq!(v.len(), 3);
        assert_eq!(v[0].containers, ["shop-db-1", "other"]);
        assert_eq!(v[0].compose_project.as_deref(), Some("shop"));
        assert!(!v[0].anonymous);
        assert!(v[1].anonymous);
        assert!(v[2].containers.is_empty());
    }

    #[test]
    fn networks_parse_ipam_and_members() {
        let out = r#"@networks
{"Name":"shop_default","Id":"7b1c","Created":"2026-12-01T10:00:00Z","Scope":"local","Driver":"bridge","EnableIPv6":false,"IPAM":{"Driver":"default","Options":null,"Config":[{"Subnet":"172.18.0.0/16","Gateway":"172.18.0.1"}]},"Internal":false,"Attachable":false,"Containers":{"3f2a":{"Name":"shop-web-1","EndpointID":"e","MacAddress":"02:42:ac:12:00:02","IPv4Address":"172.18.0.2/16","IPv6Address":""}},"Labels":{"com.docker.compose.project":"shop"}}
{"Name":"host","Id":"9d2e","Scope":"local","Driver":"host","EnableIPv6":false,"IPAM":{"Driver":"default","Config":[]},"Internal":false,"Containers":{},"Labels":{}}
{"Name":"none","Id":"0a0a","Scope":"local","Driver":"null","EnableIPv6":"false","IPAM":{"Config":null},"Internal":"true","Containers":null,"Labels":null}
@end
"#;
        let n = parse_networks(out);
        assert_eq!(n.len(), 3);
        let host = n.iter().find(|x| x.name == "host").unwrap();
        assert!(host.builtin);
        let shop = n.iter().find(|x| x.name == "shop_default").unwrap();
        assert_eq!(shop.subnets, ["172.18.0.0/16"]);
        assert_eq!(shop.gateways, ["172.18.0.1"]);
        assert_eq!(shop.containers[0].name, "shop-web-1");
        assert_eq!(shop.containers[0].ipv4, "172.18.0.2/16");
        assert_eq!(shop.compose_project.as_deref(), Some("shop"));
        assert!(!shop.builtin);
        let none = n.iter().find(|x| x.name == "none").unwrap();
        assert!(none.internal);
    }

    #[test]
    fn disk_usage_reads_summary_and_volume_sizes() {
        let out = r#"@df
{"Active":"2","Reclaimable":"1.234GB (64%)","Size":"1.9GB","TotalCount":"5","Type":"Images"}
{"Active":"1","Reclaimable":"0B (0%)","Size":"12kB","TotalCount":"2","Type":"Containers"}
{"Active":"1","Reclaimable":"45.2MB (50%)","Size":"90.4MB","TotalCount":"2","Type":"Local Volumes"}
{"Active":"0","Reclaimable":"310MB","Size":"310MB","TotalCount":"14","Type":"Build Cache"}
@verbose
Images space usage:

REPOSITORY   TAG       IMAGE ID       CREATED       SIZE      SHARED SIZE   UNIQUE SIZE   CONTAINERS
nginx        1.27      9f8e1a2b3c4d   2 weeks ago   192MB     0B            192MB         1

Containers space usage:

CONTAINER ID   IMAGE        COMMAND                  LOCAL VOLUMES   SIZE      CREATED       STATUS       NAMES
3f2a9c1d0e4b   nginx:1.27   "/docker-entrypoint.…"   0               1.09kB    2 hours ago   Up 2 hours   shop-web-1

Local Volumes space usage:

VOLUME NAME   LINKS     SIZE
shop_db       1         45.2MB
orphan        0         45.2MB

Build cache usage: 310MB

CACHE ID       CACHE TYPE     SIZE      CREATED        LAST USED      USAGE     SHARED
@end
"#;
        let d = parse_disk_usage(out);
        assert_eq!(d.kinds.len(), 4);
        assert_eq!(d.kinds[0].reclaimable_bytes, Some(1_234_000_000));
        assert_eq!(d.kinds[3].kind, "Build Cache");
        assert_eq!(
            d.volume_sizes.get("shop_db").map(String::as_str),
            Some("45.2MB")
        );
        assert_eq!(d.volume_sizes.len(), 2);
    }

    #[test]
    fn compose_projects_parse_array_or_lines() {
        let array = r#"[{"Name":"shop","Status":"running(2)","ConfigFiles":"/srv/shop/compose.yml,/srv/shop/compose.override.yml"}]"#;
        let p = parse_compose_projects(array);
        assert_eq!(p[0].config_files.len(), 2);
        let lines = "{\"Name\":\"b\",\"Status\":\"exited(1)\",\"ConfigFiles\":\"/b/compose.yml\"}\n{\"Name\":\"a\",\"Status\":\"running(1)\",\"ConfigFiles\":\"\"}";
        let p = parse_compose_projects(lines);
        assert_eq!(p[0].name, "a");
        assert!(p[0].config_files.is_empty());
    }

    #[test]
    fn compose_services_parse_both_shapes() {
        // Compose 2.29: one object per line, structured publishers.
        let lines = r#"{"Command":"\"/docker-entrypoint.…\"","CreatedAt":"2026-12-01 10:00:00 +0000 UTC","Health":"healthy","ID":"3f2a","Image":"nginx:1.27","Name":"shop-web-1","Project":"shop","Publishers":[{"URL":"0.0.0.0","TargetPort":80,"PublishedPort":8080,"Protocol":"tcp"},{"URL":"","TargetPort":443,"PublishedPort":0,"Protocol":"tcp"}],"Service":"web","State":"running","Status":"Up 2 hours (healthy)"}
{"ID":"9a9a","Image":"postgres:16","Name":"shop-db-1","Publishers":null,"Service":"db","State":"exited","Status":"Exited (1) 1 minute ago","Health":""}"#;
        let s = parse_compose_services(lines);
        assert_eq!(s[0].service, "db");
        assert_eq!(s[0].health, None);
        assert_eq!(s[1].ports, "0.0.0.0:8080->80/tcp");
        assert_eq!(s[1].health.as_deref(), Some("healthy"));
        // Compose 2.20: one array.
        let array = r#"[{"ID":"1","Name":"a-web-1","Service":"web","State":"running","Status":"Up","Ports":"0.0.0.0:80->80/tcp"}]"#;
        let s = parse_compose_services(array);
        assert_eq!(s[0].ports, "0.0.0.0:80->80/tcp");
    }

    #[test]
    fn compose_config_reports_validity_and_dependencies() {
        let out = "@yaml\nname: shop\nservices:\n  web:\n    image: nginx\n@rc 0\n@json\n\
{\"name\":\"shop\",\"services\":{\"web\":{\"image\":\"nginx\",\"depends_on\":{\"db\":{\"condition\":\"service_healthy\"}}},\"db\":{\"build\":{\"context\":\".\"}},\"worker\":{\"image\":\"w\",\"depends_on\":[\"db\",\"web\"]}}}\n@end\n";
        let c = parse_compose_config(out, "");
        assert!(c.valid);
        assert!(c.yaml.starts_with("name: shop"));
        assert!(!c.yaml.contains("@rc"));
        assert_eq!(c.services.len(), 3);
        assert_eq!(c.services[0].name, "db");
        assert!(c.services[0].build);
        assert_eq!(c.services[1].depends_on, ["db"]);
        assert_eq!(c.services[2].depends_on, ["db", "web"]);

        let bad = "@yaml\n@rc 15\n@json\n@end\n";
        let c = parse_compose_config(
            bad,
            "validating /srv/shop/compose.yml: services.web Additional property imagee is not allowed\n",
        );
        assert!(!c.valid);
        assert!(c.error.unwrap().contains("imagee"));
        assert!(c.services.is_empty());
        // Old Compose without --format json: valid, no graph.
        let c = parse_compose_config(
            "@yaml\nservices: {}\n@rc 0\n@json\n@end\n",
            "unknown flag: --format",
        );
        assert!(c.valid && c.services.is_empty());
    }

    #[test]
    fn secrets_are_recognised() {
        for (k, v) in [
            ("POSTGRES_PASSWORD", "x"),
            ("API_TOKEN", "x"),
            ("AWS_SECRET_ACCESS_KEY", "x"),
            ("GITHUB_PAT_KEY", "x"),
            ("DB_PASS", "x"),
            ("DB_PWD", "x"),
            ("SENTRY_DSN", "https://k@sentry.io/1"),
            ("DATABASE_URL", "postgres://app:s3cr3t@db:5432/app"),
            ("jwtSecret", "x"),
        ] {
            assert!(is_secret(k, v), "{k}");
        }
        for (k, v) in [
            ("PATH", "/usr/bin"),
            ("NGINX_VERSION", "1.27"),
            ("HOME", "/root"),
            ("UPSTREAM", "http://web:80/"),
            ("KEYBOARD_LAYOUT", "us"),
            ("PWD", "/app"),
            ("API_TOKEN", ""),
        ] {
            assert!(!is_secret(k, v), "{k}");
        }
    }

    #[test]
    fn env_and_inspect_mask_secrets() {
        let env = parse_env(r#"["PATH=/usr/bin","POSTGRES_PASSWORD=hunter2","EMPTY=","WEIRD"]"#);
        assert_eq!(env.len(), 4);
        assert!(!env[0].secret);
        assert!(env[1].secret);
        assert_eq!(env[1].value, "hunter2");
        assert_eq!(env[3].key, "WEIRD");
        assert!(parse_env("not json").is_empty());

        let pretty = masked_inspect(
            r#"[{"Id":"x","Config":{"Env":["PATH=/usr/bin","POSTGRES_PASSWORD=hunter2"]}}]"#,
        );
        assert!(pretty.contains("PATH=/usr/bin"));
        assert!(!pretty.contains("hunter2"));
        assert!(pretty.contains(MASK));
        assert_eq!(masked_inspect("not json"), "not json");
    }

    #[test]
    fn ls_parses_gnu_and_busybox() {
        let gnu = "total 16\n\
drwxr-xr-x 2 root root 4096 Dec  7 10:00 bin\n\
-rw-r--r-- 1 root root  612 Nov 20  2025 index.html\n\
lrwxrwxrwx 1 root root    7 Dec  1 09:00 lib -> usr/lib\n\
crw-rw-rw- 1 root root 1, 3 Dec  7 10:00 null\n\
-rw-r--r-- 1 app  app     0 Dec  7 10:00 name with  spaces\n";
        let e = parse_ls(gnu);
        assert_eq!(e.len(), 5);
        assert_eq!(e[0].name, "bin");
        assert_eq!(e[0].kind, "d");
        let lib = e.iter().find(|x| x.name == "lib").unwrap();
        assert_eq!(lib.link_target.as_deref(), Some("usr/lib"));
        let null = e.iter().find(|x| x.name == "null").unwrap();
        assert_eq!(null.size, None);
        assert_eq!(null.modified, "Dec 7 10:00");
        let html = e.iter().find(|x| x.name == "index.html").unwrap();
        assert_eq!(html.size, Some(612));
        assert_eq!(html.modified, "Nov 20 2025");
        assert!(e.iter().any(|x| x.name == "name with  spaces"));

        let busybox = "total 8\n\
drwxr-xr-x    1 root     root          4096 Dec  7 10:00 etc\n\
-rwxr-xr-x    1 root     root        824120 Sep 26 14:31 busybox\n";
        let e = parse_ls(busybox);
        assert_eq!(e[0].name, "etc");
        assert_eq!(e[1].size, Some(824_120));
        assert_eq!(e[1].owner, "root");
        assert!(parse_ls("ls: /nope: No such file or directory\n").is_empty());
    }

    #[test]
    fn cleanup_plan_lists_what_would_go() {
        let out = r#"@df
{"Active":"1","Reclaimable":"197.3MB (100%)","Size":"197.3MB","TotalCount":"3","Type":"Images"}
@stopped
{"ID":"aa11","Names":"cache","Size":"0B","Status":"Exited (0) 5 minutes ago"}
@images
{"ID":"sha256:9f8e","Repository":"nginx","Tag":"1.27","Size":"192MB","CreatedSince":"2 weeks ago"}
{"ID":"sha256:0000aaaabbbbcccc","Repository":"<none>","Tag":"<none>","Size":"5.3MB"}
{"ID":"sha256:7a6b","Repository":"redis","Tag":"7","Size":"117MB"}
@used
sha256:9f8e
@nets
{"Driver":"bridge","ID":"7b1c","Name":"shop_default"}
{"Driver":"bridge","ID":"8c2d","Name":"old_net"}
{"Driver":"bridge","ID":"1111","Name":"bridge"}
@netused
shop_default bridge
@vols
{"Driver":"local","Labels":"","Name":"orphan"}
{"Driver":"local","Labels":"com.docker.volume.anonymous=","Name":"4f1e0c7a9b2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f"}
@end
"#;
        let p = parse_cleanup(out);
        assert_eq!(p.stopped_containers.len(), 1);
        assert_eq!(p.dangling_images.len(), 1);
        assert_eq!(p.dangling_images[0].name, "0000aaaabbbb");
        assert_eq!(p.unused_images.len(), 1);
        assert_eq!(p.unused_images[0].name, "redis:7");
        assert_eq!(p.unused_networks.len(), 1);
        assert_eq!(p.unused_networks[0].name, "old_net");
        assert_eq!(p.unused_volumes.len(), 2);
        assert_eq!(p.unused_volumes[0].note.as_deref(), Some("anonymous"));
        assert_eq!(p.disk.len(), 1);
        // Nothing to clean.
        let p = parse_cleanup("@df\n@stopped\n@images\n@used\n@nets\n@netused\n@vols\n@end\n");
        assert_eq!(p, DockerCleanupPlan::default());
    }

    #[test]
    fn info_reads_daemon_counts_and_compose() {
        let out = r#"@info
{"ID":"abc","Containers":3,"ContainersRunning":1,"ContainersPaused":0,"ContainersStopped":2,"Images":5,"Driver":"overlay2","DockerRootDir":"/var/lib/docker","KernelVersion":"6.8.0-45-generic","OperatingSystem":"Ubuntu 24.04.1 LTS","Architecture":"x86_64","NCPU":8,"MemTotal":16663285760,"ServerVersion":"27.3.1","Warnings":["WARNING: No swap limit support"]}
@version
{"Client":{"Version":"27.3.1","ApiVersion":"1.47"},"Server":{"Version":"27.3.1"}}
@compose
v2.29.7
@end
"#;
        let i = parse_info(out);
        assert_eq!(i.server_version, "27.3.1");
        assert_eq!(i.client_version, "27.3.1");
        assert_eq!(i.compose_version.as_deref(), Some("2.29.7"));
        assert_eq!(i.running, 1);
        assert_eq!(i.cpus, Some(8));
        assert_eq!(i.mem_total, Some(16_663_285_760));
        assert_eq!(i.warnings.len(), 1);
        // No compose plugin: `docker: 'compose' is not a docker command.`
        let i = parse_info(
            "@info\n{\"ServerVersion\":\"20.10.24\"}\n@version\n@compose\ndocker: 'compose' is not a docker command.\n@end\n",
        );
        assert_eq!(i.compose_version, None);
        assert_eq!(i.server_version, "20.10.24");
    }
}
