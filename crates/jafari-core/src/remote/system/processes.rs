//! Process Manager (ТЗ §9), agentless: `/proc/<pid>/stat` for the numbers
//! (procps and busybox servers alike), `ps` only for the user and the
//! command line (its table parsing is the Overview's, `metrics::ps_table`).
//!
//! CPU is cumulative ticks per process plus the server's uptime: the UI
//! turns two tables into a percentage, the way `top` does. Details read
//! `/proc/<pid>/{status,cwd,exe,cgroup,fd,net/*}`: open files and network
//! connections without `lsof` or `ss`, and the systemd unit a process
//! belongs to (the link to the Service Manager).

use std::collections::HashMap;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{ActionOutcome, SudoChoice, act, clip, read};
use crate::remote::metrics::{parse_mem, ps_table, section, sections};
use crate::remote::ops::now_ms;
use crate::remote::registry::{CommandDef, Danger};
use crate::remote::shell::{Cmd, Script};
use crate::{Core, CoreError, CoreResult};

// ---- registry -------------------------------------------------------------------

/// Polled every few seconds while the Process Manager is open.
pub static PROC_LIST: CommandDef = CommandDef::read("processes.list", "Список процессов")
    .with_timeout(Duration::from_secs(20))
    .with_limit(16 * 1024 * 1024)
    .polled();
pub static PROC_DETAIL: CommandDef =
    CommandDef::read("processes.detail", "Сведения о процессе").with_limit(8 * 1024 * 1024);
pub static PROC_TERM: CommandDef = CommandDef::action(
    "processes.terminate",
    "Завершить процесс (TERM): процесс может сохранить данные и выйти",
    Danger::Caution,
);
pub static PROC_KILL: CommandDef = CommandDef::action(
    "processes.kill",
    "Принудительно завершить процесс (KILL): несохранённые данные будут потеряны",
    Danger::Destructive,
);
pub static PROC_SIGNAL: CommandDef = CommandDef::action(
    "processes.signal",
    "Отправить сигнал процессу",
    Danger::Caution,
);
pub static PROC_STOP: CommandDef = CommandDef::action(
    "processes.stop",
    "Приостановить процесс (STOP): он перестанет отвечать до CONT",
    Danger::Caution,
);
pub static PROC_CONT: CommandDef = CommandDef::action(
    "processes.continue",
    "Продолжить процесс (CONT)",
    Danger::Safe,
);
pub static PROC_RENICE: CommandDef = CommandDef::action(
    "processes.renice",
    "Изменить приоритет процесса (nice)",
    Danger::Caution,
);

// ---- types ----------------------------------------------------------------------

#[derive(Clone, Debug, Default, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProcessRow {
    pub pid: u32,
    /// 0 when unknown (no `/proc`).
    pub ppid: u32,
    /// The kernel's name (`comm`, 15 chars at most).
    pub name: String,
    pub user: String,
    /// `R`, `S`, `D`, `Z`, `T`, `I` …
    pub state: String,
    pub threads: Option<u32>,
    pub nice: Option<i32>,
    pub priority: Option<i32>,
    /// user + system time, clock ticks (see [`ProcessTable::hz`]).
    #[ts(type = "number | null")]
    pub cpu_ticks: Option<u64>,
    #[ts(type = "number | null")]
    pub rss_bytes: Option<u64>,
    #[ts(type = "number | null")]
    pub vsz_bytes: Option<u64>,
    /// When it started, ms since the epoch.
    #[ts(type = "number | null")]
    pub started_at: Option<i64>,
    /// The full command line (at most [`MAX_COMMAND`] chars).
    pub command: String,
    /// A kernel thread (`PF_KTHREAD` in its flags): no command line, no files.
    pub kernel: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProcessTable {
    #[ts(type = "number")]
    pub at: i64,
    /// Clock ticks per second.
    pub hz: u32,
    pub uptime_secs: Option<f64>,
    #[ts(type = "number | null")]
    pub mem_total: Option<u64>,
    pub cpus: Option<u32>,
    /// Numbers came from `/proc` (Linux); otherwise only `ps` columns.
    pub proc_fs: bool,
    pub processes: Vec<ProcessRow>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "ProcessFdKind")]
pub enum FdKind {
    File,
    Directory,
    Device,
    Socket,
    Pipe,
    Anon,
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "ProcessOpenFile")]
pub struct OpenFile {
    pub fd: u32,
    pub target: String,
    pub kind: FdKind,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "ProcessConnection")]
