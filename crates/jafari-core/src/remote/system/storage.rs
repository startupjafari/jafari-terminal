//! Storage Manager and Disk Analyzer (ТЗ §13), agentless.
//!
//! - **Overview** (`storage.overview`, polled while open): block devices
//!   from `lsblk -P` (or `/proc/partitions` where there is no lsblk —
//!   busybox), file systems from `df -P` with inodes from `df -P -i` and
//!   types and options from `/proc/self/mounts`, I/O counters from
//!   `/proc/diskstats` (the UI turns two polls into read/write rates).
//!   `df` runs under `timeout` when there is one: a dead NFS mount must not
//!   hang the poll.
//! - **Disk Analyzer**, only on request and cancellable (the engine's
//!   operation queue): `du` of one directory (its direct children, files
//!   too, one file system), and `find` scans for the biggest files, old
//!   logs, temporary files and archives, plus `docker system df`.
//! - Nothing is deleted on its own: removing found files is an explicit,
//!   confirmed, destructive action that refuses system directories.

use std::collections::HashMap;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{ActionOutcome, SudoChoice, act, clip, parse_human_size, read};
use crate::remote::metrics::{DiskIo, is_whole_disk, parse_diskstats, section, sections};
use crate::remote::ops::now_ms;
use crate::remote::registry::{CommandDef, Danger};
use crate::remote::shell::{Cmd, Script, check_abs_path};
use crate::{Core, CoreError, CoreResult};

// ---- registry -------------------------------------------------------------------

pub static STORAGE_OVERVIEW: CommandDef =
    CommandDef::read("storage.overview", "Диски и файловые системы")
        .with_timeout(Duration::from_secs(20))
        .with_limit(2 * 1024 * 1024)
        .polled();
pub static STORAGE_USAGE: CommandDef =
    CommandDef::read("storage.usage", "Анализ занятого места в папке")
        .with_timeout(Duration::from_secs(600))
        .with_limit(16 * 1024 * 1024);
pub static STORAGE_SCAN: CommandDef =
    CommandDef::read("storage.scan", "Поиск больших и ненужных файлов")
        .with_timeout(Duration::from_secs(600))
        .with_limit(4 * 1024 * 1024);
pub static STORAGE_DOCKER: CommandDef = CommandDef::read("storage.docker", "Место, занятое Docker")
    .with_timeout(Duration::from_secs(60))
    .with_limit(256 * 1024);
pub static STORAGE_REMOVE: CommandDef = CommandDef::action(
    "storage.remove_files",
    "Удалить выбранные файлы (без восстановления)",
    Danger::Destructive,
)
.with_timeout(Duration::from_secs(300));

// ---- types ----------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "StorageBlockSource")]
pub enum BlockSource {
    /// `lsblk`: types, file systems, labels, models, the tree.
    Lsblk,
    /// `/proc/partitions` only: names and sizes.
    Partitions,
    None,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "StorageBlockDevice")]
pub struct BlockDevice {
    pub name: String,
    /// The kernel's name of the parent (a partition's disk, an LV's PV).
    pub parent: Option<String>,
    /// `disk`, `part`, `lvm`, `crypt`, `raid1`, `rom`, `loop` …
    pub kind: String,
    #[ts(type = "number")]
    pub size: u64,
    pub fstype: Option<String>,
    pub mountpoint: Option<String>,
    pub label: Option<String>,
    pub uuid: Option<String>,
    pub model: Option<String>,
    /// Spinning disk (`ROTA`); null when unknown.
    pub rotational: Option<bool>,
    pub read_only: bool,
    /// `sata`, `nvme`, `usb` …
    pub transport: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "StorageFilesystem")]
pub struct Filesystem {
    pub source: String,
    pub mount: String,
    pub fstype: Option<String>,
    pub read_only: bool,
    /// Bytes.
    #[ts(type = "number")]
    pub size: u64,
    #[ts(type = "number")]
    pub used: u64,
    #[ts(type = "number")]
    pub avail: u64,
    pub pct: Option<u32>,
    #[ts(type = "number | null")]
    pub inodes: Option<u64>,
    #[ts(type = "number | null")]
    pub inodes_used: Option<u64>,
    #[ts(type = "number | null")]
    pub inodes_free: Option<u64>,
    pub inodes_pct: Option<u32>,
    /// Kernel or memory file systems (tmpfs, proc, cgroup, squashfs …):
    /// listed, hidden by default.
    pub pseudo: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct StorageOverview {
    #[ts(type = "number")]
    pub at: i64,
    pub uptime_secs: Option<f64>,
    pub block_source: BlockSource,
    pub devices: Vec<BlockDevice>,
    pub filesystems: Vec<Filesystem>,
    /// Cumulative counters per disk and partition (no ram/loop devices).
    pub io: Vec<DiskIo>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "StorageUsageEntry")]
pub struct UsageEntry {
    pub name: String,
    pub path: String,
    #[ts(type = "number")]
    pub bytes: u64,
    pub dir: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "StorageDirUsage")]
pub struct DirUsage {
    pub path: String,
    /// The folder with everything in it (on its file system).
    #[ts(type = "number")]
    pub total_bytes: u64,
    /// Children, biggest first (at most [`MAX_ENTRIES`]).
    pub entries: Vec<UsageEntry>,
    pub entries_total: u32,
    /// Folders `du` could not read: the sizes are lower bounds.
    pub denied: u32,
    /// The output was cut at the engine's limit.
    pub truncated: bool,
    #[ts(type = "number")]
    pub at: i64,
    pub duration_ms: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "StorageScanKind")]
pub enum ScanKind {
    /// Files over `min_mb` under the path.
    LargeFiles,
    /// Rotated or 30+ days old files in `/var/log`.
    OldLogs,
    /// Files in `/tmp` and `/var/tmp` not changed for 7+ days.
    TempFiles,
    /// Archives under the path not changed for 30+ days.
    Archives,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "StorageFoundFile")]
