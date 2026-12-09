//! Atomic file writes: a reader (sshd) sees the old file or the new one,
//! never half of either, and a crash leaves no truncated file behind.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

pub const MODE_PUBLIC_FILE: u32 = 0o644;
pub const MODE_PRIVATE_FILE: u32 = 0o600;
pub const MODE_PUBLIC_DIR: u32 = 0o755;
pub const MODE_PRIVATE_DIR: u32 = 0o700;

/// Marks the agent's temporary files; a leftover one is removed on sight.
const TMP_MARK: &str = ".jta-tmp.";

static COUNTER: AtomicU64 = AtomicU64::new(0);

/// True when this process runs as root (no libc: `/proc/self` belongs to
/// the effective user).
fn is_root() -> bool {
    fs::metadata("/proc/self").is_ok_and(|m| m.uid() == 0)
}

/// Files and directories are root's. As root the owner is set explicitly
/// (a setgid parent would otherwise leak its group); without privileges, in
/// tests, the files simply belong to the caller.
fn own_by_root(path: &Path) -> io::Result<()> {
    if is_root() {
        std::os::unix::fs::chown(path, Some(0), Some(0))?;
    }
    Ok(())
}

fn sync_dir(dir: &Path) -> io::Result<()> {
    File::open(dir)?.sync_all()
}

/// Creates `dir` and its missing parents; sets the mode of `dir` itself.
pub fn ensure_dir(dir: &Path, mode: u32) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let meta = fs::metadata(dir)?;
    if meta.permissions().mode() & 0o7777 != mode {
        fs::set_permissions(dir, fs::Permissions::from_mode(mode))?;
    }
    own_by_root(dir)
}

/// Temporary file, `fsync`, rename over `path`, `fsync` of the directory.
pub fn write_atomic(path: &Path, bytes: &[u8], mode: u32) -> io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::other("path has no parent directory"))?;
    let name = path
        .file_name()
        .ok_or_else(|| io::Error::other("path has no file name"))?
        .to_string_lossy();
    let tmp = dir.join(format!(
        ".{name}{TMP_MARK}{}.{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(mode)
            .open(&tmp)?;
        file.write_all(bytes)?;
        // The mode given to open() is cut by the umask.
        file.set_permissions(fs::Permissions::from_mode(mode))?;
        own_by_root(&tmp)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, path)?;
        sync_dir(dir)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// File content, or `None` when the file does not exist.
pub fn read_opt(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

/// Removes a file; a missing one is fine. True when something was removed.
pub fn remove_opt(path: &Path) -> io::Result<bool> {
    match fs::remove_file(path) {
        Ok(()) => {
            if let Some(dir) = path.parent() {
                sync_dir(dir)?;
            }
            Ok(true)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

/// Writes only when the content or mode differs. True when it wrote.
pub fn write_if_changed(path: &Path, bytes: &[u8], mode: u32) -> io::Result<bool> {
    if read_opt(path)?.as_deref() == Some(bytes)
        && fs::metadata(path)?.permissions().mode() & 0o7777 == mode
    {
        return Ok(false);
    }
    write_atomic(path, bytes, mode)?;
    Ok(true)
}

/// Puts back what [`read_opt`] saw before a change.
pub fn restore(path: &Path, previous: Option<&[u8]>, mode: u32) -> io::Result<()> {
    match previous {
        Some(bytes) => write_atomic(path, bytes, mode),
        None => remove_opt(path).map(|_| ()),
    }
}

pub fn is_tmp_name(name: &str) -> bool {
    name.contains(TMP_MARK)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mode(path: &Path) -> u32 {
        fs::metadata(path).unwrap().permissions().mode() & 0o7777
    }

    #[test]
    fn atomic_write_sets_mode_and_leaves_no_temporary_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a/b/file");
        ensure_dir(path.parent().unwrap(), MODE_PUBLIC_DIR).unwrap();
        write_atomic(&path, b"one", MODE_PUBLIC_FILE).unwrap();
        assert_eq!(mode(&path), 0o644);
        assert_eq!(mode(path.parent().unwrap()), 0o755);
        write_atomic(&path, b"two", MODE_PRIVATE_FILE).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"two");
        assert_eq!(mode(&path), 0o600);
        let names: Vec<_> = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names.len(), 1);
    }

    #[test]
    fn write_if_changed_skips_identical_content() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("f");
        assert!(write_if_changed(&path, b"x", MODE_PUBLIC_FILE).unwrap());
        assert!(!write_if_changed(&path, b"x", MODE_PUBLIC_FILE).unwrap());
        assert!(write_if_changed(&path, b"y", MODE_PUBLIC_FILE).unwrap());
        assert!(write_if_changed(&path, b"y", MODE_PRIVATE_FILE).unwrap());
    }

    #[test]
    fn restore_puts_back_content_or_absence() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("f");
        write_atomic(&path, b"new", MODE_PUBLIC_FILE).unwrap();
        restore(&path, Some(b"old"), MODE_PUBLIC_FILE).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"old");
        restore(&path, None, MODE_PUBLIC_FILE).unwrap();
        assert_eq!(read_opt(&path).unwrap(), None);
        assert!(!remove_opt(&path).unwrap());
    }

    #[test]
    fn a_failed_write_leaves_the_old_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("missing-dir/f");
        assert!(write_atomic(&path, b"x", MODE_PUBLIC_FILE).is_err());
        assert_eq!(read_opt(&path).unwrap(), None);
    }
}