pub struct Connection {
    /// `tcp`, `tcp6`, `udp`, `udp6`.
    pub proto: String,
    pub local: String,
    pub remote: String,
    /// `LISTEN`, `ESTABLISHED` … (`UNCONN` for unconnected UDP).
    pub state: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ProcessDetail {
    pub pid: u32,
    /// The process ended before it was read.
    pub gone: bool,
    /// Its files and directory are closed to the login user (another
    /// user's process): reading again with sudo shows them.
    pub denied: bool,
    pub name: String,
    pub state: String,
    pub uid: Option<u32>,
    pub threads: Option<u32>,
    #[ts(type = "number | null")]
    pub rss_kb: Option<u64>,
    #[ts(type = "number | null")]
    pub swap_kb: Option<u64>,
    pub cwd: Option<String>,
    pub exe: Option<String>,
    /// The cgroup path (`/system.slice/nginx.service`).
    pub cgroup: Option<String>,
    /// The system service it belongs to.
    pub unit: Option<String>,
    pub files: Vec<OpenFile>,
    /// All descriptors (the list stops at [`MAX_FDS`]).
    pub fd_count: Option<u32>,
    pub connections: Vec<Connection>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, rename = "ProcessSignal")]
pub enum Signal {
    Term,
    Kill,
    Hup,
    Int,
    Quit,
    Usr1,
    Usr2,
    Stop,
    Cont,
}

impl Signal {
    pub fn name(self) -> &'static str {
        match self {
            Self::Term => "TERM",
            Self::Kill => "KILL",
            Self::Hup => "HUP",
            Self::Int => "INT",
            Self::Quit => "QUIT",
            Self::Usr1 => "USR1",
            Self::Usr2 => "USR2",
            Self::Stop => "STOP",
            Self::Cont => "CONT",
        }
    }

    pub fn def(self) -> &'static CommandDef {
        match self {
            Self::Term => &PROC_TERM,
            Self::Kill => &PROC_KILL,
            Self::Stop => &PROC_STOP,
            Self::Cont => &PROC_CONT,
            Self::Hup | Self::Int | Self::Quit | Self::Usr1 | Self::Usr2 => &PROC_SIGNAL,
        }
    }
}

pub const MAX_COMMAND: usize = 4096;
/// `include/linux/sched.h`.
const PF_KTHREAD: i64 = 0x0020_0000;
pub const MAX_FDS: usize = 5000;
/// Most processes one signal may target.
pub const MAX_TARGETS: usize = 256;

// ---- scripts --------------------------------------------------------------------

/// The whole table in one round trip. `$$` is this script's shell: it and
/// its children (`ps`, `cat`) are left out of the table.
pub fn list_script() -> Script {
    Script::new().raw(
        "echo @sys; echo \"hz $(getconf CLK_TCK 2>/dev/null || echo 100)\"; \
         echo \"page $(getconf PAGESIZE 2>/dev/null || echo 4096)\"; \
         echo \"self $$\"; grep '^btime' /proc/stat 2>/dev/null; \
         echo \"cpus $(grep -c '^processor' /proc/cpuinfo 2>/dev/null)\"; \
         echo @uptime; cat /proc/uptime 2>/dev/null; \
         echo @mem; grep -E '^(MemTotal|MemFree|MemAvailable|Buffers|Cached|SwapTotal|SwapFree):' /proc/meminfo 2>/dev/null; \
         echo @ps; ps -eo pid,user:32,args 2>/dev/null || ps -o pid,user,args 2>/dev/null; \
         echo @stat; cat /proc/[0-9]*/stat 2>/dev/null; \
         echo @end",
    )
}

pub fn detail_script(pid: u32) -> CoreResult<Script> {
    check_pid(pid)?;
    Ok(Script::new()
        .cmd(Cmd::new("set").flag("--").arg(pid.to_string())?)
        .raw(
            "; if [ ! -d \"/proc/$1\" ]; then echo @gone; echo @end; exit 0; fi; \
             echo @status; cat \"/proc/$1/status\" 2>/dev/null; \
             echo @cwd; readlink \"/proc/$1/cwd\"; \
             echo @exe; readlink \"/proc/$1/exe\"; \
             echo @cgroup; cat \"/proc/$1/cgroup\" 2>/dev/null; \
             echo @fdcount; ls \"/proc/$1/fd\" 2>/dev/null | wc -l; \
             echo @fd; ls -l \"/proc/$1/fd\" | head -n 5001; \
             echo @tcp; cat \"/proc/$1/net/tcp\" 2>/dev/null; \
             echo @tcpsix; cat \"/proc/$1/net/tcp6\" 2>/dev/null; \
             echo @udp; cat \"/proc/$1/net/udp\" 2>/dev/null; \
             echo @udpsix; cat \"/proc/$1/net/udp6\" 2>/dev/null; \
             echo @end",
        ))
}