pub struct FoundFile {
    pub path: String,
    #[ts(type = "number")]
    pub bytes: u64,
    /// Seconds since the epoch.
    #[ts(type = "number")]
    pub modified: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "StorageScanResult")]
pub struct ScanResult {
    pub kind: ScanKind,
    /// Where it looked.
    pub roots: Vec<String>,
    /// Biggest first, at most [`MAX_FOUND`].
    pub files: Vec<FoundFile>,
    /// Every match, not only the ones listed.
    pub count: u32,
    #[ts(type = "number")]
    pub total_bytes: u64,
    pub denied: u32,
    #[ts(type = "number")]
    pub at: i64,
    pub duration_ms: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "StorageDockerUsage")]
pub struct DockerUsage {
    /// `Images`, `Containers`, `Local Volumes`, `Build Cache`.
    pub kind: String,
    pub total: u32,
    pub active: u32,
    #[ts(type = "number")]
    pub size: u64,
    #[ts(type = "number")]
    pub reclaimable: u64,
}

pub const MAX_ENTRIES: usize = 1000;
pub const MAX_FOUND: usize = 500;
/// Files one removal may name.
pub const MAX_REMOVE: usize = 500;

// ---- scripts --------------------------------------------------------------------

pub fn overview_script() -> Script {
    Script::new().raw(
        "PATH=\"$PATH:/sbin:/usr/sbin\"; T=; command -v timeout >/dev/null 2>&1 && T=\"timeout 10\"; \
         echo @uptime; cat /proc/uptime 2>/dev/null; \
         echo @lsblk; lsblk -P -b -o NAME,KNAME,PKNAME,TYPE,SIZE,FSTYPE,MOUNTPOINT,LABEL,UUID,MODEL,ROTA,RO,TRAN 2>/dev/null \
           || lsblk -P -b -o NAME,KNAME,TYPE,SIZE,FSTYPE,MOUNTPOINT,LABEL,UUID,MODEL,ROTA,RO 2>/dev/null; \
         echo @partitions; cat /proc/partitions 2>/dev/null; \
         echo @mounts; cat /proc/self/mounts 2>/dev/null; \
         echo @df; $T df -P -k 2>/dev/null; \
         echo @dfi; $T df -P -i 2>/dev/null; \
         echo @diskstats; cat /proc/diskstats 2>/dev/null; \
         echo @end",
    )
}

/// `/a/b/` → `/a/b`; `/` stays.
fn normalize(path: &str) -> String {
    let t = path.trim_end_matches('/');
    if t.is_empty() {
        "/".into()
    } else {
        t.to_owned()
    }
}

/// An absolute path without `.`/`..` steps (what the UI shows and the
/// removal guard compares must be what the server resolves).
fn check_clean_path(field: &str, path: &str) -> CoreResult<()> {
    check_abs_path(field, path)?;
    if path.split('/').any(|s| s == "." || s == "..") {
        return Err(CoreError::invalid(field, "must not contain . or .. steps"));
    }
    Ok(())
}

pub fn usage_script(path: &str) -> CoreResult<Script> {
    check_clean_path("path", path)?;
    let path = normalize(path);
    // `du -s` of the folder, then of each entry in it: GNU's `-a -d 1` is
    // refused by BSD du (macOS, FreeBSD), where -a, -s and -d exclude each other.
    Ok(Script::new()
        .raw("echo @du;")
        .cmd(
            Cmd::new("du")
                .flag("-x")
                .flag("-k")
                .flag("-s")
                .operand(&path)?,
        )
        .raw(";")
        .cmd(
            Cmd::new("find")
                .operand(&path)?
                .flag("-xdev")
                .flag("-mindepth")
                .flag("1")
                .flag("-maxdepth")
                .flag("1"),
        )
        .raw("-exec du -x -k -s '{}' +; echo @dirs;")
        .cmd(
            Cmd::new("find")
                .operand(&path)?
                .flag("-xdev")
                .flag("-mindepth")
                .flag("1")
                .flag("-maxdepth")
                .flag("1")
                .flag("-type")
                .flag("d"),
        )
        .raw("2>/dev/null; echo @end"))
}

/// GNU and busybox `stat -c '%s %Y %n'`; BSD (macOS, FreeBSD) has `-f`
/// with its own letters for the same size, mtime and name.
const STAT_FORMAT: &str = "echo @found; if stat -c %s / >/dev/null 2>&1; \
    then sf=-c; sfmt='%s %Y %n'; else sf=-f; sfmt='%z %m %N'; fi;";

/// Size, mtime and path of each match; the biggest [`MAX_FOUND`] listed,
/// all of them counted. `sort`/`awk` are POSIX and in busybox.
const FOUND_TAIL: &str = "-exec stat \"$sf\" \"$sfmt\" '{}' + | sort -rn \
    | awk 'NR <= 500 { print } { n++; s += $1 } END { print \"@total\"; printf \"%d %.0f\\n\", n, s }'; \
    echo @end";

