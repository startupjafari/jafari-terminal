//! Server Overview data (ТЗ §4), agentless: two read-only scripts run over
//! the engine and parsed here.
//!
//! - [`sample_script`] — counters polled every few seconds while the Overview
//!   is open: CPU (total and per core), load and process counts, memory and
//!   swap, disk I/O of whole disks, network per interface, the busiest
//!   processes. Counters are cumulative; the UI turns two samples into rates.
//! - [`inventory_script`] — what changes slowly, asked about twice a minute:
//!   mounted file systems, logged-in users, systemd service counts (with the
//!   failed units), Docker container counts.
//!
//! Every section is optional: a host without `/proc`, `who`, systemd or
//! Docker gives fewer numbers, never an error. Fixed text only — nothing from
//! the UI, a profile or the server is part of a script.

use serde::Serialize;
use ts_rs::TS;

use super::shell::Script;

/// Most processes the sample lists.
pub const TOP_PROCESSES: usize = 15;
/// Most failed units the inventory names.
pub const MAX_FAILED_UNITS: usize = 20;
/// Most mounts, users and interfaces kept (a host with hundreds of
/// container mounts or veth pairs).
const MAX_ITEMS: usize = 64;

pub fn sample_script() -> Script {
    Script::new().raw(
        "echo @stat; grep '^cpu' /proc/stat 2>/dev/null; \
         echo @load; cat /proc/loadavg 2>/dev/null; \
         echo @uptime; cat /proc/uptime 2>/dev/null; \
         echo @mem; grep -E '^(MemTotal|MemFree|MemAvailable|Buffers|Cached|SwapTotal|SwapFree):' /proc/meminfo 2>/dev/null; \
         echo @diskio; cat /proc/diskstats 2>/dev/null; \
         echo @net; cat /proc/net/dev 2>/dev/null; \
         echo @ps; { ps -eo pid,user,pcpu,pmem,rss,etime,args --sort=-pcpu 2>/dev/null \
           || ps -o pid,user,rss,etime,args 2>/dev/null; } | head -n 16; \
         echo @end",
    )
}

pub fn inventory_script() -> Script {
    Script::new().raw(
        "echo @df; df -Pkl 2>/dev/null || df -Pk 2>/dev/null; \
         echo @who; who 2>/dev/null; \
         echo @services; [ -d /run/systemd/system ] && echo @systemd \
           && systemctl list-units --type=service --all --no-legend --plain --no-pager 2>/dev/null; \
         echo @docker; command -v docker >/dev/null 2>&1 && echo @dockercli \
           && docker ps -a --format '{{.State}}' 2>/dev/null && echo @dockerok; \
         echo @end",
    )
}

// ---- types ------------------------------------------------------------------------

/// Jiffies of one CPU (or all of them): busy + idle = total.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct CpuTimes {
    #[ts(type = "number")]
    pub idle: u64,
    #[ts(type = "number")]
    pub total: u64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MemInfo {
    /// Bytes.
    #[ts(type = "number")]
    pub total: u64,
    #[ts(type = "number")]
    pub available: u64,
    #[ts(type = "number")]
    pub swap_total: u64,
    #[ts(type = "number")]
    pub swap_free: u64,
}

/// Cumulative bytes read and written by a whole disk, and the time it was busy.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DiskIo {
    pub name: String,
    #[ts(type = "number")]
    pub read_bytes: u64,
    #[ts(type = "number")]
    pub written_bytes: u64,
    #[ts(type = "number")]
    pub busy_ms: u64,
}

/// Cumulative bytes of one interface. `virtual` ones (bridges, veth,
/// tunnels of container networks) carry traffic counted again on a real one.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct NetIo {
    pub name: String,
    #[ts(type = "number")]
    pub rx: u64,
    #[ts(type = "number")]
    pub tx: u64,
    pub r#virtual: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProcessInfo {
    pub pid: u32,
    pub user: String,
    /// Percent of one CPU (procps); null where `ps` cannot tell (busybox).
    pub cpu: Option<f64>,
    pub mem: Option<f64>,
    #[ts(type = "number | null")]
    pub rss_kb: Option<u64>,
    /// As `ps` prints it (`1-02:03:04`).
    pub elapsed: Option<String>,
    pub command: String,
}