/// PID 0 means "the caller's process group" to `kill`; PID 1 is init.
fn check_pid(pid: u32) -> CoreResult<()> {
    if pid == 0 || pid > 4_194_304 {
        return Err(CoreError::invalid("pid", "not a process id"));
    }
    Ok(())
}

pub fn signal_script(signal: Signal, pids: &[u32]) -> CoreResult<Script> {
    if pids.is_empty() || pids.len() > MAX_TARGETS {
        return Err(CoreError::invalid("pids", "1 to 256 processes"));
    }
    let mut cmd = Cmd::new("kill").flag("-s").flag(signal.name());
    for &pid in pids {
        check_pid(pid)?;
        if pid == 1 {
            return Err(CoreError::domain(
                "processes.init",
                "PID 1 is the init system: signals to it are not sent from here",
            ));
        }
        cmd = cmd.arg(pid.to_string())?;
    }
    Ok(Script::new().cmd(cmd).raw("2>&1"))
}

/// `renice <nice> -p <pid>`: the absolute form every renice reads alike.
/// `-n` is not: util-linux takes it as the value, busybox and the BSDs
/// (POSIX) as an increment.
pub fn renice_script(pid: u32, nice: i32) -> CoreResult<Script> {
    check_pid(pid)?;
    if !(-20..=19).contains(&nice) {
        return Err(CoreError::invalid("nice", "from -20 to 19"));
    }
    Ok(Script::new()
        .cmd(
            Cmd::new("renice")
                .arg(nice.to_string())?
                .flag("-p")
                .arg(pid.to_string())?,
        )
        .raw("2>&1"))
}

// ---- parsing --------------------------------------------------------------------

/// One `/proc/<pid>/stat` line. The name is in parentheses and may hold
/// spaces and parentheses itself: the fields start after the last `)`.
struct Stat<'a> {
    pid: u32,
    name: &'a str,
    f: Vec<&'a str>,
}

fn parse_stat(line: &str) -> Option<Stat<'_>> {
    let open = line.find('(')?;
    let close = line.rfind(')')?;
    if close < open {
        return None;
    }
    let pid = line[..open].trim().parse().ok()?;
    let f: Vec<&str> = line[close + 1..].split_whitespace().collect();
    if f.len() < 22 {
        return None;
    }
    Some(Stat {
        pid,
        name: &line[open + 1..close],
        f,
    })
}

fn kv<'a>(lines: &[&'a str]) -> HashMap<&'a str, &'a str> {
    lines
        .iter()
        .filter_map(|l| l.split_once([' ', ':']))
        .map(|(k, v)| (k.trim(), v.trim()))
        .collect()
}