pub fn scan_script(kind: ScanKind, path: Option<&str>, min_mb: Option<u32>) -> CoreResult<Script> {
    let script = Script::new().raw(STAT_FORMAT);
    Ok(match kind {
        ScanKind::LargeFiles => {
            let path = path.ok_or_else(|| CoreError::invalid("path", "is required"))?;
            check_clean_path("path", path)?;
            let mb = min_mb.unwrap_or(100);
            if !(1..=1_000_000).contains(&mb) {
                return Err(CoreError::invalid("minMb", "from 1 to 1000000"));
            }
            script
                .cmd(
                    Cmd::new("find")
                        .operand(normalize(path))?
                        .flag("-xdev")
                        .flag("-type")
                        .flag("f")
                        .flag("-size")
                        .arg(format!("+{}k", u64::from(mb) * 1024))?,
                )
                .raw(FOUND_TAIL)
        }
        ScanKind::OldLogs => script
            .raw(
                "find /var/log -xdev -type f \\( -name '*.gz' -o -name '*.xz' -o -name '*.bz2' \
                 -o -name '*.zst' -o -name '*.old' -o -name '*.[0-9]' -o -name '*.[0-9].log' \
                 -o -mtime +30 \\)",
            )
            .raw(FOUND_TAIL),
        ScanKind::TempFiles => script
            .raw("find /tmp /var/tmp -xdev -type f -mtime +7")
            .raw(FOUND_TAIL),
        ScanKind::Archives => {
            let path = path.ok_or_else(|| CoreError::invalid("path", "is required"))?;
            check_clean_path("path", path)?;
            script
                .cmd(Cmd::new("find").operand(normalize(path))?.flag("-xdev"))
                .raw(
                    "-type f \\( -name '*.tar' -o -name '*.tar.gz' -o -name '*.tgz' -o -name '*.zip' \
                     -o -name '*.tar.xz' -o -name '*.txz' -o -name '*.tar.bz2' -o -name '*.tbz2' \
                     -o -name '*.tar.zst' -o -name '*.7z' -o -name '*.rar' \\) -mtime +30",
                )
                .raw(FOUND_TAIL)
        }
    })
}

pub fn docker_script() -> Script {
    Script::new().raw("docker system df --format '{{json .}}' 2>&1")
}

/// Directories found files are never removed from (ТЗ §13 «не удалять
/// системные файлы»): the OS, boot, kernel interfaces, package and service
/// state (Docker's data is cleaned with Docker, not `rm`).
const PROTECTED: &[&str] = &[
    "/bin",
    "/boot",
    "/dev",
    "/etc",
    "/lib",
    "/lib32",
    "/lib64",
    "/libx32",
    "/proc",
    "/run",
    "/sbin",
    "/sys",
    "/usr",
    "/var/lib",
    "/var/cache/apt",
    "/snap",
];

pub fn is_protected(path: &str) -> bool {
    path == "/"
        || PROTECTED
            .iter()
            .any(|p| path == *p || path.strip_prefix(p).is_some_and(|r| r.starts_with('/')))
}

pub fn remove_script(paths: &[String]) -> CoreResult<Script> {
    if paths.is_empty() || paths.len() > MAX_REMOVE {
        return Err(CoreError::invalid("paths", "1 to 500 files"));
    }
    // `rm -f` without `-r`: files only, a directory is refused by rm itself.
    let mut cmd = Cmd::new("rm").flag("-f").flag("--");
    for p in paths {
        check_clean_path("paths", p)?;
        if is_protected(p) {
            return Err(CoreError::domain(
                "storage.protected",
                format!("{p}: system files are not removed from here"),
            ));
        }
        cmd = cmd.operand(p)?;
    }
    Ok(Script::new().cmd(cmd).raw("2>&1"))
}

// ---- parsing --------------------------------------------------------------------

/// `KEY="value"` pairs of `lsblk -P`; values escape unsafe bytes as `\xNN`.
fn pairs(line: &str) -> HashMap<&str, String> {
    let mut out = HashMap::new();
    let mut rest = line.trim();
    while let Some(eq) = rest.find("=\"") {
        let key = rest[..eq].trim();
        let after = &rest[eq + 2..];
        let Some(end) = after.find('"') else { break };
        out.insert(key, unescape_hex(&after[..end]));
        rest = &after[end + 1..];
    }
    out
}