/// One poll of the Overview.
#[derive(Clone, Debug, Default, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct MetricsSample {
    /// When the output arrived, ms since the epoch.
    #[ts(type = "number")]
    pub at: i64,
    pub cpu: Option<CpuTimes>,
    /// Per core, in `/proc/stat` order.
    pub cores: Vec<CpuTimes>,
    pub load: Option<[f64; 3]>,
    pub procs_running: Option<u32>,
    pub procs_total: Option<u32>,
    pub uptime_secs: Option<f64>,
    pub mem: Option<MemInfo>,
    pub disks: Vec<DiskIo>,
    pub net: Vec<NetIo>,
    pub top: Vec<ProcessInfo>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Mount {
    pub source: String,
    pub mount: String,
    /// Bytes.
    #[ts(type = "number")]
    pub size: u64,
    #[ts(type = "number")]
    pub used: u64,
    #[ts(type = "number")]
    pub avail: u64,
    /// df's own Capacity, percent.
    pub pct: u8,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct LoginUser {
    pub name: String,
    pub tty: String,
    /// The rest of the `who` line: login time and, in brackets, the host.
    pub since: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ServiceCounts {
    pub total: u32,
    pub running: u32,
    pub failed: u32,
    /// Names of failed units (at most [`MAX_FAILED_UNITS`]).
    pub failed_units: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ContainerCounts {
    pub total: u32,
    pub running: u32,
}

/// What changes slowly.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ServerInventory {
    #[ts(type = "number")]
    pub at: i64,
    pub mounts: Vec<Mount>,
    pub users: Vec<LoginUser>,
    /// Null without systemd.
    pub services: Option<ServiceCounts>,
    /// Null without a usable Docker (no CLI, or no access to the daemon).
    pub containers: Option<ContainerCounts>,
}

// ---- parsing ----------------------------------------------------------------------

/// `@marker` sections in order; lines before the first marker are dropped.
/// Shared with the other agentless collectors (`remote::system`).
pub(crate) fn sections(output: &str) -> Vec<(&str, Vec<&str>)> {
    let mut out: Vec<(&str, Vec<&str>)> = Vec::new();
    for line in output.lines() {
        let trimmed = line.trim_end();
        if let Some(name) = trimmed.strip_prefix('@')
            && !name.is_empty()
            && name.chars().all(|c| c.is_ascii_lowercase())
        {
            out.push((name, Vec::new()));
        } else if let Some((_, lines)) = out.last_mut() {
            lines.push(trimmed);
        }
    }
    out
}

pub(crate) fn section<'a>(all: &'a [(&str, Vec<&'a str>)], name: &str) -> &'a [&'a str] {
    all.iter()
        .find(|(n, _)| *n == name)
        .map(|(_, l)| l.as_slice())
        .unwrap_or(&[])
}

pub(crate) fn has(all: &[(&str, Vec<&str>)], name: &str) -> bool {
    all.iter().any(|(n, _)| *n == name)
}

fn cpu_times(fields: &[&str]) -> Option<CpuTimes> {
    let nums: Vec<u64> = fields.iter().filter_map(|f| f.parse().ok()).collect();
    if nums.len() < 4 {
        return None;
    }
    // user nice system idle iowait irq softirq steal (guest is inside user).
    let idle = nums[3] + nums.get(4).copied().unwrap_or(0);
    let total = nums.iter().take(8).sum();
    Some(CpuTimes { idle, total })
}

/// Whole disks only: their partitions, device-mapper and md devices count
/// the same sectors again.
pub(crate) fn is_whole_disk(name: &str) -> bool {
    let tail_digits = |rest: &str| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit());
    let letters = |rest: &str| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_lowercase());
    for p in ["sd", "vd", "hd", "xvd"] {
        if let Some(rest) = name.strip_prefix(p) {
            return letters(rest);
        }
    }
    if let Some(rest) = name.strip_prefix("nvme") {
        // nvme0n1, not nvme0n1p1.
        return rest
            .split_once('n')
            .is_some_and(|(a, b)| tail_digits(a) && tail_digits(b));
    }
    if let Some(rest) = name.strip_prefix("mmcblk") {
        return tail_digits(rest);
    }
    false
}

/// Interfaces whose traffic is counted again on a real one.
fn is_virtual_iface(name: &str) -> bool {
    [
        "veth", "docker", "br-", "virbr", "cni", "flannel", "cali", "vxlan", "tunl", "kube-",
    ]
    .iter()
    .any(|p| name.starts_with(p))
}

pub fn parse_sample(output: &str, at: i64) -> MetricsSample {
    let all = sections(output);
    let mut s = MetricsSample {
        at,
        ..MetricsSample::default()
    };
    for line in section(&all, "stat") {
        let mut it = line.split_whitespace();
        match it.next() {
            Some("cpu") => s.cpu = cpu_times(&it.collect::<Vec<_>>()),
            Some(name) if name.starts_with("cpu") => {
                if let Some(t) = cpu_times(&it.collect::<Vec<_>>())
                    && s.cores.len() < 1024
                {
                    s.cores.push(t);
                }
            }
            _ => {}
        }
    }
    if let Some(line) = section(&all, "load").first() {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() >= 3
            && let (Ok(a), Ok(b), Ok(c)) = (f[0].parse(), f[1].parse(), f[2].parse())
        {
            s.load = Some([a, b, c]);
        }
        if let Some((r, t)) = f.get(3).and_then(|x| x.split_once('/')) {
            s.procs_running = r.parse().ok();
            s.procs_total = t.parse().ok();
        }
    }
    s.uptime_secs = section(&all, "uptime")
        .first()
        .and_then(|l| l.split_whitespace().next())
        .and_then(|v| v.parse().ok());
    s.mem = parse_mem(section(&all, "mem"));
    s.disks = parse_diskstats(section(&all, "diskio"), is_whole_disk, MAX_ITEMS);
    for line in section(&all, "net") {
        let Some((name, rest)) = line.split_once(':') else {
            continue;
        };
        let name = name.trim();
        let f: Vec<u64> = rest
            .split_whitespace()
            .filter_map(|v| v.parse().ok())
            .collect();
        if name == "lo" || f.len() < 9 || s.net.len() >= MAX_ITEMS {
            continue;
        }
        s.net.push(NetIo {
            name: name.to_owned(),
            rx: f[0],
            tx: f[8],
            r#virtual: is_virtual_iface(name),
        });
    }
    s.top = parse_ps(section(&all, "ps"));
    s
}

pub(crate) fn parse_mem(lines: &[&str]) -> Option<MemInfo> {
    let mut kb = std::collections::HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':')
            && let Some(n) = v
                .split_whitespace()
                .next()
                .and_then(|n| n.parse::<u64>().ok())
        {
            kb.insert(k.trim(), n * 1024);
        }
    }
    let total = *kb.get("MemTotal")?;
    let available = kb.get("MemAvailable").copied().unwrap_or_else(|| {
        // Kernels before 3.14: the classic estimate.
        kb.get("MemFree").copied().unwrap_or(0)
            + kb.get("Buffers").copied().unwrap_or(0)
            + kb.get("Cached").copied().unwrap_or(0)
    });
    Some(MemInfo {
        total,
        available: available.min(total),
        swap_total: kb.get("SwapTotal").copied().unwrap_or(0),
        swap_free: kb.get("SwapFree").copied().unwrap_or(0),
    })
}

