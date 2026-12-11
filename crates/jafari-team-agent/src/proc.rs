//! The process table, as far as the agent needs it: is this pid (still) the
//! sshd process of that login?
//!
//! sshd serves every connection in a process of its own. The one that logs
//! `Accepted …` is the connection's privileged process: it runs as root, is
//! called `sshd` (`sshd-session` since OpenSSH 9.8) and titles itself
//! `sshd: USER [priv]` (`sshd: root@pts/0` for a root login, which has no
//! second process). That process is what the agent ends when the login's
//! certificate is revoked ([`crate::terminate`]), so it is identified by
//! more than a number: a pid is reused by the kernel, and the listener and
//! every unrelated process must be out of reach.
//!
//! Identity of a session process:
//!
//! - the name is `sshd` or `sshd-session` and the real uid is 0;
//! - the title names the OS user of the login and is not the listener's;
//! - the start time (clock ticks since boot, field 22 of `/proc/PID/stat`)
//!   is the one recorded when the login was seen — a reused pid has another;
//! - when the login was recorded, the process had started before the login
//!   was logged.
//!
//! Everything is read through [`ProcTable`], so tests use a directory of
//! files and the optional real-sshd test reads a container's `/proc`.

use std::fs;
use std::path::PathBuf;

/// Read access to a `/proc`.
pub trait ProcTable: Send + Sync {
    /// Content of `/proc/<pid>/<file>`; `None` when it cannot be read (the
    /// process is gone). NUL bytes arrive as they are.
    fn read(&self, pid: u32, file: &str) -> Option<String>;
    /// Every pid there is.
    fn pids(&self) -> Vec<u32>;
    /// Boot time (unix seconds) and clock ticks per second, to turn a start
    /// time into wall-clock time; `None` when unknown.
    fn clock(&self) -> Option<(i64, u64)>;
}

/// The `/proc` under a root prefix (`/proc` on a real server).
#[derive(Clone, Debug)]
pub struct ProcFs {
    dir: PathBuf,
}

impl ProcFs {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }
}

/// `AT_CLKTCK` of an ELF auxiliary vector (native-endian pairs of words).
fn clock_ticks(auxv: &[u8]) -> Option<u64> {
    const AT_CLKTCK: u64 = 17;
    let word = std::mem::size_of::<usize>();
    let value = |bytes: &[u8]| -> u64 {
        let mut buf = [0u8; 8];
        buf[..bytes.len()].copy_from_slice(bytes);
        if cfg!(target_endian = "big") {
            buf.rotate_right(8 - bytes.len());
            u64::from_be_bytes(buf)
        } else {
            u64::from_le_bytes(buf)
        }
    };
    auxv.chunks_exact(word * 2)
        .map(|pair| (value(&pair[..word]), value(&pair[word..])))
        .find(|(key, _)| *key == AT_CLKTCK)
        .map(|(_, ticks)| ticks)
        .filter(|ticks| (1..=100_000).contains(ticks))
}

impl ProcTable for ProcFs {
    fn read(&self, pid: u32, file: &str) -> Option<String> {
        let bytes = fs::read(self.dir.join(pid.to_string()).join(file)).ok()?;
        Some(String::from_utf8_lossy(&bytes).into_owned())
    }