fn unescape_hex(v: &str) -> String {
    let b = v.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\'
            && i + 4 <= b.len()
            && b[i + 1] == b'x'
            && b[i + 2].is_ascii_hexdigit()
            && b[i + 3].is_ascii_hexdigit()
            && let Ok(n) = u8::from_str_radix(&v[i + 2..i + 4], 16)
        {
            out.push(n);
            i += 4;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// `/proc/mounts` escapes space, tab, newline and backslash as `\ooo`.
pub(crate) fn unescape_octal(v: &str) -> String {
    let b = v.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\'
            && i + 4 <= b.len()
            && b[i + 1..i + 4].iter().all(|c| (b'0'..=b'7').contains(c))
            && let Ok(n) = u8::from_str_radix(&v[i + 1..i + 4], 8)
        {
            out.push(n);
            i += 4;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn opt(v: Option<&String>) -> Option<String> {
    v.map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn parse_lsblk(lines: &[&str]) -> Vec<BlockDevice> {
    let mut out = Vec::new();
    for line in lines {
        let p = pairs(line);
        let Some(name) = opt(p.get("KNAME")).or_else(|| opt(p.get("NAME"))) else {
            continue;
        };
        out.push(BlockDevice {
            name,
            parent: opt(p.get("PKNAME")),
            kind: opt(p.get("TYPE")).unwrap_or_default(),
            size: p
                .get("SIZE")
                .and_then(|v| v.trim().parse().ok())
                .unwrap_or(0),
            fstype: opt(p.get("FSTYPE")),
            mountpoint: opt(p.get("MOUNTPOINT")),
            label: opt(p.get("LABEL")),
            uuid: opt(p.get("UUID")),
            model: opt(p.get("MODEL")),
            rotational: p.get("ROTA").and_then(|v| match v.trim() {
                "1" => Some(true),
                "0" => Some(false),
                _ => None,
            }),
            read_only: p.get("RO").is_some_and(|v| v.trim() == "1"),
            transport: opt(p.get("TRAN")),
        });
    }
    out
}

/// `/proc/partitions`: `major minor #blocks name` (1 KiB blocks).
fn parse_partitions(lines: &[&str]) -> Vec<BlockDevice> {
    let mut out: Vec<BlockDevice> = Vec::new();
    for line in lines {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() != 4 || f[0].parse::<u32>().is_err() {
            continue;
        }
        let name = f[3];
        if skip_device(name) {
            continue;
        }
        let whole = is_whole_disk(name);
        let parent = if whole {
            None
        } else {
            out.iter()
                .filter(|d| d.kind == "disk" && name.starts_with(&d.name))
                .map(|d| d.name.clone())
                .max_by_key(String::len)
        };
        out.push(BlockDevice {
            name: name.to_owned(),
            parent: parent.clone(),
            kind: if whole {
                "disk".into()
            } else if parent.is_some() {
                "part".into()
            } else {
                String::new()
            },
            size: f[2].parse::<u64>().unwrap_or(0).saturating_mul(1024),
            ..BlockDevice::default()
        });
    }
    out
}

/// RAM disks and unused loop devices are noise in every list.
fn skip_device(name: &str) -> bool {
    name.starts_with("ram") || name.starts_with("loop") || name.starts_with("zram")
}

const PSEUDO_FS: &[&str] = &[
    "tmpfs",
    "devtmpfs",
    "proc",
    "sysfs",
    "cgroup",
    "cgroup2",
    "devpts",
    "mqueue",
    "hugetlbfs",
    "debugfs",
    "tracefs",
    "securityfs",
    "pstore",
    "bpf",
    "configfs",
    "fusectl",
    "binfmt_misc",
    "autofs",
    "rpc_pipefs",
    "nsfs",
    "squashfs",
    "ramfs",
    "efivarfs",
    "selinuxfs",
    "rootfs",
    "devfs",
    "fdescfs",
    "overlay",
];

/// An overlay is pseudo except as `/` (a container's root file system).
fn is_pseudo(fstype: Option<&str>, source: &str, mount: &str, size: u64) -> bool {
    match fstype {
        Some("overlay") => mount != "/",
        Some(t) => PSEUDO_FS.contains(&t) || size == 0,
        None => {
            size == 0
                || matches!(
                    source,
                    "tmpfs" | "devtmpfs" | "shm" | "udev" | "none" | "proc"
                )
        }
    }
}

/// One `df -P` row: source, [size, used, avail], percent, mount point.
type DfRow<'a> = (&'a str, [Option<u64>; 3], Option<u32>, &'a str);

/// `df -P` rows: the first five columns, then the mount point (which may
/// hold spaces). Numbers that are not numbers (`-`, negative on 9p) → None.
fn df_rows<'a>(lines: &[&'a str]) -> Vec<DfRow<'a>> {
    let mut out = Vec::new();
    for line in lines.iter().skip(1) {
        let mut rest = line.trim_start();
        let mut f = Vec::with_capacity(5);
        for _ in 0..5 {
            let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
            f.push(&rest[..end]);
            rest = rest[end..].trim_start();
        }
        if f.len() < 5 || rest.is_empty() || !rest.starts_with('/') {
            continue;
        }
        let n = |v: &str| v.parse::<u64>().ok();
        out.push((
            f[0],
            [n(f[1]), n(f[2]), n(f[3])],
            f[4].trim_end_matches('%').parse::<u32>().ok(),
            rest,
        ));
    }
    out
}

pub fn parse_overview(output: &str, at: i64) -> StorageOverview {
    let all = sections(output);
    let mut devices = parse_lsblk(section(&all, "lsblk"));
    let block_source = if !devices.is_empty() {
        devices.retain(|d| !skip_device(&d.name) || d.mountpoint.is_some());
        BlockSource::Lsblk
    } else {
        devices = parse_partitions(section(&all, "partitions"));
        if devices.is_empty() {
            BlockSource::None
        } else {
            BlockSource::Partitions
        }
    };

    // Mount table: the last mount on a point is the one in effect.
    let mut mounts: HashMap<String, (String, bool)> = HashMap::new();
    for line in section(&all, "mounts") {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 4 {
            continue;
        }
        let ro = f[3].split(',').any(|o| o == "ro");
        mounts.insert(unescape_octal(f[1]), (f[2].to_owned(), ro));
    }

    let inodes: HashMap<&str, ([Option<u64>; 3], Option<u32>)> = df_rows(section(&all, "dfi"))
        .into_iter()
        .map(|(_, n, pct, mount)| (mount, (n, pct)))
        .collect();

    let mut filesystems: Vec<Filesystem> = Vec::new();
    for (source, n, pct, mount) in df_rows(section(&all, "df")) {
        let (fstype, read_only) = mounts
            .get(mount)
            .map(|(t, ro)| (Some(t.clone()), *ro))
            .unwrap_or((None, false));
        let size = n[0].unwrap_or(0).saturating_mul(1024);
        let (inode_n, inode_pct) = inodes.get(mount).copied().unwrap_or(([None; 3], None));
        let fs = Filesystem {
            source: unescape_octal(source),
            mount: mount.to_owned(),
            pseudo: is_pseudo(fstype.as_deref(), source, mount, size),
            fstype,
            read_only,
            size,
            used: n[1].unwrap_or(0).saturating_mul(1024),
            avail: n[2].unwrap_or(0).saturating_mul(1024),
            pct,
            // 9p and other "no inodes" file systems print nonsense: drop it.
            inodes: inode_n[0].filter(|v| *v > 0 && inode_n[1].is_some()),
            inodes_used: inode_n[1].filter(|_| inode_n[0].is_some_and(|v| v > 0)),
            inodes_free: inode_n[2].filter(|_| inode_n[1].is_some()),
            inodes_pct: inode_pct.filter(|_| inode_n[1].is_some()),
        };
        // df lists a point twice when mounted twice: keep the last.
        if let Some(i) = filesystems.iter().position(|x| x.mount == fs.mount) {
            filesystems[i] = fs;
        } else {
            filesystems.push(fs);
        }
    }

    StorageOverview {
        at,
        uptime_secs: section(&all, "uptime")
            .first()
            .and_then(|l| l.split_whitespace().next())
            .and_then(|v| v.parse().ok()),
        block_source,
        devices,
        filesystems,
        io: parse_diskstats(section(&all, "diskstats"), |n| !skip_device(n), 256),
    }
}

/// Lines of stderr that read like a refusal to read something.
fn denied_lines(stderr: &str) -> u32 {
    let n = stderr
        .lines()
        .filter(|l| l.contains("Permission denied") || l.contains("Operation not permitted"))
        .count();
    u32::try_from(n).unwrap_or(u32::MAX)
}

pub fn parse_usage(path: &str, stdout: &str, stderr: &str, truncated: bool, at: i64) -> DirUsage {
    let path = normalize(path);
    let all = sections(stdout);
    let dirs: std::collections::HashSet<&str> = section(&all, "dirs").iter().copied().collect();
    let mut total = None;
    let mut entries = Vec::new();
    for line in section(&all, "du") {
        let Some((kb, p)) = line.split_once('\t') else {
            continue;
        };
        let Ok(kb) = kb.trim().parse::<u64>() else {
            continue;
        };
        let bytes = kb.saturating_mul(1024);
        if p == path {
            total = Some(bytes);
            continue;
        }
        let prefix_ok = if path == "/" {
            p.starts_with('/')
        } else {
            p.strip_prefix(&path).is_some_and(|r| r.starts_with('/'))
        };
        if !prefix_ok {
            continue;
        }
        let name = p.rsplit('/').next().unwrap_or(p);
        if name.is_empty() {
            continue;
        }
        entries.push(UsageEntry {
            name: name.to_owned(),
            path: p.to_owned(),
            bytes,
            dir: dirs.contains(p),
        });
    }
    entries.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.name.cmp(&b.name)));
    let entries_total = u32::try_from(entries.len()).unwrap_or(u32::MAX);
    entries.truncate(MAX_ENTRIES);
    DirUsage {
        total_bytes: total.unwrap_or_else(|| entries.iter().map(|e| e.bytes).sum()),
        path,
        entries,
        entries_total,
        denied: denied_lines(stderr),
        truncated,
        at,
        duration_ms: 0,
    }
}