/// `/proc/diskstats` lines of the devices `keep` accepts (at most `max`).
pub(crate) fn parse_diskstats(
    lines: &[&str],
    keep: impl Fn(&str) -> bool,
    max: usize,
) -> Vec<DiskIo> {
    let mut out = Vec::new();
    for line in lines {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 13 || !keep(f[2]) || out.len() >= max {
            continue;
        }
        let n = |i: usize| f[i].parse::<u64>().unwrap_or(0);
        out.push(DiskIo {
            name: f[2].to_owned(),
            read_bytes: n(5).saturating_mul(512),
            written_bytes: n(9).saturating_mul(512),
            busy_ms: n(12),
        });
    }
    out
}

/// A `ps` table with a header line: upper-cased column names and, per row,
/// the fields before the last column plus the rest of the line (the command,
/// which may contain spaces). `None` without a header or when the command
/// column (COMMAND/ARGS/CMD) is not last.
pub(crate) type PsRow<'a> = (Vec<&'a str>, &'a str);

pub(crate) fn ps_table<'a>(lines: &[&'a str]) -> Option<(Vec<String>, Vec<PsRow<'a>>)> {
    let (header, rows) = lines.split_first()?;
    let cols: Vec<String> = header
        .split_whitespace()
        .map(str::to_ascii_uppercase)
        .collect();
    let cmd_i = cols
        .iter()
        .position(|c| matches!(c.as_str(), "COMMAND" | "ARGS" | "CMD"))?;
    // The command must be the last column for the rest-of-line rule.
    if cmd_i != cols.len() - 1 {
        return None;
    }
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let mut fields = Vec::with_capacity(cols.len());
        let mut rest = row.trim_start();
        for _ in 0..cmd_i {
            let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
            fields.push(&rest[..end]);
            rest = rest[end..].trim_start();
        }
        if fields.len() != cmd_i || rest.is_empty() {
            continue;
        }
        out.push((fields, rest));
    }
    Some((cols, out))
}