pub fn parse_list(output: &str, at: i64) -> ProcessTable {
    let all = sections(output);
    let sys = kv(section(&all, "sys"));
    let hz: u32 = sys
        .get("hz")
        .and_then(|v| v.parse().ok())
        .filter(|v| *v > 0)
        .unwrap_or(100);
    let page: u64 = sys
        .get("page")
        .and_then(|v| v.parse().ok())
        .filter(|v| *v > 0)
        .unwrap_or(4096);
    let self_pid: Option<u32> = sys.get("self").and_then(|v| v.parse().ok());
    let btime: Option<i64> = sys.get("btime").and_then(|v| v.parse().ok());
    let mut t = ProcessTable {
        at,
        hz,
        uptime_secs: section(&all, "uptime")
            .first()
            .and_then(|l| l.split_whitespace().next())
            .and_then(|v| v.parse().ok()),
        mem_total: parse_mem(section(&all, "mem")).map(|m| m.total),
        cpus: sys
            .get("cpus")
            .and_then(|v| v.parse().ok())
            .filter(|n| *n > 0),
        proc_fs: false,
        processes: Vec::new(),
    };

    // User and command line by PID.
    let mut ps: HashMap<u32, (&str, &str)> = HashMap::new();
    if let Some((cols, rows)) = ps_table(section(&all, "ps")) {
        let idx = |n: &[&str]| cols.iter().position(|c| n.contains(&c.as_str()));
        if let Some(pid_i) = idx(&["PID"]) {
            let user_i = idx(&["USER", "RUSER", "UID"]);
            for (fields, rest) in rows {
                if let Ok(pid) = fields[pid_i].parse::<u32>() {
                    let user = user_i.and_then(|i| fields.get(i).copied()).unwrap_or("");
                    ps.insert(pid, (user, rest));
                }
            }
        }
    }

    let hide = |pid: u32, ppid: u32| self_pid.is_some_and(|s| pid == s || ppid == s);
    for line in section(&all, "stat") {
        let Some(s) = parse_stat(line) else { continue };
        let n = |i: usize| s.f.get(i).and_then(|v| v.parse::<i64>().ok());
        let ppid = n(1).and_then(|v| u32::try_from(v).ok()).unwrap_or(0);
        if hide(s.pid, ppid) {
            continue;
        }
        t.proc_fs = true;
        let (user, args) = ps.get(&s.pid).copied().unwrap_or(("", ""));
        // PF_KTHREAD: exact, unlike "child of PID 2" (on WSL PID 2 is /init).
        let kernel = n(6).is_some_and(|flags| flags & PF_KTHREAD != 0);
        let command = if args.is_empty() || (kernel && args.starts_with('[')) {
            format!("[{}]", s.name)
        } else {
            args.chars().take(MAX_COMMAND).collect()
        };
        let ticks = match (n(11), n(12)) {
            (Some(u), Some(st)) => u64::try_from(u + st).ok(),
            _ => None,
        };
        t.processes.push(ProcessRow {
            pid: s.pid,
            ppid,
            name: s.name.to_owned(),
            user: user.to_owned(),
            state: s.f[0].to_owned(),
            threads: n(17).and_then(|v| u32::try_from(v).ok()),
            nice: n(16).and_then(|v| i32::try_from(v).ok()),
            priority: n(15).and_then(|v| i32::try_from(v).ok()),
            cpu_ticks: ticks,
            rss_bytes: n(21)
                .and_then(|v| u64::try_from(v).ok())
                .map(|p| p.saturating_mul(page)),
            vsz_bytes: n(20).and_then(|v| u64::try_from(v).ok()),
            started_at: match (btime, n(19)) {
                (Some(b), Some(st)) => Some(b * 1000 + st * 1000 / i64::from(hz)),
                _ => None,
            },
            command,
            kernel,
        });
    }
    // No /proc (BSD, macOS): what `ps` told, nothing invented.
    if !t.proc_fs {
        for (pid, (user, args)) in ps {
            if hide(pid, 0) {
                continue;
            }
            t.processes.push(ProcessRow {
                pid,
                user: user.to_owned(),
                name: args
                    .split_whitespace()
                    .next()
                    .map(|a| a.rsplit('/').next().unwrap_or(a))
                    .unwrap_or("")
                    .to_owned(),
                command: args.chars().take(MAX_COMMAND).collect(),
                ..ProcessRow::default()
            });
        }
    }
    t.processes.sort_by_key(|p| p.pid);
    t
}

fn fd_kind(target: &str) -> FdKind {
    if target.starts_with("socket:") {
        FdKind::Socket
    } else if target.starts_with("pipe:") {
        FdKind::Pipe
    } else if target.starts_with("anon_inode:") {
        FdKind::Anon
    } else if target.starts_with("/dev/") {
        FdKind::Device
    } else if target.starts_with('/') {
        FdKind::File
    } else {
        FdKind::Other
    }
}

/// `ls -l /proc/<pid>/fd` rows: `lrwx------ 1 u g 64 Dec  7 15:00 3 -> /path`.
fn parse_fds(lines: &[&str]) -> Vec<OpenFile> {
    let mut out = Vec::new();
    for line in lines {
        let Some((left, target)) = line.split_once(" -> ") else {
            continue;
        };
        let Some(fd) = left.split_whitespace().last().and_then(|v| v.parse().ok()) else {
            continue;
        };
        out.push(OpenFile {
            fd,
            target: clip(target, 1024),
            kind: fd_kind(target),
        });
        if out.len() >= MAX_FDS {
            break;
        }
    }
    out.sort_by_key(|f| f.fd);
    out
}