pub fn parse_scan(
    kind: ScanKind,
    roots: Vec<String>,
    stdout: &str,
    stderr: &str,
    at: i64,
) -> ScanResult {
    let all = sections(stdout);
    let mut r = ScanResult {
        kind,
        roots,
        files: Vec::new(),
        count: 0,
        total_bytes: 0,
        denied: denied_lines(stderr),
        at,
        duration_ms: 0,
    };
    for line in section(&all, "found") {
        let mut f = line.splitn(3, ' ');
        let (Some(size), Some(mtime), Some(path)) = (f.next(), f.next(), f.next()) else {
            continue;
        };
        let (Ok(bytes), Ok(modified)) = (size.parse::<u64>(), mtime.parse::<i64>()) else {
            continue;
        };
        if r.files.len() < MAX_FOUND && path.starts_with('/') {
            r.files.push(FoundFile {
                path: path.to_owned(),
                bytes,
                modified,
            });
        }
    }
    if let Some(t) = section(&all, "total").first() {
        let mut f = t.split_whitespace();
        r.count = f.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        r.total_bytes = f.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    }
    if r.count == 0 && !r.files.is_empty() {
        r.count = u32::try_from(r.files.len()).unwrap_or(u32::MAX);
        r.total_bytes = r.files.iter().map(|f| f.bytes).sum();
    }
    r
}

/// `docker system df --format '{{json .}}'`: one JSON object per line.
pub fn parse_docker(output: &str) -> CoreResult<Vec<DockerUsage>> {
    #[derive(Deserialize)]
    #[serde(rename_all = "PascalCase")]
    struct Row {
        #[serde(rename = "Type")]
        kind: String,
        total_count: Option<String>,
        active: Option<String>,
        size: Option<String>,
        reclaimable: Option<String>,
    }
    let mut out = Vec::new();
    for line in output.lines().filter(|l| l.trim_start().starts_with('{')) {
        let Ok(r) = serde_json::from_str::<Row>(line) else {
            continue;
        };
        let num = |v: &Option<String>| {
            v.as_deref()
                .and_then(|s| s.trim().parse().ok())
                .unwrap_or(0)
        };
        out.push(DockerUsage {
            kind: r.kind,
            total: num(&r.total_count),
            active: num(&r.active),
            size: r.size.as_deref().and_then(parse_human_size).unwrap_or(0),
            // `800MB (66%)`.
            reclaimable: r
                .reclaimable
                .as_deref()
                .and_then(|s| s.split_whitespace().next())
                .and_then(parse_human_size)
                .unwrap_or(0),
        });
    }
    if out.is_empty() {
        let msg = clip(output.trim(), 2000);
        return Err(if super::needs_root(&msg) {
            CoreError::domain("storage.docker_denied", msg)
        } else {
            CoreError::domain("storage.docker_failed", msg)
        });
    }
    Ok(out)
}

// ---- Core API -------------------------------------------------------------------

impl Core {
    /// Disks, partitions, file systems with inodes, I/O counters (ТЗ §13).
    pub async fn storage_overview(&self, session_id: &str) -> CoreResult<StorageOverview> {
        let out = read(
            self,
            session_id,
            &STORAGE_OVERVIEW,
            overview_script(),
            SudoChoice::None,
        )
        .await?;
        Ok(parse_overview(&out.stdout, now_ms()))
    }