/// `ps` with a header line: columns found by name, so procps and busybox
/// (which has no %CPU) both read right. The command is the rest of the line.
fn parse_ps(lines: &[&str]) -> Vec<ProcessInfo> {
    let Some((cols, rows)) = ps_table(lines) else {
        return Vec::new();
    };
    let idx = |names: &[&str]| cols.iter().position(|c| names.contains(&c.as_str()));
    let Some(pid_i) = idx(&["PID"]) else {
        return Vec::new();
    };
    let user_i = idx(&["USER", "UID"]);
    let cpu_i = idx(&["%CPU"]);
    let mem_i = idx(&["%MEM"]);
    let rss_i = idx(&["RSS"]);
    let time_i = idx(&["ELAPSED"]);
    let mut out = Vec::new();
    for (fields, rest) in rows {
        let Ok(pid) = fields[pid_i].parse::<u32>() else {
            continue;
        };
        let get = |i: Option<usize>| i.and_then(|i| fields.get(i).copied());
        out.push(ProcessInfo {
            pid,
            user: get(user_i).unwrap_or("").to_owned(),
            cpu: get(cpu_i).and_then(|v| v.parse().ok()),
            mem: get(mem_i).and_then(|v| v.parse().ok()),
            rss_kb: get(rss_i).and_then(parse_rss),
            elapsed: get(time_i).map(str::to_owned),
            command: rest.chars().take(512).collect(),
        });
        if out.len() >= TOP_PROCESSES {
            break;
        }
    }
    out
}

/// procps prints kB; busybox may print `12m` / `1.2g`.
fn parse_rss(v: &str) -> Option<u64> {
    if let Ok(n) = v.parse::<u64>() {
        return Some(n);
    }
    let (num, mult) = match v.chars().last()? {
        'k' | 'K' => (&v[..v.len() - 1], 1.0),
        'm' | 'M' => (&v[..v.len() - 1], 1024.0),
        'g' | 'G' => (&v[..v.len() - 1], 1024.0 * 1024.0),
        _ => return None,
    };
    let n: f64 = num.parse().ok()?;
    Some((n * mult) as u64)
}

pub fn parse_inventory(output: &str, at: i64) -> ServerInventory {
    let all = sections(output);
    let mut inv = ServerInventory {
        at,
        ..ServerInventory::default()
    };
    // Skip df's header; `-P` keeps one line per file system.
    for line in section(&all, "df").iter().skip(1) {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 6 || inv.mounts.len() >= MAX_ITEMS {
            continue;
        }
        let n = |i: usize| f[i].parse::<u64>().ok();
        let (Some(size), Some(used), Some(avail)) = (n(1), n(2), n(3)) else {
            continue;
        };
        // Pseudo file systems of no interest on a disk panel, and the files
        // a container runtime binds in. A container's root is an overlay:
        // that one stays.
        let source = f[0];
        let mount = f[5..].join(" ");
        let pseudo = matches!(source, "tmpfs" | "devtmpfs" | "overlay" | "shm" | "none");
        if size == 0
            || (pseudo && mount != "/")
            || matches!(
                mount.as_str(),
                "/etc/resolv.conf" | "/etc/hostname" | "/etc/hosts"
            )
        {
            continue;
        }
        inv.mounts.push(Mount {
            source: source.to_owned(),
            mount,
            size: size * 1024,
            used: used * 1024,
            avail: avail * 1024,
            pct: f[4].trim_end_matches('%').parse().unwrap_or(0),
        });
    }
    for line in section(&all, "who") {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 2 || inv.users.len() >= MAX_ITEMS {
            continue;
        }
        inv.users.push(LoginUser {
            name: f[0].to_owned(),
            tty: f[1].to_owned(),
            since: f[2..].join(" "),
        });
    }
    if has(&all, "systemd") {
        let mut c = ServiceCounts::default();
        for line in section(&all, "systemd") {
            // unit load active sub description…
            let f: Vec<&str> = line.split_whitespace().collect();
            if f.len() < 4 || !f[0].ends_with(".service") {
                continue;
            }
            c.total += 1;
            if f[2] == "active" && f[3] == "running" {
                c.running += 1;
            }
            if f[2] == "failed" {
                c.failed += 1;
                if c.failed_units.len() < MAX_FAILED_UNITS {
                    c.failed_units.push(f[0].to_owned());
                }
            }
        }
        inv.services = Some(c);
    }
    if has(&all, "dockerok") {
        let mut c = ContainerCounts::default();
        for state in section(&all, "dockercli") {
            let state = state.trim();
            if state.is_empty() {
                continue;
            }
            c.total += 1;
            if state == "running" {
                c.running += 1;
            }
        }
        inv.containers = Some(c);
    }
    inv
}

