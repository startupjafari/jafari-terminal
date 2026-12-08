//! Archives in the server's file manager (ТЗ §5 «Архивирование и
//! распаковка»): list, create and extract `tar` (plain, gzip, bzip2, xz)
//! and `zip` on the server itself — nothing is copied to this computer.
//!
//! GNU tar and busybox tar both take `-z`/`-j`/`-J` explicitly (busybox
//! does not guess); zip archives need Info-ZIP `zip`/`unzip` (busybox has
//! `unzip` only). Creating never overwrites: the archive must not exist.
//! Extracting keeps existing files unless the user asked to overwrite
//! (a destructive action), and an archive whose members leave the target
//! folder (`/abs`, `../x`) is refused before anything is written.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{ActionOutcome, SudoChoice, act, clip, read};
use crate::remote::registry::{CommandDef, Danger};
use crate::remote::shell::{Cmd, Script, check_abs_path};
use crate::{Core, CoreError, CoreResult};

// ---- registry -------------------------------------------------------------------

pub static ARCHIVE_LIST: CommandDef = CommandDef::read("archive.list", "Содержимое архива")
    .with_timeout(Duration::from_secs(120))
    .with_limit(8 * 1024 * 1024);
pub static ARCHIVE_CREATE: CommandDef =
    CommandDef::action("archive.create", "Создать архив", Danger::Safe)
        .with_timeout(Duration::from_secs(600))
        .with_limit(1024 * 1024);
pub static ARCHIVE_EXTRACT: CommandDef = CommandDef::action(
    "archive.extract",
    "Распаковать архив (существующие файлы не заменяются)",
    Danger::Safe,
)
.with_timeout(Duration::from_secs(600))
.with_limit(1024 * 1024);
pub static ARCHIVE_EXTRACT_OVERWRITE: CommandDef = CommandDef::action(
    "archive.extract_overwrite",
    "Распаковать архив с заменой существующих файлов",
    Danger::Destructive,
)
.with_timeout(Duration::from_secs(600))
.with_limit(1024 * 1024);

// ---- types ----------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ArchiveType {
    Tar,
    TarGz,
    TarBz2,
    TarXz,
    Zip,
}

impl ArchiveType {
    /// By the file name, as file managers do.
    pub fn of(name: &str) -> Option<Self> {
        let n = name.to_ascii_lowercase();
        let ends = |sfx: &[&str]| sfx.iter().any(|s| n.ends_with(s) && n.len() > s.len());
        Some(if ends(&[".tar.gz", ".tgz"]) {
            Self::TarGz
        } else if ends(&[".tar.bz2", ".tbz2", ".tbz"]) {
            Self::TarBz2
        } else if ends(&[".tar.xz", ".txz"]) {
            Self::TarXz
        } else if ends(&[".tar"]) {
            Self::Tar
        } else if ends(&[".zip"]) {
            Self::Zip
        } else {
            return None;
        })
    }

    fn tar_flag(self) -> Option<&'static str> {
        match self {
            Self::Tar => Some(""),
            Self::TarGz => Some("-z"),
            Self::TarBz2 => Some("-j"),
            Self::TarXz => Some("-J"),
            Self::Zip => None,
        }
    }
}