    /// What takes the place in one folder (its children, one file system).
    pub async fn storage_usage(
        &self,
        session_id: &str,
        path: &str,
        sudo: SudoChoice,
    ) -> CoreResult<DirUsage> {
        let out = read(self, session_id, &STORAGE_USAGE, usage_script(path)?, sudo).await?;
        // No `du` line at all: the folder is missing or unreadable.
        if !out.stdout.lines().any(|l| l.contains('\t')) {
            return Err(CoreError::domain(
                "storage.usage_failed",
                clip(out.stderr.trim(), 2000),
            ));
        }
        let mut u = parse_usage(path, &out.stdout, &out.stderr, out.truncated, now_ms());
        u.duration_ms = out.duration_ms;
        Ok(u)
    }

    pub async fn storage_scan(
        &self,
        session_id: &str,
        kind: ScanKind,
        path: Option<String>,
        min_mb: Option<u32>,
        sudo: SudoChoice,
    ) -> CoreResult<ScanResult> {
        let script = scan_script(kind, path.as_deref(), min_mb)?;
        let roots = match kind {
            ScanKind::OldLogs => vec!["/var/log".to_owned()],
            ScanKind::TempFiles => vec!["/tmp".to_owned(), "/var/tmp".to_owned()],
            _ => path.map(|p| normalize(&p)).into_iter().collect(),
        };
        let out = read(self, session_id, &STORAGE_SCAN, script, sudo).await?;
        let mut r = parse_scan(kind, roots, &out.stdout, &out.stderr, now_ms());
        r.duration_ms = out.duration_ms;
        Ok(r)
    }

    pub async fn storage_docker(
        &self,
        session_id: &str,
        sudo: SudoChoice,
    ) -> CoreResult<Vec<DockerUsage>> {
        let out = read(self, session_id, &STORAGE_DOCKER, docker_script(), sudo).await?;
        parse_docker(&out.stdout)
    }