#[cfg(test)]
mod tests {
    use super::*;

    const UBUNTU: &str = "\
@stat
cpu  4705 150 1120 16250 520 0 30 0 0 0
cpu0 2350 75 560 8125 260 0 15 0 0 0
cpu1 2355 75 560 8125 260 0 15 0 0 0
@load
0.52 0.40 0.31 2/187 12345
@uptime
86400.50 170000.00
@mem
MemTotal:        2000000 kB
MemFree:          200000 kB
MemAvailable:    1500000 kB
Buffers:           10000 kB
Cached:           300000 kB
SwapTotal:       1000000 kB
SwapFree:         750000 kB
@diskio
   8       0 sda 1000 0 2048 300 500 0 4096 200 0 400 500 0 0 0 0
   8       1 sda1 900 0 2000 280 480 0 4000 190 0 380 470 0 0 0 0
 259       0 nvme0n1 10 0 16 1 1 0 8 1 0 2 2 0 0 0 0
 259       1 nvme0n1p1 10 0 16 1 1 0 8 1 0 2 2 0 0 0 0
 253       0 dm-0 1 0 8 1 1 0 8 1 0 1 1 0 0 0 0
@net
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0
  eth0: 5000 50 0 0 0 0 0 0 7000 70 0 0 0 0 0 0
docker0: 300 3 0 0 0 0 0 0 400 4 0 0 0 0 0 0
@ps
    PID USER     %CPU %MEM   RSS     ELAPSED COMMAND
   1234 www-data 12.5  3.1 65536    01:02:03 nginx: worker process
      1 root      0.0  0.5 11264  1-00:00:00 /sbin/init splash
@end
";