    fn pids(&self) -> Vec<u32> {
        fs::read_dir(&self.dir)
            .map(|entries| {
                entries
                    .flatten()
                    .filter_map(|e| e.file_name().to_str()?.parse().ok())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn clock(&self) -> Option<(i64, u64)> {
        let stat = fs::read_to_string(self.dir.join("stat")).ok()?;
        let boot = stat
            .lines()
            .find_map(|l| l.strip_prefix("btime "))?
            .trim()
            .parse()
            .ok()?;
        // USER_HZ is 100 on every architecture the agent is built for; the
        // auxiliary vector says so when it can be read.
        let ticks = fs::read(self.dir.join("self/auxv"))
            .ok()
            .and_then(|auxv| clock_ticks(&auxv))
            .unwrap_or(100);
        Some((boot, ticks))
    }
}

/// What the agent reads about one process.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProcInfo {
    pub pid: u32,
    pub ppid: u32,
    /// Kernel name of the executable (at most 15 bytes).
    pub comm: String,
    /// Clock ticks since boot at which the process started.
    pub start_ticks: u64,
    /// Real uid.
    pub uid: u32,
    /// The command line (the title, for sshd), NUL bytes as spaces.
    pub title: String,
}

/// `None` when the process does not exist or `/proc` could not be parsed.
pub fn inspect(table: &dyn ProcTable, pid: u32) -> Option<ProcInfo> {
    let stat = table.read(pid, "stat")?;
    // `pid (comm) state ppid …`: the name may itself hold spaces and
    // parentheses, so it ends at the last `)`.
    let open = stat.find('(')?;
    let close = stat.rfind(')')?;
    if stat[..open].trim().parse::<u32>().ok()? != pid || close < open {
        return None;
    }
    let fields: Vec<&str> = stat[close + 1..].split_whitespace().collect();
    // After the name: state(0) ppid(1) … starttime(19).
    let ppid = fields.get(1)?.parse().ok()?;
    let start_ticks = fields.get(19)?.parse().ok()?;
    let status = table.read(pid, "status")?;
    let uid = status
        .lines()
        .find_map(|l| l.strip_prefix("Uid:"))?
        .split_whitespace()
        .next()?
        .parse()
        .ok()?;
    let title = table
        .read(pid, "cmdline")?
        .replace('\0', " ")
        .trim()
        .to_owned();
    Some(ProcInfo {
        pid,
        ppid,
        comm: stat[open + 1..close].to_owned(),
        start_ticks,
        uid,
        title,
    })
}

/// Names of sshd's per-connection executables.
pub fn is_sshd_comm(comm: &str) -> bool {
    matches!(comm, "sshd" | "sshd-session")
}

/// Does the title read `sshd: USER…` (`sshd-session: USER…`) — the title of
/// a connection's process once its user is known?
fn title_names_user(title: &str, os_user: &str) -> bool {
    ["sshd: ", "sshd-session: "]
        .iter()
        .filter_map(|prefix| title.strip_prefix(prefix))
        .filter_map(|rest| rest.strip_prefix(os_user))
        .any(|after| after.is_empty() || after.starts_with([' ', '@']))
}

/// Why `info` is not the privileged sshd process of a login of `os_user`;
/// `Ok` when it is.
pub fn check_session(info: &ProcInfo, os_user: &str) -> Result<(), String> {
    if !is_sshd_comm(&info.comm) {
        return Err(format!(
            "pid {} is `{}`, not sshd",
            info.pid,
            info.comm.escape_default()
        ));
    }
    if info.uid != 0 {
        return Err(format!(
            "pid {} runs as uid {}, not as root",
            info.pid, info.uid
        ));
    }
    if info.pid <= 1 || info.title.contains("[listener]") || info.title.starts_with('/') {
        return Err(format!(
            "pid {} is the sshd listener, not a session",
            info.pid
        ));
    }
    if os_user.is_empty() || !title_names_user(&info.title, os_user) {
        return Err(format!(
            "pid {} is not an sshd session of this user",
            info.pid
        ));
    }
    Ok(())
}

/// The start time of the session process of a login that was just read from
/// the log: `pid` logged it at `logged_at`. `Err` says why the process could
/// not be tied to the login (it is then never signalled).
pub fn identify(
    table: &dyn ProcTable,
    pid: u32,
    os_user: &str,
    logged_at: i64,
) -> Result<u64, String> {
    /// The log's clock and the kernel's may disagree by this much.
    const SLACK_SECS: i64 = 5;
    let info = inspect(table, pid).ok_or_else(|| format!("pid {pid} is gone"))?;
    check_session(&info, os_user)?;
    if let Some((boot, ticks)) = table.clock() {
        let started = boot.saturating_add((info.start_ticks / ticks.max(1)) as i64);
        if started > logged_at.saturating_add(SLACK_SECS) {
            return Err(format!(
                "pid {pid} started after the login it is said to have logged"
            ));
        }
    }
    Ok(info.start_ticks)
}

/// The process of a recorded login, if it is still that process.
pub fn same_session(
    table: &dyn ProcTable,
    pid: u32,
    os_user: &str,
    start_ticks: u64,
) -> Result<ProcInfo, String> {
    let info = inspect(table, pid).ok_or_else(|| format!("pid {pid} is gone"))?;
    if info.start_ticks != start_ticks {
        return Err(format!("pid {pid} now belongs to another process"));
    }
    check_session(&info, os_user)?;
    Ok(info)
}

/// sshd children of a session's privileged process: the unprivileged
/// process that carries the connection.
pub fn session_children(table: &dyn ProcTable, parent: &ProcInfo, os_user: &str) -> Vec<ProcInfo> {
    table
        .pids()
        .into_iter()
        .filter(|pid| *pid != parent.pid)
        .filter_map(|pid| inspect(table, pid))
        .filter(|child| {
            child.ppid == parent.pid
                && child.start_ticks >= parent.start_ticks
                && is_sshd_comm(&child.comm)
                && title_names_user(&child.title, os_user)
        })
        .collect()
}

/// A `/proc` made of files in a directory, for tests of this crate.
#[cfg(test)]
pub(crate) mod fake {
    use std::fs;
    use std::path::Path;

    /// Writes `/proc/<pid>/{stat,status,cmdline}` under `proc_dir`.
    pub fn write(
        proc_dir: &Path,
        pid: u32,
        ppid: u32,
        comm: &str,
        uid: u32,
        start_ticks: u64,
        title: &str,
    ) {
        let dir = proc_dir.join(pid.to_string());
        fs::create_dir_all(&dir).unwrap();
        let tail = "0 ".repeat(14);
        fs::write(
            dir.join("stat"),
            format!("{pid} ({comm}) S {ppid} {pid} {pid} 0 {tail}{start_ticks} 1000 200\n"),
        )
        .unwrap();
        fs::write(
            dir.join("status"),
            format!("Name:\t{comm}\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\n"),
        )
        .unwrap();
        fs::write(dir.join("cmdline"), title.replace(' ', "\0")).unwrap();
    }

    pub fn remove(proc_dir: &Path, pid: u32) {
        let _ = fs::remove_dir_all(proc_dir.join(pid.to_string()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn table() -> (tempfile::TempDir, ProcFs) {
        let dir = tempfile::tempdir().unwrap();
        let table = ProcFs::new(dir.path().to_owned());
        (dir, table)
    }

    #[test]
    fn reads_a_real_stat_line_with_an_awkward_name() {
        let (dir, table) = table();
        let p = dir.path().join("812");
        fs::create_dir_all(&p).unwrap();
        fs::write(
            p.join("stat"),
            "812 (ss) hd (x) S 640 812 812 0 -1 4194560 1 2 3 4 5 6 7 8 20 0 1 0 77123 8192 100 18446744073709551615\n",
        )
        .unwrap();
        fs::write(
            p.join("status"),
            "Name:\tx\nUmask:\t0022\nUid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\n",
        )
        .unwrap();
        fs::write(p.join("cmdline"), "sshd: deploy [priv]\0\0\0").unwrap();
        let info = inspect(&table, 812).unwrap();
        assert_eq!(info.comm, "ss) hd (x");
        assert_eq!((info.ppid, info.start_ticks, info.uid), (640, 77123, 0));
        assert_eq!(info.title, "sshd: deploy [priv]");
        assert!(inspect(&table, 813).is_none());
        assert_eq!(table.pids(), [812]);
        // Its name is not sshd.
        assert!(check_session(&info, "deploy").is_err());
    }

    // Only Linux has /proc; the crate also builds on macOS (unix), where it is absent.
    #[cfg(target_os = "linux")]
    #[test]
    fn this_machines_proc_is_readable() {
        let table = ProcFs::new("/proc".into());
        let me = inspect(&table, std::process::id()).expect("own process");
        assert!(me.start_ticks > 0);
        assert!(table.pids().contains(&me.pid));
        let (boot, ticks) = table.clock().expect("btime");
        assert!(boot > 1_000_000_000 && ticks >= 1);
        // The test binary is not an sshd session.
        assert!(check_session(&me, "root").is_err());
    }

    #[test]
    fn a_session_is_recognised_and_everything_else_is_not() {
        let (dir, table) = table();
        let d = dir.path();
        fake::write(
            d,
            100,
            1,
            "sshd",
            0,
            10,
            "sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups",
        );
        fake::write(d, 101, 1, "sshd", 0, 10, "/usr/sbin/sshd -D");
        fake::write(d, 200, 100, "sshd", 0, 500, "sshd: deploy [priv]");
        fake::write(d, 201, 200, "sshd", 1000, 510, "sshd: deploy@pts/0");
        fake::write(
            d,
            300,
            100,
            "sshd-session",
            0,
            600,
            "sshd-session: deploy [priv]",
        );
        fake::write(d, 400, 100, "sshd", 0, 700, "sshd: root@pts/1");
        fake::write(d, 500, 1, "bash", 0, 800, "sshd: deploy [priv]");
        fake::write(d, 600, 100, "sshd", 0, 900, "sshd: deployer [priv]");

        let ok = |pid, user| check_session(&inspect(&table, pid).unwrap(), user);
        assert!(ok(200, "deploy").is_ok());
        assert!(ok(300, "deploy").is_ok());
        assert!(ok(400, "root").is_ok());
        assert!(ok(100, "deploy").unwrap_err().contains("listener"));
        assert!(ok(101, "deploy").unwrap_err().contains("listener"));
        assert!(ok(201, "deploy").unwrap_err().contains("not as root"));
        assert!(ok(500, "deploy").unwrap_err().contains("not sshd"));
        // `deploy` is not `deployer`, and the other way round.
        assert!(ok(600, "deploy").is_err());
        assert!(ok(200, "deployer").is_err());
        assert!(ok(200, "").is_err());

        assert_eq!(same_session(&table, 200, "deploy", 500).unwrap().pid, 200);
        // The pid was reused: another start time.
        assert!(
            same_session(&table, 200, "deploy", 499)
                .unwrap_err()
                .contains("another process")
        );
        assert!(
            same_session(&table, 999, "deploy", 1)
                .unwrap_err()
                .contains("gone")
        );

        let parent = inspect(&table, 200).unwrap();
        let children = session_children(&table, &parent, "deploy");
        assert_eq!(children.iter().map(|c| c.pid).collect::<Vec<_>>(), [201]);
    }

    #[test]
    fn a_process_younger_than_its_login_is_not_that_login() {
        let (dir, table) = table();
        let d = dir.path();
        fs::write(d.join("stat"), "cpu 1 2 3\nbtime 1800000000\n").unwrap();
        fake::write(d, 200, 100, "sshd", 0, 50_000, "sshd: deploy [priv]"); // boot + 500 s
        assert_eq!(table.clock(), Some((1_800_000_000, 100)));
        assert_eq!(identify(&table, 200, "deploy", 1_800_000_501), Ok(50_000));
        assert_eq!(identify(&table, 200, "deploy", 1_800_000_496), Ok(50_000));
        assert!(
            identify(&table, 200, "deploy", 1_800_000_400)
                .unwrap_err()
                .contains("started after")
        );
        assert!(identify(&table, 200, "intern", 1_800_000_501).is_err());
        assert!(identify(&table, 201, "deploy", 1_800_000_501).is_err());
    }

    #[test]
    fn clock_ticks_come_from_the_auxiliary_vector() {
        let mut auxv = Vec::new();
        for (key, value) in [(6usize, 4096usize), (17, 250), (0, 0)] {
            auxv.extend_from_slice(&key.to_ne_bytes());
            auxv.extend_from_slice(&value.to_ne_bytes());
        }
        assert_eq!(clock_ticks(&auxv), Some(250));
        assert_eq!(clock_ticks(&[]), None);
    }
}