    pub async fn storage_remove_files(
        &self,
        session_id: &str,
        paths: &[String],
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<ActionOutcome> {
        act(
            self,
            session_id,
            &STORAGE_REMOVE,
            remove_script(paths)?,
            sudo,
            confirmed,
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Ubuntu 24.04 on WSL2 (util-linux 2.39, coreutils 9.4), recorded with
    /// [`overview_script`]: whole virtual disks, 9p Windows drives (`C:\`,
    /// nonsense inodes), a mount point listed twice.
    const UBUNTU_WSL: &str = include_str!("fixtures/storage_ubuntu2404_wsl.txt");
    /// Alpine 3.20 container (busybox df, no lsblk).
    const ALPINE: &str = include_str!("fixtures/storage_alpine320.txt");
    /// Debian 12 container (lsblk without access to /proc/self/mounts of the host).
    const DEBIAN: &str = include_str!("fixtures/storage_debian12.txt");
    /// `du` of /var/log as a user, two folders denied.
    const DU: &str = include_str!("fixtures/storage_du_varlog_ubuntu2404.txt");
    const DU_ERR: &str = include_str!("fixtures/storage_du_varlog_ubuntu2404.stderr.txt");
    /// The old-logs scan as a user (machine id replaced).
    const OLD_LOGS: &str = include_str!("fixtures/storage_scan_oldlogs_ubuntu2404.txt");
    const OLD_LOGS_ERR: &str = include_str!("fixtures/storage_scan_oldlogs_ubuntu2404.stderr.txt");
    /// `docker system df --format '{{json .}}'`, Docker 29.4.
    const DOCKER: &str = include_str!("fixtures/storage_docker_df_29.txt");

    #[test]
    fn overview_from_ubuntu_wsl() {
        let o = parse_overview(UBUNTU_WSL, 3);
        assert_eq!(o.block_source, BlockSource::Lsblk);
        assert_eq!(o.devices.len(), 4);
        let sdd = o.devices.iter().find(|d| d.name == "sdd").unwrap();
        assert_eq!(sdd.kind, "disk");
        assert_eq!(sdd.size, 1_099_511_627_776);
        assert_eq!(sdd.fstype.as_deref(), Some("ext4"));
        assert_eq!(sdd.mountpoint.as_deref(), Some("/mnt/wslg/distro"));
        assert_eq!(sdd.model.as_deref(), Some("Virtual Disk"));
        assert_eq!(sdd.rotational, Some(true));
        assert!(!sdd.read_only);
        assert!(
            o.devices
                .iter()
                .find(|d| d.name == "sda")
                .unwrap()
                .read_only
        );

        let root = o.filesystems.iter().find(|f| f.mount == "/").unwrap();
        assert_eq!(root.source, "/dev/sdd");
        assert_eq!(root.fstype.as_deref(), Some("ext4"));
        assert!(!root.pseudo && !root.read_only);
        assert_eq!(root.size, 1_055_762_868 * 1024);
        assert_eq!(root.pct, Some(32));
        assert_eq!(root.inodes, Some(67_108_864));
        assert_eq!(root.inodes_pct, Some(6));
        // 9p prints nonsense inodes (-999001, "-"): none rather than wrong.
        let c = o.filesystems.iter().find(|f| f.mount == "/mnt/c").unwrap();
        assert_eq!(c.source, "C:\\");
        assert_eq!(c.fstype.as_deref(), Some("9p"));
        assert_eq!(c.inodes, None);
        assert_eq!(c.inodes_pct, None);
        // Read-only from the mount options.
        assert!(
            o.filesystems
                .iter()
                .find(|f| f.mount.starts_with("/usr/src/"))
                .unwrap()
                .read_only
        );
        // tmpfs is pseudo; one entry per mount point.
        assert!(
            o.filesystems
                .iter()
                .find(|f| f.mount == "/run")
                .unwrap()
                .pseudo
        );
        let mut mounts: Vec<_> = o.filesystems.iter().map(|f| &f.mount).collect();
        let n = mounts.len();
        mounts.dedup();
        assert_eq!(mounts.len(), n);
        // I/O: disks only, no ram or loop devices.
        assert!(o.io.iter().any(|d| d.name == "sdd" && d.read_bytes > 0));
        assert!(
            !o.io
                .iter()
                .any(|d| d.name.starts_with("ram") || d.name.starts_with("loop"))
        );
        assert!(o.uptime_secs.unwrap() > 0.0);
    }

    #[test]
    fn overview_from_busybox_and_debian() {
        let a = parse_overview(ALPINE, 0);
        // No lsblk: names and sizes from /proc/partitions.
        assert_eq!(a.block_source, BlockSource::Partitions);
        assert!(a.devices.iter().all(|d| !d.name.starts_with("ram")));
        let sdd = a.devices.iter().find(|d| d.name == "sdd").unwrap();
        assert_eq!(
            (sdd.kind.as_str(), sdd.size),
            ("disk", 1_073_741_824 * 1024)
        );
        let root = a.filesystems.iter().find(|f| f.mount == "/").unwrap();
        assert_eq!(root.fstype.as_deref(), Some("overlay"));
        assert!(!root.pseudo, "a container's root is real space");
        // busybox `df -i` headers differ ("Used Available Capacity"); same columns.
        assert_eq!(root.inodes_used, Some(3_886_801));
        let d = parse_overview(DEBIAN, 0);
        assert_eq!(d.block_source, BlockSource::Lsblk);
        assert_eq!(d.devices[0].model.as_deref(), Some("Virtual Disk"));
        assert!(d.filesystems.iter().any(|f| f.mount == "/etc/hosts"));
    }

    #[test]
    fn partitions_tree_and_escapes() {
        // util-linux `lsblk -P` layout (man lsblk) for a disk with LVM.
        let out = "@lsblk\n\
NAME=\"nvme0n1\" KNAME=\"nvme0n1\" PKNAME=\"\" TYPE=\"disk\" SIZE=\"512110190592\" FSTYPE=\"\" MOUNTPOINT=\"\" LABEL=\"\" UUID=\"\" MODEL=\"Samsung SSD 980\" ROTA=\"0\" RO=\"0\" TRAN=\"nvme\"\n\
NAME=\"nvme0n1p1\" KNAME=\"nvme0n1p1\" PKNAME=\"nvme0n1\" TYPE=\"part\" SIZE=\"1127219200\" FSTYPE=\"vfat\" MOUNTPOINT=\"/boot/efi\" LABEL=\"EFI\\x20System\" UUID=\"A1B2-C3D4\" MODEL=\"\" ROTA=\"0\" RO=\"0\" TRAN=\"nvme\"\n\
NAME=\"vg0-root\" KNAME=\"dm-0\" PKNAME=\"nvme0n1p3\" TYPE=\"lvm\" SIZE=\"107374182400\" FSTYPE=\"ext4\" MOUNTPOINT=\"/\" LABEL=\"\" UUID=\"u\" MODEL=\"\" ROTA=\"0\" RO=\"0\" TRAN=\"\"\n\
@partitions\n@end\n";
        let o = parse_overview(out, 0);
        assert_eq!(o.devices.len(), 3);
        assert_eq!(o.devices[1].parent.as_deref(), Some("nvme0n1"));
        assert_eq!(o.devices[1].label.as_deref(), Some("EFI System"));
        assert_eq!(o.devices[2].name, "dm-0");
        assert_eq!(o.devices[0].transport.as_deref(), Some("nvme"));
        assert_eq!(o.devices[0].rotational, Some(false));
        // /proc/partitions fallback: partitions under their disk.
        let p = parse_overview(
            "@partitions\nmajor minor  #blocks  name\n\n 259 0 500107608 nvme0n1\n 259 1 1100800 nvme0n1p1\n 8 0 976762584 sda\n 8 1 976761560 sda1\n 7 0 4 loop0\n@end\n",
            0,
        );
        assert_eq!(p.block_source, BlockSource::Partitions);
        assert_eq!(p.devices.len(), 4);
        assert_eq!(p.devices[1].parent.as_deref(), Some("nvme0n1"));
        assert_eq!(p.devices[3].parent.as_deref(), Some("sda"));
        assert_eq!(unescape_octal("/mnt/my\\040disk"), "/mnt/my disk");
        assert_eq!(unescape_hex("\\x2d\\xzz\\x"), "-\\xzz\\x");
        // Empty and garbage.
        let e = parse_overview("", 0);
        assert_eq!(e.block_source, BlockSource::None);
        assert!(e.filesystems.is_empty() && e.io.is_empty());
    }

    #[test]
    fn usage_of_var_log() {
        let u = parse_usage("/var/log/", DU, DU_ERR, false, 1);
        assert_eq!(u.path, "/var/log");
        assert_eq!(u.total_bytes, 775_828 * 1024);
        assert_eq!(u.denied, 2);
        let first = &u.entries[0];
        assert_eq!((first.name.as_str(), first.dir), ("journal", true));
        assert_eq!(first.bytes, 761_488 * 1024);
        assert!(u.entries.windows(2).all(|w| w[0].bytes >= w[1].bytes));
        let syslog = u.entries.iter().find(|e| e.name == "syslog").unwrap();
        assert!(!syslog.dir);
        assert_eq!(u.entries_total as usize, u.entries.len());
        assert!(!u.entries.iter().any(|e| e.path == "/var/log"));
    }

    #[test]
    fn usage_of_root_and_odd_output() {
        let out = "@du\n4\t/bin\n100\t/home\n8\t/my dir\n112\t/\n@dirs\n/home\n/my dir\n@end\n";
        let u = parse_usage("/", out, "", true, 0);
        assert_eq!(u.total_bytes, 112 * 1024);
        assert_eq!(u.entries.len(), 3);
        assert_eq!(u.entries[0].name, "home");
        assert!(u.entries.iter().find(|e| e.name == "my dir").unwrap().dir);
        assert!(u.truncated);
        // Cut before the total: the sum of what came.
        let u = parse_usage("/srv", "@du\n10\t/srv/a\n20\t/srv/b\n", "", true, 0);
        assert_eq!(u.total_bytes, 30 * 1024);
    }

    #[test]
    fn old_logs_scan() {
        let r = parse_scan(
            ScanKind::OldLogs,
            vec!["/var/log".into()],
            OLD_LOGS,
            OLD_LOGS_ERR,
            0,
        );
        assert_eq!(r.count, 111);
        assert_eq!(r.total_bytes, 472_023_046);
        assert_eq!(r.files.len(), 111);
        assert_eq!(r.files[0].bytes, 16_777_216);
        assert!(r.files[0].path.ends_with(".journal~"));
        assert_eq!(r.denied, 2);
        // Names with spaces stay whole.
        let r = parse_scan(
            ScanKind::LargeFiles,
            vec!["/srv".into()],
            "@found\n200 1700000000 /srv/a b c.iso\nbad line\n@total\n1 200\n@end\n",
            "",
            0,
        );
        assert_eq!(r.files[0].path, "/srv/a b c.iso");
        assert_eq!(r.count, 1);
    }

    #[test]
    fn docker_usage() {
        let d = parse_docker(DOCKER).unwrap();
        assert_eq!(d.len(), 4);
        assert_eq!(d[0].kind, "Images");
        assert_eq!((d[0].total, d[0].active), (26, 15));
        assert_eq!(d[0].size, 47_150_000_000);
        assert_eq!(d[0].reclaimable, 10_790_000_000);
        assert_eq!(d[1].reclaimable, 122_900);
        assert_eq!(d[3].reclaimable, 23_520_000_000);
        let e = parse_docker(
            "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock\n",
        )
        .unwrap_err();
        assert_eq!(e.code(), "storage.docker_denied");
        assert_eq!(
            parse_docker("").unwrap_err().code(),
            "storage.docker_failed"
        );
    }

    #[test]
    fn scripts_quote_paths_and_validate() {
        let s = usage_script("/srv/my data/").unwrap().body();
        assert!(s.contains("du -x -k -s '/srv/my data' ;"), "{s}");
        assert!(s.contains("-exec du -x -k -s '{}' +"), "{s}");
        assert!(s.contains("find '/srv/my data' -xdev -mindepth 1 -maxdepth 1 -type d"));
        assert!(usage_script("srv").is_err());
        assert!(usage_script("/srv/../etc").is_err());
        let s = scan_script(ScanKind::LargeFiles, Some("/"), Some(250))
            .unwrap()
            .body();
        assert!(s.contains("find / -xdev -type f -size +256000k -exec stat"));
        assert!(scan_script(ScanKind::LargeFiles, None, None).is_err());
        assert!(scan_script(ScanKind::LargeFiles, Some("/"), Some(0)).is_err());
        let s = scan_script(ScanKind::Archives, Some("/home/it's"), None)
            .unwrap()
            .body();
        assert!(s.contains("find '/home/it'\\''s' -xdev -type f"));
        for k in [ScanKind::OldLogs, ScanKind::TempFiles] {
            let b = scan_script(k, None, None).unwrap().body();
            assert!(!b.contains(" rm ") && !b.contains("-delete"));
        }
    }

    /// The scan pipeline against the real find/stat/sort/awk of this machine.
    #[cfg(unix)]
    #[test]
    fn large_files_scan_runs_for_real() {
        use crate::remote::shell::SudoWrap;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap().to_owned();
        std::fs::write(format!("{root}/big one.bin"), vec![0u8; 2 * 1024 * 1024]).unwrap();
        std::fs::write(format!("{root}/small"), b"x").unwrap();
        let s = scan_script(ScanKind::LargeFiles, Some(&root), Some(1)).unwrap();
        let out = std::process::Command::new("sh")
            .arg("-c")
            .arg(s.command_line(SudoWrap::None).unwrap())
            .output()
            .unwrap();
        let r = parse_scan(
            ScanKind::LargeFiles,
            vec![root.clone()],
            &String::from_utf8_lossy(&out.stdout),
            "",
            0,
        );
        assert_eq!(r.count, 1, "{}", String::from_utf8_lossy(&out.stdout));
        assert_eq!(r.files[0].path, format!("{root}/big one.bin"));
        assert_eq!(r.files[0].bytes, 2 * 1024 * 1024);
        let s = usage_script(&root).unwrap();
        let out = std::process::Command::new("sh")
            .arg("-c")
            .arg(s.command_line(SudoWrap::None).unwrap())
            .output()
            .unwrap();
        let u = parse_usage(&root, &String::from_utf8_lossy(&out.stdout), "", false, 0);
        assert_eq!(u.entries.len(), 2);
        assert_eq!(u.entries[0].name, "big one.bin");
    }

    #[test]
    fn removal_refuses_system_files() {
        assert!(remove_script(&["/var/log/syslog.2.gz".into(), "/tmp/a b".into()]).is_ok());
        let s = remove_script(&["/tmp/a b".into()]).unwrap().body();
        assert_eq!(s, "rm -f -- '/tmp/a b' 2>&1");
        for p in [
            "/",
            "/etc/passwd",
            "/usr/bin/ls",
            "/var/lib/docker/x",
            "/boot/vmlinuz",
            "/proc/1",
        ] {
            assert_eq!(
                remove_script(&[p.into()]).unwrap_err().code(),
                "storage.protected",
                "{p}"
            );
        }
        assert!(!is_protected("/etcetera/x"));
        assert!(remove_script(&["/tmp/../etc/passwd".into()]).is_err());
        assert!(remove_script(&["tmp/x".into()]).is_err());
        assert!(remove_script(&[]).is_err());
        assert_eq!(STORAGE_REMOVE.danger, Danger::Destructive);
    }
}