    #[test]
    fn a_full_sample_parses() {
        let s = parse_sample(UBUNTU, 42);
        assert_eq!(s.at, 42);
        assert_eq!(
            s.cpu,
            Some(CpuTimes {
                idle: 16250 + 520,
                total: 4705 + 150 + 1120 + 16250 + 520 + 30
            })
        );
        assert_eq!(s.cores.len(), 2);
        assert_eq!(s.load, Some([0.52, 0.40, 0.31]));
        assert_eq!((s.procs_running, s.procs_total), (Some(2), Some(187)));
        assert_eq!(s.uptime_secs, Some(86400.5));
        let m = s.mem.unwrap();
        assert_eq!(m.total, 2_000_000 * 1024);
        assert_eq!(m.available, 1_500_000 * 1024);
        assert_eq!(m.swap_total - m.swap_free, 250_000 * 1024);
        let disks: Vec<_> = s.disks.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(disks, ["sda", "nvme0n1"]);
        assert_eq!(s.disks[0].read_bytes, 2048 * 512);
        assert_eq!(s.disks[0].written_bytes, 4096 * 512);
        assert_eq!(s.disks[0].busy_ms, 400);
        let net: Vec<_> = s
            .net
            .iter()
            .map(|n| (n.name.as_str(), n.r#virtual))
            .collect();
        assert_eq!(net, [("eth0", false), ("docker0", true)]);
        assert_eq!((s.net[0].rx, s.net[0].tx), (5000, 7000));
        assert_eq!(s.top.len(), 2);
        assert_eq!(s.top[0].pid, 1234);
        assert_eq!(s.top[0].user, "www-data");
        assert_eq!(s.top[0].cpu, Some(12.5));
        assert_eq!(s.top[0].rss_kb, Some(65536));
        assert_eq!(s.top[0].command, "nginx: worker process");
        assert_eq!(s.top[1].elapsed.as_deref(), Some("1-00:00:00"));
    }

    #[test]
    fn busybox_ps_and_missing_sections_are_fine() {
        let s = parse_sample(
            "@stat\n@load\n@ps\nPID   USER     RSS  ELAPSED COMMAND\n    1 root      1m    10:00 sshd: /usr/sbin/sshd -D\n@end\n",
            1,
        );
        assert_eq!(s.cpu, None);
        assert!(s.cores.is_empty() && s.disks.is_empty() && s.net.is_empty());
        assert_eq!(s.top.len(), 1);
        assert_eq!(s.top[0].cpu, None);
        assert_eq!(s.top[0].rss_kb, Some(1024));
        assert_eq!(s.top[0].command, "sshd: /usr/sbin/sshd -D");
        // Nothing at all (not a POSIX shell).
        assert_eq!(
            parse_sample("", 5),
            MetricsSample {
                at: 5,
                ..Default::default()
            }
        );
    }

    #[test]
    fn old_kernels_estimate_available_memory() {
        let m = parse_mem(&[
            "MemTotal: 1000 kB",
            "MemFree: 100 kB",
            "Buffers: 50 kB",
            "Cached: 150 kB",
        ])
        .unwrap();
        assert_eq!(m.available, 300 * 1024);
        assert_eq!(m.swap_total, 0);
    }

    #[test]
    fn whole_disks_only() {
        for d in [
            "sda", "vdb", "xvdf", "nvme0n1", "nvme12n3", "mmcblk0", "hdc",
        ] {
            assert!(is_whole_disk(d), "{d}");
        }
        for d in [
            "sda1",
            "nvme0n1p1",
            "mmcblk0p2",
            "dm-0",
            "md0",
            "loop0",
            "sr0",
            "nvme",
        ] {
            assert!(!is_whole_disk(d), "{d}");
        }
    }

    #[test]
    fn inventory_with_systemd_and_docker() {
        let out = "\
@df
Filesystem     1024-blocks    Used Available Capacity Mounted on
/dev/sda1         20000000 9000000  11000000      45% /
tmpfs               500000       0    500000       0% /run
/dev/sdb1         10000000 9500000    500000      95% /mnt/my data
@who
deploy   pts/0        2026-12-07 10:00 (10.0.0.5)
@services
@systemd
nginx.service loaded active running A high performance web server
cron.service loaded active running Regular background program processing daemon
backup.service loaded failed failed Nightly backup
apt-daily.service loaded inactive dead Daily apt download activities
@docker
@dockercli
running
exited
running
@dockerok
@end
";
        let inv = parse_inventory(out, 7);
        assert_eq!(inv.mounts.len(), 2);
        assert_eq!(inv.mounts[0].mount, "/");
        assert_eq!(inv.mounts[0].size, 20_000_000 * 1024);
        assert_eq!(inv.mounts[1].mount, "/mnt/my data");
        assert_eq!(inv.mounts[1].pct, 95);
        assert_eq!(inv.users.len(), 1);
        assert_eq!(inv.users[0].name, "deploy");
        assert_eq!(inv.users[0].since, "2026-12-07 10:00 (10.0.0.5)");
        let svc = inv.services.unwrap();
        assert_eq!((svc.total, svc.running, svc.failed), (4, 2, 1));
        assert_eq!(svc.failed_units, ["backup.service"]);
        assert_eq!(
            inv.containers,
            Some(ContainerCounts {
                total: 3,
                running: 2
            })
        );
    }

    #[test]
    fn a_container_keeps_its_overlay_root() {
        let inv = parse_inventory(
            "@df\nFilesystem 1024-blocks Used Available Capacity Mounted on\n\
             overlay 1000 500 500 50% /\n\
             /dev/sdd 9000 1000 8000 12% /etc/hosts\n\
             tmpfs 100 0 100 0% /dev\n@end\n",
            1,
        );
        let mounts: Vec<_> = inv.mounts.iter().map(|m| m.mount.as_str()).collect();
        assert_eq!(mounts, ["/"]);
    }

    #[test]
    fn no_systemd_and_no_docker_access_are_null() {
        // Alpine in a container; the docker CLI exists but the daemon refuses.
        let inv = parse_inventory("@df\n@who\n@services\n@docker\n@dockercli\n@end\n", 1);
        assert_eq!(inv.services, None);
        assert_eq!(inv.containers, None);
    }

    #[test]
    fn scripts_are_read_only() {
        for s in [sample_script(), inventory_script()] {
            let body = s.body();
            for bad in [" rm ", "sudo", "tee ", ">>", "`", "$(", "kill", "restart"] {
                assert!(!body.contains(bad), "{bad:?} in {body}");
            }
            assert_eq!(
                body.matches('>').count(),
                body.matches("2>/dev/null").count() + body.matches(">/dev/null 2>&1").count() * 2,
                "{body}"
            );
        }
    }
}