/// `0100007F:0CEA` → `127.0.0.1:3306`; IPv6 is four little-endian words.
fn hex_addr(v: &str) -> Option<String> {
    let (ip, port) = v.split_once(':')?;
    let port = u16::from_str_radix(port, 16).ok()?;
    let word = |s: &str| u32::from_str_radix(s, 16).ok().map(u32::swap_bytes);
    match ip.len() {
        8 => {
            let a = word(ip)?;
            Some(format!("{}:{port}", std::net::Ipv4Addr::from(a)))
        }
        32 => {
            let mut bytes = [0u8; 16];
            for i in 0..4 {
                let w = word(&ip[i * 8..i * 8 + 8])?;
                bytes[i * 4..i * 4 + 4].copy_from_slice(&w.to_be_bytes());
            }
            let a = std::net::Ipv6Addr::from(bytes);
            Some(match a.to_ipv4_mapped() {
                Some(v4) => format!("{v4}:{port}"),
                None => format!("[{a}]:{port}"),
            })
        }
        _ => None,
    }
}

fn tcp_state(hex: &str, udp: bool) -> &'static str {
    match (hex, udp) {
        ("01", _) => "ESTABLISHED",
        ("02", _) => "SYN_SENT",
        ("03", _) => "SYN_RECV",
        ("04", _) => "FIN_WAIT1",
        ("05", _) => "FIN_WAIT2",
        ("06", _) => "TIME_WAIT",
        ("07", true) => "UNCONN",
        ("07", false) => "CLOSE",
        ("08", _) => "CLOSE_WAIT",
        ("09", _) => "LAST_ACK",
        ("0A", _) => "LISTEN",
        ("0B", _) => "CLOSING",
        _ => "UNKNOWN",
    }
}

/// The sockets of `inodes` in `/proc/<pid>/net/{tcp,udp}{,6}`.
fn parse_net(
    all: &[(&str, Vec<&str>)],
    inodes: &std::collections::HashSet<&str>,
) -> Vec<Connection> {
    let mut out = Vec::new();
    for (marker, proto, udp) in [
        ("tcp", "tcp", false),
        ("tcpsix", "tcp6", false),
        ("udp", "udp", true),
        ("udpsix", "udp6", true),
    ] {
        for line in section(all, marker).iter().skip(1) {
            let f: Vec<&str> = line.split_whitespace().collect();
            if f.len() < 10 || !inodes.contains(f[9]) {
                continue;
            }
            let (Some(local), Some(remote)) = (hex_addr(f[1]), hex_addr(f[2])) else {
                continue;
            };
            out.push(Connection {
                proto: proto.into(),
                local,
                remote,
                state: tcp_state(f[3], udp).into(),
            });
        }
    }
    out
}

/// The system service of a cgroup path: `/system.slice/nginx.service`
/// (cgroup v2 `0::…` or v1 `1:name=systemd:…`). User sessions and user
/// units (`/user.slice/…`) have none.
pub fn unit_of_cgroup(path: &str) -> Option<String> {
    let rest = path.strip_prefix("/system.slice/")?;
    rest.split('/')
        .find(|seg| seg.ends_with(".service"))
        .map(str::to_owned)
}

pub fn parse_detail(pid: u32, output: &str, stderr: &str) -> ProcessDetail {
    let all = sections(output);
    let mut d = ProcessDetail {
        pid,
        ..ProcessDetail::default()
    };
    if crate::remote::metrics::has(&all, "gone") {
        d.gone = true;
        return d;
    }
    let st = kv(section(&all, "status"));
    let first_num = |k: &str| {
        st.get(k)
            .and_then(|v| v.split_whitespace().next())
            .and_then(|v| v.parse::<u64>().ok())
    };
    d.name = st.get("Name").copied().unwrap_or("").to_owned();
    d.state = st.get("State").copied().unwrap_or("").to_owned();
    d.uid = first_num("Uid").and_then(|v| u32::try_from(v).ok());
    d.threads = first_num("Threads").and_then(|v| u32::try_from(v).ok());
    d.rss_kb = first_num("VmRSS");
    d.swap_kb = first_num("VmSwap");
    let one = |m: &str| {
        section(&all, m)
            .first()
            .map(|l| l.trim().to_owned())
            .filter(|l| !l.is_empty())
    };
    d.cwd = one("cwd");
    d.exe = one("exe");
    // The cgroup line systemd manages: v2 `0::/…`, else v1 `name=systemd`.
    let cg = section(&all, "cgroup");
    d.cgroup = cg
        .iter()
        .find_map(|l| l.strip_prefix("0::"))
        .or_else(|| {
            cg.iter()
                .find_map(|l| l.split_once(":name=systemd:").map(|(_, p)| p))
        })
        .map(|p| p.trim().to_owned())
        .filter(|p| !p.is_empty());
    d.unit = d.cgroup.as_deref().and_then(unit_of_cgroup);
    d.fd_count = one("fdcount").and_then(|v| v.parse().ok());
    d.files = parse_fds(section(&all, "fd"));
    let inodes: std::collections::HashSet<&str> = d
        .files
        .iter()
        .filter_map(|f| f.target.strip_prefix("socket:["))
        .filter_map(|v| v.strip_suffix(']'))
        .collect();
    d.connections = parse_net(&all, &inodes);
    d.denied = stderr.contains("Permission denied") || stderr.contains("Operation not permitted");
    if d.denied && d.files.is_empty() {
        // `ls` printed nothing it could read: the count is not the real one.
        d.fd_count = None;
    }
    d
}