/// What a new archive is made as.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ArchiveFormat {
    TarGz,
    Tar,
    Zip,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum ArchiveEntryKind {
    File,
    Dir,
    Symlink,
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ArchiveEntry {
    pub path: String,
    pub kind: ArchiveEntryKind,
    #[ts(type = "number")]
    pub size: u64,
    /// `2026-12-08 09:28` (seconds when the tool prints them).
    pub modified: String,
    /// `-rw-r--r--` (tar only).
    pub mode: Option<String>,
    /// `owner/group` (tar only).
    pub owner: Option<String>,
    pub link_target: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct ArchiveListing {
    pub path: String,
    pub archive_type: ArchiveType,
    /// At most [`MAX_LIST`].
    pub entries: Vec<ArchiveEntry>,
    pub entries_total: u32,
    #[ts(type = "number")]
    pub total_bytes: u64,
    /// Members that would land outside the target folder.
    pub unsafe_paths: Vec<String>,
    /// The tool's complaint when it could not read the archive.
    pub error: Option<String>,
}

pub const MAX_LIST: usize = 10_000;
/// Names one archive may be made of (the UI's selection).
pub const MAX_ITEMS: usize = 1000;

// ---- scripts --------------------------------------------------------------------

/// A name inside the folder being archived: one path step, nothing that
/// can act as an option.
fn check_item(name: &str) -> CoreResult<()> {
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.starts_with('-')
    {
        return Err(CoreError::invalid(
            "names",
            "a file or folder name of this folder",
        ));
    }
    Ok(())
}

fn check_archive(path: &str) -> CoreResult<ArchiveType> {
    check_abs_path("path", path)?;
    ArchiveType::of(path).ok_or_else(|| {
        CoreError::domain(
            "archive.unsupported",
            "supported: .tar, .tar.gz/.tgz, .tar.bz2, .tar.xz, .zip",
        )
    })
}

pub fn list_script(path: &str) -> CoreResult<(ArchiveType, Script)> {
    let kind = check_archive(path)?;
    let cmd = match kind.tar_flag() {
        Some("") => Cmd::new("tar").flag("-tv").flag("-f").operand(path)?,
        Some(f) => Cmd::new("tar")
            .flag("-tv")
            .flag(f)
            .flag("-f")
            .operand(path)?,
        None => Cmd::new("unzip").flag("-l").operand(path)?,
    };
    Ok((kind, Script::new().cmd(cmd)))
}

pub fn create_script(
    dir: &str,
    names: &[String],
    dest: &str,
    format: ArchiveFormat,
) -> CoreResult<Script> {
    check_abs_path("dir", dir)?;
    check_abs_path("dest", dest)?;
    if names.is_empty() || names.len() > MAX_ITEMS {
        return Err(CoreError::invalid("names", "1 to 1000 names"));
    }
    let matches = match ArchiveType::of(dest) {
        Some(ArchiveType::TarGz) => format == ArchiveFormat::TarGz,
        Some(ArchiveType::Tar) => format == ArchiveFormat::Tar,
        Some(ArchiveType::Zip) => format == ArchiveFormat::Zip,
        _ => false,
    };
    if !matches {
        return Err(CoreError::invalid(
            "dest",
            "the name must end as the format does",
        ));
    }
    let mut cmd = match format {
        ArchiveFormat::TarGz => Cmd::new("tar")
            .flag("-c")
            .flag("-z")
            .flag("-f")
            .operand(dest)?
            .flag("--"),
        ArchiveFormat::Tar => Cmd::new("tar")
            .flag("-c")
            .flag("-f")
            .operand(dest)?
            .flag("--"),
        // -y: symlinks stored as links, not followed out of the folder.
        ArchiveFormat::Zip => Cmd::new("zip")
            .flag("-r")
            .flag("-q")
            .flag("-y")
            .operand(dest)?,
    };
    for n in names {
        check_item(n)?;
        cmd = cmd.operand(n)?;
    }
    Ok(Script::new()
        .cmd(Cmd::new("cd").operand(dir)?)
        .raw("|| exit 2; if")
        .cmd(Cmd::new("[").flag("-e").operand(dest)?.flag("]"))
        .raw("; then echo 'archive: the file already exists' >&2; exit 3; fi;")
        .cmd(cmd)
        .raw("2>&1"))
}

pub fn extract_script(path: &str, dest: &str, overwrite: bool) -> CoreResult<Script> {
    let kind = check_archive(path)?;
    check_abs_path("dest", dest)?;
    let cmd = match kind.tar_flag() {
        Some(f) => {
            let c = Cmd::new("tar").flag("-x");
            let c = if f.is_empty() { c } else { c.flag(f) };
            // -k: an existing file stays (GNU: reported, busybox: skipped).
            let c = if overwrite { c } else { c.flag("-k") };
            c.flag("-f").operand(path)?.flag("-C").operand(dest)?
        }
        None => Cmd::new("unzip")
            .flag("-q")
            .flag(if overwrite { "-o" } else { "-n" })
            .operand(path)?
            .flag("-d")
            .operand(dest)?,
    };
    Ok(Script::new()
        .cmd(Cmd::new("mkdir").flag("-p").operand(dest)?)
        .raw("|| exit 2;")
        .cmd(cmd)
        .raw("2>&1"))
}

// ---- parsing --------------------------------------------------------------------

/// GNU tar under `LC_ALL=C` prints non-ASCII bytes as `\ooo` and `\` as `\\`.
fn unescape_tar(v: &str) -> String {
    let b = v.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 1 < b.len() {
            if b[i + 1] == b'\\' {
                out.push(b'\\');
                i += 2;
                continue;
            }
            if i + 4 <= b.len()
                && b[i + 1..i + 4].iter().all(|c| (b'0'..=b'7').contains(c))
                && let Ok(n) = u8::from_str_radix(&v[i + 1..i + 4], 8)
            {
                out.push(n);
                i += 4;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The first `n` words and the rest of the line.
fn words_rest(line: &str, n: usize) -> Option<(Vec<&str>, &str)> {
    let mut rest = line.trim_start();
    let mut f = Vec::with_capacity(n);
    for _ in 0..n {
        let end = rest.find(char::is_whitespace)?;
        f.push(&rest[..end]);
        rest = rest[end..].trim_start();
    }
    (!rest.is_empty()).then_some((f, rest))
}

/// One `tar -tv` row split into its fields: (mode, owner, size, modified, name).
///
/// GNU and busybox: `-rw-r--r-- root/root 1234 2026-12-08 09:28 path` (a
/// device has `1,3` for its size).
/// bsdtar (libarchive: macOS, FreeBSD), shaped like `ls -l`:
/// `-rw-r--r--  1 root  wheel  1234 Dec  8 09:28 path`, an older date as
/// `Dec  8  2024`.
fn tar_fields(line: &str) -> Option<(&str, String, &str, String, &str)> {
    if let Some((f, rest)) = words_rest(line, 8) {
        let is_month = f[5].len() == 3 && f[5].bytes().all(|b| b.is_ascii_alphabetic());
        if f[1].bytes().all(|b| b.is_ascii_digit()) && !f[2].contains('/') && is_month {
            return Some((
                f[0],
                format!("{}/{}", f[2], f[3]),
                f[4],
                format!("{} {} {}", f[5], f[6], f[7]),
                rest,
            ));
        }
    }
    let (f, rest) = words_rest(line, 5)?;
    Some((
        f[0],
        f[1].to_owned(),
        f[2],
        format!("{} {}", f[3], f[4]),
        rest,
    ))
}

fn parse_tar(lines: &[&str]) -> Vec<ArchiveEntry> {
    let mut out = Vec::new();
    for line in lines {
        let Some((mode, owner, size, modified, rest)) = tar_fields(line) else {
            continue;
        };
        if mode.len() != 10 {
            continue;
        }
        let (kind, name, link) = match mode.as_bytes()[0] {
            b'd' => (ArchiveEntryKind::Dir, rest, None),
            b'l' => match rest.split_once(" -> ") {
                Some((n, t)) => (ArchiveEntryKind::Symlink, n, Some(unescape_tar(t))),
                None => (ArchiveEntryKind::Symlink, rest, None),
            },
            b'-' | b'h' => match rest.split_once(" link to ") {
                Some((n, t)) => (ArchiveEntryKind::File, n, Some(unescape_tar(t))),
                None => (ArchiveEntryKind::File, rest, None),
            },
            _ => (ArchiveEntryKind::Other, rest, None),
        };
        out.push(ArchiveEntry {
            path: unescape_tar(name),
            kind,
            size: size.parse().unwrap_or(0),
            modified,
            mode: Some(mode.to_owned()),
            owner: Some(owner),
            link_target: link,
        });
    }
    out
}

/// `unzip -l`: the rows between the two dashed rules. Info-ZIP prints
/// `2026-12-08`, busybox `12-08-2026`.
fn parse_unzip(lines: &[&str]) -> Vec<ArchiveEntry> {
    let mut out = Vec::new();
    let mut inside = false;
    for line in lines {
        if line.trim_start().starts_with("---") {
            if inside {
                break;
            }
            inside = true;
            continue;
        }
        if !inside {
            continue;
        }
        let Some((f, name)) = words_rest(line, 3) else {
            continue;
        };
        let Ok(size) = f[0].parse::<u64>() else {
            continue;
        };
        let date = match f[1].split('-').collect::<Vec<_>>()[..] {
            [m, d, y] if y.len() == 4 => format!("{y}-{m}-{d}"),
            _ => f[1].to_owned(),
        };
        out.push(ArchiveEntry {
            path: name.to_owned(),
            kind: if name.ends_with('/') {
                ArchiveEntryKind::Dir
            } else {
                ArchiveEntryKind::File
            },
            size,
            modified: format!("{date} {}", f[2]),
            mode: None,
            owner: None,
            link_target: None,
        });
    }
    out
}

/// A member that would be written outside the target folder.
pub fn escapes(path: &str) -> bool {
    path.starts_with('/') || path.split('/').any(|s| s == "..")
}

pub fn parse_listing(
    path: &str,
    kind: ArchiveType,
    stdout: &str,
    stderr: &str,
    ok: bool,
) -> ArchiveListing {
    let lines: Vec<&str> = stdout.lines().collect();
    let mut entries = match kind {
        ArchiveType::Zip => parse_unzip(&lines),
        _ => parse_tar(&lines),
    };
    // A member written through a symlink the archive itself creates
    // (`link -> /etc`, then `link/cron.d/x`) lands outside as well.
    let links: Vec<String> = entries
        .iter()
        .filter(|e| e.kind == ArchiveEntryKind::Symlink)
        .map(|e| format!("{}/", e.path.trim_end_matches('/')))
        .collect();
    let through_link = |p: &str| links.iter().any(|l| p.starts_with(l.as_str()));
    let unsafe_paths: Vec<String> = entries
        .iter()
        .filter(|e| escapes(&e.path) || through_link(&e.path))
        .map(|e| e.path.clone())
        .take(50)
        .collect();
    let total_bytes = entries
        .iter()
        .filter(|e| e.kind == ArchiveEntryKind::File)
        .map(|e| e.size)
        .sum();
    let entries_total = u32::try_from(entries.len()).unwrap_or(u32::MAX);
    entries.truncate(MAX_LIST);
    let complaint = clip(stderr.trim(), 2000);
    ArchiveListing {
        path: path.to_owned(),
        archive_type: kind,
        entries,
        entries_total,
        total_bytes,
        unsafe_paths,
        error: (!ok && !complaint.is_empty())
            .then_some(complaint)
            .or_else(|| (!ok).then(|| "the archive could not be read".to_owned())),
    }
}

// ---- Core API -------------------------------------------------------------------

impl Core {
    /// What an archive holds, without unpacking it.
    pub async fn archive_list(
        &self,
        session_id: &str,
        path: &str,
        sudo: SudoChoice,
    ) -> CoreResult<ArchiveListing> {
        let (kind, script) = list_script(path)?;
        let out = read(self, session_id, &ARCHIVE_LIST, script, sudo).await?;
        let mut l = parse_listing(path, kind, &out.stdout, &out.stderr, out.success());
        if out.truncated && l.error.is_none() {
            l.entries_total = l
                .entries_total
                .max(u32::try_from(MAX_LIST).unwrap_or(u32::MAX));
        }
        Ok(l)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn archive_create(
        &self,
        session_id: &str,
        dir: &str,
        names: &[String],
        dest: &str,
        format: ArchiveFormat,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<ActionOutcome> {
        let script = create_script(dir, names, dest, format)?;
        act(self, session_id, &ARCHIVE_CREATE, script, sudo, confirmed).await
    }

    /// Lists the archive first and refuses one whose members leave `dest`.
    pub async fn archive_extract(
        &self,
        session_id: &str,
        path: &str,
        dest: &str,
        overwrite: bool,
        sudo: SudoChoice,
        confirmed: bool,
    ) -> CoreResult<ActionOutcome> {
        let script = extract_script(path, dest, overwrite)?;
        let (kind, list) = list_script(path)?;
        let out = read(self, session_id, &ARCHIVE_LIST, list, sudo.clone()).await?;
        if out.truncated {
            return Err(CoreError::domain(
                "archive.too_large",
                "the archive lists too many members to check them all before extracting",
            ));
        }
        let listing = parse_listing(path, kind, &out.stdout, &out.stderr, out.success());
        if let Some(e) = listing.error {
            return Err(CoreError::domain("archive.unreadable", e));
        }
        if let Some(bad) = listing.unsafe_paths.first() {
            return Err(CoreError::domain(
                "archive.unsafe",
                format!("the archive writes outside the folder: {bad}"),
            ));
        }
        let def = if overwrite {
            &ARCHIVE_EXTRACT_OVERWRITE
        } else {
            &ARCHIVE_EXTRACT
        };
        act(self, session_id, def, script, sudo, confirmed).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The same tree (a folder, a file with an old date, a symlink, a
    /// folder with a space, a Cyrillic name) packed on Ubuntu 24.04 and
    /// listed under `LC_ALL=C` by each tool; owner renamed.
    const GNU: &str = include_str!("fixtures/archive_tar_gnu135.txt");
    const BUSYBOX: &str = include_str!("fixtures/archive_tar_busybox136.txt");
    // bsdtar: written after the CI log of macOS's tar (libarchive 3.7),
    // the same archive as GNU above.
    const BSDTAR: &str = include_str!("fixtures/archive_tar_bsdtar37.txt");
    const INFOZIP: &str = include_str!("fixtures/archive_unzip_infozip60.txt");
    const BB_UNZIP: &str = include_str!("fixtures/archive_unzip_busybox136.txt");

    #[test]
    fn gnu_tar_listing() {
        let l = parse_listing("/srv/site.tar.gz", ArchiveType::TarGz, GNU, "", true);
        assert_eq!(l.entries.len(), 7);
        assert!(l.error.is_none() && l.unsafe_paths.is_empty());
        assert_eq!(l.entries[0].path, "site/");
        assert_eq!(l.entries[0].kind, ArchiveEntryKind::Dir);
        assert_eq!(l.entries[1].modified, "2026-11-30 10:15");
        assert_eq!(l.entries[3].size, 20_000);
        assert_eq!(l.entries[4].kind, ArchiveEntryKind::Symlink);
        assert_eq!(l.entries[4].path, "site/home.html");
        assert_eq!(l.entries[4].link_target.as_deref(), Some("index.html"));
        assert_eq!(l.entries[5].path, "site/my docs/");
        assert_eq!(l.entries[6].path, "site/my docs/отчёт 2026.txt");
        assert_eq!(l.entries[6].owner.as_deref(), Some("deploy/deploy"));
        assert_eq!(l.total_bytes, 6 + 20_000 + 13);
    }

    #[test]
    fn busybox_tar_listing() {
        let l = parse_listing("/srv/site.tar.gz", ArchiveType::TarGz, BUSYBOX, "", true);
        assert_eq!(l.entries.len(), 7);
        assert_eq!(l.entries[1].modified, "2026-11-30 05:15:00");
        assert_eq!(l.entries[4].link_target.as_deref(), Some("index.html"));
        assert_eq!(l.entries[6].path, "site/my docs/отчёт 2026.txt");
    }

    #[test]
    fn bsdtar_listing() {
        let l = parse_listing("/srv/site.tar.gz", ArchiveType::TarGz, BSDTAR, "", true);
        assert_eq!(l.entries.len(), 7);
        assert!(l.error.is_none() && l.unsafe_paths.is_empty());
        assert_eq!(l.entries[0].kind, ArchiveEntryKind::Dir);
        assert_eq!(l.entries[1].modified, "Nov 30 2025");
        assert_eq!(l.entries[2].modified, "Dec 8 09:28");
        assert_eq!(l.entries[3].size, 20_000);
        assert_eq!(l.entries[4].kind, ArchiveEntryKind::Symlink);
        assert_eq!(l.entries[4].path, "site/home.html");
        assert_eq!(l.entries[4].link_target.as_deref(), Some("index.html"));
        assert_eq!(l.entries[5].path, "site/my docs/");
        assert_eq!(l.entries[6].path, "site/my docs/отчёт 2026.txt");
        assert_eq!(l.entries[6].owner.as_deref(), Some("deploy/staff"));
        assert_eq!(l.total_bytes, 6 + 20_000 + 13);
    }

    #[test]
    fn unzip_listings() {
        let l = parse_listing("/srv/site.zip", ArchiveType::Zip, INFOZIP, "", true);
        assert_eq!(l.entries.len(), 7);
        assert_eq!(l.entries[5].kind, ArchiveEntryKind::Dir);
        assert_eq!(l.entries[6].path, "site/my docs/отчёт 2026.txt");
        assert_eq!(l.entries[1].modified, "2026-11-30 10:15");
        let b = parse_listing("/srv/site.zip", ArchiveType::Zip, BB_UNZIP, "", true);
        assert_eq!(b.entries.len(), 7);
        // busybox's month-first date, normalised.
        assert_eq!(b.entries[1].modified, "2026-11-30 10:15");
        // busybox prints non-ASCII as '?' under LC_ALL=C: shown as is.
        assert!(b.entries[6].path.starts_with("site/my docs/?"));
        assert_eq!(b.total_bytes, l.total_bytes);
    }

    #[test]
    fn unreadable_and_hostile_archives() {
        let l = parse_listing(
            "/x.tar.gz",
            ArchiveType::TarGz,
            "",
            "gzip: stdin: not in gzip format\ntar: Child returned status 1\n",
            false,
        );
        assert!(l.error.unwrap().contains("not in gzip format"));
        let hostile = "-rw-r--r-- a/a 5 2026-01-01 00:00 ../../etc/cron.d/x\n\
                       -rw-r--r-- a/a 5 2026-01-01 00:00 /etc/passwd\n\
                       -rw-r--r-- a/a 5 2026-01-01 00:00 ok/..hidden\n";
        let l = parse_listing("/x.tar", ArchiveType::Tar, hostile, "", true);
        assert_eq!(l.unsafe_paths, ["../../etc/cron.d/x", "/etc/passwd"]);
        let via_link = "lrwxrwxrwx a/a 0 2026-01-01 00:00 cfg -> /etc\n\
                        -rw-r--r-- a/a 5 2026-01-01 00:00 cfg/cron.d/x\n\
                        -rw-r--r-- a/a 5 2026-01-01 00:00 cfgx/y\n";
        let l = parse_listing("/x.tar", ArchiveType::Tar, via_link, "", true);
        assert_eq!(l.unsafe_paths, ["cfg/cron.d/x"]);
        assert!(
            parse_listing("/x.tar", ArchiveType::Tar, "garbage\n\n", "", true)
                .entries
                .is_empty()
        );
    }

    #[test]
    fn types_by_name() {
        assert_eq!(ArchiveType::of("a.tar.gz"), Some(ArchiveType::TarGz));
        assert_eq!(ArchiveType::of("A.TGZ"), Some(ArchiveType::TarGz));
        assert_eq!(ArchiveType::of("a.tar.xz"), Some(ArchiveType::TarXz));
        assert_eq!(ArchiveType::of("a.tbz2"), Some(ArchiveType::TarBz2));
        assert_eq!(ArchiveType::of("a.zip"), Some(ArchiveType::Zip));
        assert_eq!(ArchiveType::of("a.tar"), Some(ArchiveType::Tar));
        assert_eq!(ArchiveType::of(".zip"), None);
        assert_eq!(ArchiveType::of("a.gz"), None);
        assert_eq!(ArchiveType::of("a.7z"), None);
    }

    #[test]
    fn scripts_quote_and_refuse() {
        let (_, s) = list_script("/srv/my files/a.tar.gz").unwrap();
        assert_eq!(s.body(), "tar -tv -z -f '/srv/my files/a.tar.gz'");
        let (_, s) = list_script("/srv/a.zip").unwrap();
        assert_eq!(s.body(), "unzip -l /srv/a.zip");
        assert!(list_script("relative.tar").is_err());
        assert!(list_script("/srv/a.rar").is_err());

        let s = create_script(
            "/srv/www",
            &["site".into(), "it's.txt".into()],
            "/srv/www/backup.tar.gz",
            ArchiveFormat::TarGz,
        )
        .unwrap()
        .body();
        assert!(s.starts_with("cd /srv/www || exit 2; if [ -e /srv/www/backup.tar.gz ]"));
        assert!(s.contains("tar -c -z -f /srv/www/backup.tar.gz -- site 'it'\\''s.txt' 2>&1"));
        for bad in ["", ".", "..", "a/b", "-rf"] {
            assert!(
                create_script("/srv", &[bad.into()], "/srv/x.tar", ArchiveFormat::Tar).is_err(),
                "{bad:?}"
            );
        }
        assert!(create_script("/srv", &["a".into()], "/srv/x.zip", ArchiveFormat::TarGz).is_err());
        assert!(create_script("/srv", &[], "/srv/x.zip", ArchiveFormat::Zip).is_err());

        let s = extract_script("/srv/a.tar.xz", "/srv/a", false)
            .unwrap()
            .body();
        assert_eq!(
            s,
            "mkdir -p /srv/a || exit 2; tar -x -J -k -f /srv/a.tar.xz -C /srv/a 2>&1"
        );
        let s = extract_script("/srv/a.tar", "/srv/a", true).unwrap().body();
        assert!(s.contains("tar -x -f /srv/a.tar -C /srv/a"));
        let s = extract_script("/srv/a.zip", "/srv/a b", false)
            .unwrap()
            .body();
        assert!(s.contains("unzip -q -n /srv/a.zip -d '/srv/a b'"));
        assert!(extract_script("/srv/a.zip", "rel", false).is_err());
    }

    #[test]
    fn danger_is_honest() {
        assert_eq!(ARCHIVE_CREATE.danger, Danger::Safe);
        assert_eq!(ARCHIVE_EXTRACT.danger, Danger::Safe);
        assert_eq!(ARCHIVE_EXTRACT_OVERWRITE.danger, Danger::Destructive);
    }

    /// The scripts against the real tools of this machine (GNU tar, Info-ZIP
    /// where installed): create, list, extract without and with overwrite.
    #[cfg(unix)]
    #[test]
    fn round_trip_through_real_tools() {
        use crate::remote::shell::SudoWrap;
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap().to_owned();
        std::fs::create_dir_all(format!("{root}/src/my dir")).unwrap();
        std::fs::write(format!("{root}/src/my dir/a b.txt"), "one").unwrap();
        std::fs::write(format!("{root}/src/it's"), "two").unwrap();
        let run = |s: Script| {
            let out = std::process::Command::new("sh")
                .arg("-c")
                .arg(s.command_line(SudoWrap::None).unwrap())
                .output()
                .unwrap();
            (
                out.status.code(),
                String::from_utf8_lossy(&out.stdout).into_owned(),
            )
        };
        let has = |t: &str| {
            std::process::Command::new("sh")
                .arg("-c")
                .arg(format!("command -v {t}"))
                .output()
                .is_ok_and(|o| o.status.success())
        };
        let mut formats = vec![
            (ArchiveFormat::TarGz, "out.tar.gz"),
            (ArchiveFormat::Tar, "out.tar"),
        ];
        if has("zip") && has("unzip") {
            formats.push((ArchiveFormat::Zip, "out.zip"));
        }
        if !has("tar") {
            return;
        }
        for (format, name) in formats {
            let dest = format!("{root}/{name}");
            let names = ["my dir".to_owned(), "it's".to_owned()];
            let (code, _) =
                run(create_script(&format!("{root}/src"), &names, &dest, format).unwrap());
            assert_eq!(code, Some(0), "{name}");
            // A second time: refused, the first archive untouched.
            let (code, out) =
                run(create_script(&format!("{root}/src"), &names, &dest, format).unwrap());
            assert_eq!(code, Some(3), "{out}");
            let (kind, s) = list_script(&dest).unwrap();
            let (code, out) = run(s);
            assert_eq!(code, Some(0));
            let l = parse_listing(&dest, kind, &out, "", true);
            assert!(
                l.entries.iter().any(|e| e.path.ends_with("a b.txt")),
                "{out}"
            );
            assert!(l.entries.iter().any(|e| e.path == "it's"), "{out}");
            let target = format!("{root}/x-{name}");
            let (code, out) = run(extract_script(&dest, &target, false).unwrap());
            assert_eq!(code, Some(0), "{out}");
            assert_eq!(
                std::fs::read_to_string(format!("{target}/my dir/a b.txt")).unwrap(),
                "one"
            );
            // Keep: an edited file survives a second extraction.
            std::fs::write(format!("{target}/it's"), "edited").unwrap();
            let _ = run(extract_script(&dest, &target, false).unwrap());
            assert_eq!(
                std::fs::read_to_string(format!("{target}/it's")).unwrap(),
                "edited"
            );
            // Overwrite: it is replaced.
            let (code, out) = run(extract_script(&dest, &target, true).unwrap());
            assert_eq!(code, Some(0), "{out}");
            assert_eq!(
                std::fs::read_to_string(format!("{target}/it's")).unwrap(),
                "two"
            );
        }
    }
}