// ---- Core API -------------------------------------------------------------------

impl Core {
    /// Every process with its counters (ТЗ §9).
    pub async fn processes_list(&self, session_id: &str) -> CoreResult<ProcessTable> {
        let out = read(
            self,
            session_id,
            &PROC_LIST,
            list_script(),
            SudoChoice::None,
        )
        .await?;
        Ok(parse_list(&out.stdout, now_ms()))
    }

    /// Files, connections, directory and service of one process; with sudo
    /// for another user's process.
    pub async fn process_detail(
        &self,
        session_id: &str,
        pid: u32,
        sudo: SudoChoice,
    ) -> CoreResult<ProcessDetail> {
        let out = read(self, session_id, &PROC_DETAIL, detail_script(pid)?, sudo).await?;
        Ok(parse_detail(pid, &out.stdout, &out.stderr))
    }

    pub async fn process_signal(
        &self,
        session_id: &str,
        pids: &[u32],
        signal: Signal,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<ActionOutcome> {
        let script = signal_script(signal, pids)?;
        act(self, session_id, signal.def(), script, sudo, confirmed).await
    }

    pub async fn process_renice(
        &self,
        session_id: &str,
        pid: u32,
        nice: i32,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<ActionOutcome> {
        let script = renice_script(pid, nice)?;
        act(self, session_id, &PROC_RENICE, script, sudo, confirmed).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Ubuntu 24.04 on WSL2 (procps-ng 4.0.4), recorded with [`list_script`];
    /// the login user's own processes left out, its name replaced.
    const UBUNTU: &str = include_str!("fixtures/proc_list_ubuntu2404.txt");
    /// Alpine 3.20 (busybox `ps`), the OpenSSH fixture, recorded with [`list_script`].
    const BUSYBOX: &str = include_str!("fixtures/proc_list_alpine320.txt");
    /// `/proc/1` (sshd, listening on 22) of the Alpine fixture, as root.
    const DETAIL: &str = include_str!("fixtures/proc_detail_sshd_alpine320.txt");
    /// cron of another user on Ubuntu 24.04: status and cgroup readable,
    /// descriptors denied (network tables cut to a few LISTEN rows).
    const DENIED: &str = include_str!("fixtures/proc_detail_cron_denied_ubuntu2404.txt");
    const DENIED_ERR: &str = include_str!("fixtures/proc_detail_cron_denied_ubuntu2404.stderr.txt");

    #[test]
    fn procps_table_from_ubuntu() {
        let t = parse_list(UBUNTU, 7);
        assert!(t.proc_fs);
        assert_eq!(t.hz, 100);
        assert!(t.mem_total.unwrap() > 1 << 30);
        assert!(t.cpus.unwrap() >= 1);
        assert_eq!(
            t.processes.len(),
            28,
            "the collector's own shell is left out"
        );
        let init = t.processes.iter().find(|p| p.pid == 1).unwrap();
        assert_eq!(init.ppid, 0);
        assert_eq!(init.user, "root");
        assert_eq!(init.name, "systemd");
        assert_eq!(init.command, "/sbin/init");
        assert!(init.started_at.is_some());
        assert!(init.rss_bytes.unwrap() > 0);
        assert!(init.threads.unwrap() >= 1);
        assert!(!init.kernel);
        // The collector itself is not in its own table.
        assert!(
            !t.processes
                .iter()
                .any(|p| p.command.contains("/proc/[0-9]*/stat"))
        );
        assert!(!t.processes.iter().any(|p| p.command.starts_with("ps -eo")));
        assert!(t.processes.iter().all(|p| !p.command.is_empty()));
        // WSL: PID 2 is a user-space /init, not kthreadd, and a comm cut
        // inside its own parentheses still parses.
        let two = t.processes.iter().find(|p| p.pid == 2).unwrap();
        assert!(!two.kernel);
        assert_eq!(two.name, "init-systemd(Ub");
        assert!(!t.processes.iter().any(|p| p.kernel));
        // Long user names are not cut to 7 chars and a '+'.
        assert!(!t.processes.iter().any(|p| p.user.ends_with('+')));
        assert!(t.processes.iter().any(|p| p.user == "systemd-resolve"));
        let worker = t.processes.iter().find(|p| p.pid == 298_980).unwrap();
        assert_eq!(worker.ppid, 298_916);
        assert_eq!(worker.command, "nginx: worker process");
    }

    #[test]
    fn busybox_table_from_alpine() {
        let t = parse_list(BUSYBOX, 7);
        assert!(t.proc_fs);
        assert!(!t.processes.is_empty());
        let sshd = t.processes.iter().find(|p| p.name == "sshd").unwrap();
        assert_eq!(sshd.user, "root");
        assert!(sshd.command.contains("sshd"));
        assert!(sshd.cpu_ticks.is_some());
        assert!(
            !t.processes
                .iter()
                .any(|p| p.command.contains("/proc/[0-9]*/stat"))
        );
    }

    #[test]
    fn stat_names_with_spaces_and_parentheses() {
        // A kernel thread: PF_KTHREAD in the flags, no command line.
        let kt = "17 (kworker/0:1-events) I 2 0 0 0 -1 69238880 0 0 0 0 0 12 0 0 20 0 1 0 30 0 0 18446744073709551615 0 0 0 0 0 0 0 2147483647 0 0 0 0 17 0 0 0 0 0 0";
        let t = parse_list(&format!("@stat\n{kt}\n@end\n"), 0);
        assert!(t.processes[0].kernel);
        assert_eq!(t.processes[0].command, "[kworker/0:1-events]");
        let line = "4242 (Web (Content) x) S 1 4242 4242 0 -1 4194560 100 0 0 0 250 50 0 0 20 0 7 0 12345 104857600 2560 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0";
        let s = parse_stat(line).unwrap();
        assert_eq!(s.pid, 4242);
        assert_eq!(s.name, "Web (Content) x");
        let out = format!(
            "@sys\nhz 100\npage 4096\nbtime 1700000000\n@ps\n  PID USER ARGS\n 4242 alice /opt/web --x\n@stat\n{line}\n@end\n"
        );
        let t = parse_list(&out, 0);
        let p = &t.processes[0];
        assert_eq!(p.cpu_ticks, Some(300));
        assert_eq!(p.threads, Some(7));
        assert_eq!(p.rss_bytes, Some(2560 * 4096));
        assert_eq!(p.vsz_bytes, Some(104_857_600));
        assert_eq!(p.started_at, Some(1_700_000_000_000 + 123_450));
        assert_eq!(p.priority, Some(20));
        assert_eq!(p.nice, Some(0));
        assert_eq!(p.user, "alice");
        assert_eq!(p.command, "/opt/web --x");
    }

    #[test]
    fn odd_outputs_do_not_break_the_table() {
        // Empty, truncated, garbage, and a process that vanished between ps and cat.
        assert!(parse_list("", 0).processes.is_empty());
        let t = parse_list("@sys\nhz 0\n@stat\n12 (x) S 1\nnot a stat line\n@ps\n", 0);
        assert!(t.processes.is_empty());
        assert_eq!(t.hz, 100);
        // No /proc at all (macOS-like): ps columns only.
        let t = parse_list(
            "@ps\n  PID USER ARGS\n  1 root /sbin/launchd\n  99 bob -zsh\n@end\n",
            0,
        );
        assert!(!t.proc_fs);
        assert_eq!(t.processes.len(), 2);
        assert_eq!(t.processes[0].name, "launchd");
        assert_eq!(t.processes[0].cpu_ticks, None);
    }

    #[test]
    fn huge_tables_parse_fast_enough() {
        let mut out = String::from("@sys\nhz 100\npage 4096\n@ps\n  PID USER ARGS\n");
        for pid in 1..=20_000 {
            out.push_str(&format!("{pid} user{pid} /usr/bin/worker --id {pid}\n"));
        }
        out.push_str("@stat\n");
        for pid in 1..=20_000 {
            out.push_str(&format!(
                "{pid} (worker) S 1 1 1 0 -1 0 0 0 0 0 5 5 0 0 20 0 1 0 100 1000 10 0\n"
            ));
        }
        let started = std::time::Instant::now();
        let t = parse_list(&out, 0);
        assert_eq!(t.processes.len(), 20_000);
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
    }

    #[test]
    fn detail_with_files_sockets_and_unit() {
        let d = parse_detail(4242, DETAIL, "");
        assert!(!d.gone && !d.denied);
        assert!(!d.name.is_empty());
        assert!(d.cwd.is_some() && d.exe.is_some());
        assert!(!d.files.is_empty());
        assert!(d.files.iter().any(|f| f.kind == FdKind::Socket));
        assert!(d.fd_count.unwrap() as usize >= d.files.len());
        assert!(!d.connections.is_empty(), "the recorded process listens");
        assert!(d.connections.iter().any(|c| c.state == "LISTEN"));
    }

    #[test]
    fn denied_detail_from_ubuntu() {
        let d = parse_detail(2029, DENIED, DENIED_ERR);
        assert!(d.denied && !d.gone);
        assert_eq!(d.name, "cron");
        assert_eq!(d.unit.as_deref(), Some("cron.service"));
        assert_eq!(d.cwd, None);
        assert_eq!(d.fd_count, None);
        assert!(d.files.is_empty() && d.connections.is_empty());
    }

    #[test]
    fn denied_and_gone() {
        let d = parse_detail(
            1,
            "@status\nName:\tsystemd\nUid:\t0\t0\t0\t0\n@cwd\n@exe\n@cgroup\n0::/init.scope\n@fdcount\n0\n@fd\n@end\n",
            "readlink: /proc/1/cwd: Permission denied\nls: cannot open directory '/proc/1/fd': Permission denied\n",
        );
        assert!(d.denied);
        assert_eq!(d.fd_count, None);
        assert_eq!(d.uid, Some(0));
        assert_eq!(d.unit, None);
        let g = parse_detail(5, "@gone\n@end\n", "");
        assert!(g.gone);
    }

    #[test]
    fn addresses_and_units() {
        assert_eq!(hex_addr("0100007F:0CEA").unwrap(), "127.0.0.1:3306");
        assert_eq!(hex_addr("00000000:0016").unwrap(), "0.0.0.0:22");
        assert_eq!(
            hex_addr("00000000000000000000000000000000:0050").unwrap(),
            "[::]:80"
        );
        assert_eq!(
            hex_addr("00000000000000000000000001000000:0277").unwrap(),
            "[::1]:631"
        );
        assert_eq!(
            hex_addr("0000000000000000FFFF00000100007F:1F90").unwrap(),
            "127.0.0.1:8080"
        );
        assert!(hex_addr("zz:1").is_none());
        assert_eq!(
            unit_of_cgroup("/system.slice/nginx.service").as_deref(),
            Some("nginx.service")
        );
        assert_eq!(unit_of_cgroup("/system.slice/docker-abc.scope"), None);
        assert_eq!(
            unit_of_cgroup("/system.slice/containerd.service/kubepods").as_deref(),
            Some("containerd.service")
        );
        assert_eq!(
            unit_of_cgroup("/user.slice/user-1000.slice/user@1000.service/app.slice/x.service"),
            None
        );
        let d = parse_detail(
            9,
            "@status\nName:\tnginx\n@cgroup\n12:pids:/system.slice/nginx.service\n1:name=systemd:/system.slice/nginx.service\n@end\n",
            "",
        );
        assert_eq!(d.unit.as_deref(), Some("nginx.service"));
    }

    #[test]
    fn signals_are_fixed_words_and_init_is_refused() {
        let s = signal_script(Signal::Term, &[123, 456]).unwrap();
        assert_eq!(s.body(), "kill -s TERM 123 456 2>&1");
        assert_eq!(Signal::Kill.def().danger, Danger::Destructive);
        assert_eq!(Signal::Term.def().danger, Danger::Caution);
        assert_eq!(Signal::Cont.def().danger, Danger::Safe);
        assert!(signal_script(Signal::Kill, &[1]).is_err());
        assert!(signal_script(Signal::Kill, &[0]).is_err());
        assert!(signal_script(Signal::Kill, &[]).is_err());
        assert!(signal_script(Signal::Kill, &vec![5; 300]).is_err());
        assert_eq!(renice_script(5, -5).unwrap().body(), "renice -5 -p 5 2>&1");
        assert!(renice_script(5, 20).is_err());
        assert!(renice_script(5, -21).is_err());
        let d = detail_script(77).unwrap().body();
        assert!(d.starts_with("set -- 77 ;"));
    }
}
