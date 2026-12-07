//! The remote side: an SFTP session on an SSH connection.

use std::sync::Arc;

use russh_sftp::client::SftpSession;
use russh_sftp::protocol::FileType;
use tokio::io::{AsyncRead, AsyncWrite};

use crate::local::sort;
use crate::paths::{join_remote, name_remote, normalize_remote, parent_remote, safe_name};
use crate::{EntryKind, FileEntry, MAX_LIST, SftpError, SftpResult};

/// One SFTP session. Cheap to clone; all clones share the channel.
#[derive(Clone)]
pub struct RemoteFs {
    sftp: Arc<SftpSession>,
    home: String,
}

impl std::fmt::Debug for RemoteFs {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoteFs")
            .field("home", &self.home)
            .finish()
    }
}

fn kind(t: FileType) -> EntryKind {
    match t {
        FileType::Dir => EntryKind::Dir,
        FileType::File => EntryKind::File,
        FileType::Symlink => EntryKind::Symlink,
        FileType::Other => EntryKind::Other,
    }
}

fn entry(path: &str, meta: &russh_sftp::client::fs::Metadata) -> FileEntry {
    let k = kind(meta.file_type());
    FileEntry {
        name: name_remote(path).to_owned(),
        path: path.to_owned(),
        kind: k,
        size: if k == EntryKind::File {
            meta.size.unwrap_or(0)
        } else {
            0
        },
        modified: meta.mtime.map(i64::from),
        permissions: meta.permissions.map(|p| p & 0o7777),
        link_target: None,
    }
}

impl RemoteFs {
    /// Starts SFTP over a channel stream (from `jafari_ssh::Connection::sftp_stream`).
    pub async fn connect<S>(stream: S) -> SftpResult<Self>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let config = russh_sftp::client::Config {
            request_timeout_secs: 30,
            ..Default::default()
        };
        let sftp = SftpSession::new_with_config(stream, config)
            .await
            .map_err(|e| SftpError::from_sftp("sftp", e))?;
        let home = sftp.canonicalize(".").await.unwrap_or_else(|_| "/".into());
        Ok(Self {
            sftp: Arc::new(sftp),
            home,
        })
    }

    pub fn home(&self) -> &str {
        &self.home
    }

    pub(crate) fn session(&self) -> &SftpSession {
        &self.sftp
    }

    pub async fn list(&self, dir: &str) -> SftpResult<Vec<FileEntry>> {
        let dir = normalize_remote(dir)?;
        let rd = self
            .sftp
            .read_dir(dir.clone())
            .await
            .map_err(|e| SftpError::from_sftp(&dir, e))?;
        let mut out = Vec::new();
        for e in rd {
            let name = e.file_name();
            // A hostile server could list "../x" or "a/b": such entries are
            // hidden instead of becoming a path outside `dir`.
            let Ok(path) = join_remote(&dir, &name) else {
                if name != "." && name != ".." {
                    tracing::warn!(dir = %dir, name = ?name, "skipping unsafe remote file name");
                }
                continue;
            };
            let mut fe = entry(&path, &e.metadata());
            if fe.kind == EntryKind::Symlink {
                fe.link_target = self.sftp.read_link(path.clone()).await.ok();
            }
            out.push(fe);
            if out.len() >= MAX_LIST {
                break;
            }
        }
        sort(&mut out);
        Ok(out)
    }

    /// `lstat`: links are reported as links.
    pub async fn stat(&self, path: &str) -> SftpResult<FileEntry> {
        let path = normalize_remote(path)?;
        let meta = self
            .sftp
            .symlink_metadata(path.clone())
            .await
            .map_err(|e| SftpError::from_sftp(&path, e))?;
        Ok(entry(&path, &meta))
    }

    pub async fn exists(&self, path: &str) -> SftpResult<bool> {
        match self.stat(path).await {
            Ok(_) => Ok(true),
            Err(SftpError::NotFound(_)) => Ok(false),
            Err(e) => Err(e),
        }
    }

    pub async fn mkdir(&self, dir: &str, name: &str) -> SftpResult<String> {
        let path = join_remote(dir, name)?;
        if self.exists(&path).await? {
            return Err(SftpError::Exists(path));
        }
        self.sftp
            .create_dir(path.clone())
            .await
            .map_err(|e| SftpError::from_sftp(&path, e))?;
        Ok(path)
    }

    /// Creates `path` and missing parents (like `mkdir -p`).
    pub async fn mkdir_all(&self, path: &str) -> SftpResult<()> {
        let path = normalize_remote(path)?;
        let mut current = String::new();
        for seg in path.split('/').filter(|s| !s.is_empty()) {
            current = format!("{current}/{seg}");
            match self.stat(&current).await {
                Ok(e) if e.kind == EntryKind::Dir => continue,
                Ok(_) => return Err(SftpError::Exists(current)),
                Err(SftpError::NotFound(_)) => self
                    .sftp
                    .create_dir(current.clone())
                    .await
                    .map_err(|e| SftpError::from_sftp(&current, e))?,
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    pub async fn rename(&self, path: &str, new_name: &str) -> SftpResult<String> {
        let from = normalize_remote(path)?;
        let to = join_remote(&parent_remote(&from), safe_name(new_name)?)?;
        if self.exists(&to).await? {
            return Err(SftpError::Exists(to));
        }
        self.sftp
            .rename(from.clone(), to.clone())
            .await
            .map_err(|e| SftpError::from_sftp(&from, e))?;
        Ok(to)
    }

    /// Moves `from` over `to`, replacing it (used to finish a transfer).
    pub(crate) async fn replace(&self, from: &str, to: &str) -> SftpResult<()> {
        // posix-rename@openssh.com replaces atomically; plain SFTPv3 rename refuses.
        match self.sftp.posix_rename(from.to_owned(), to.to_owned()).await {
            Ok(true) => return Ok(()),
            Ok(false) => {}
            Err(e) => return Err(SftpError::from_sftp(to, e)),
        }
        if self.exists(to).await? {
            self.sftp
                .remove_file(to.to_owned())
                .await
                .map_err(|e| SftpError::from_sftp(to, e))?;
        }
        self.sftp
            .rename(from.to_owned(), to.to_owned())
            .await
            .map_err(|e| SftpError::from_sftp(to, e))
    }

    /// Deletes a file, a link (never its target) or a whole directory tree.
    pub async fn remove(&self, path: &str) -> SftpResult<()> {
        let path = normalize_remote(path)?;
        if path == "/" {
            return Err(SftpError::InvalidPath("refusing to delete /".into()));
        }
        let e = self.stat(&path).await?;
        if e.kind == EntryKind::Dir {
            // Iterative post-order walk; links inside are removed as files.
            let mut stack = vec![(path.clone(), false)];
            while let Some((dir, visited)) = stack.pop() {
                if visited {
                    self.sftp
                        .remove_dir(dir.clone())
                        .await
                        .map_err(|e| SftpError::from_sftp(&dir, e))?;
                    continue;
                }
                let children = self.list(&dir).await?;
                // `list` stops at MAX_LIST entries: a bigger directory is
                // listed again once this batch is gone, then removed.
                stack.push((dir.clone(), children.len() < MAX_LIST));
                for child in children {
                    if child.kind == EntryKind::Dir {
                        stack.push((child.path, false));
                    } else {
                        self.sftp
                            .remove_file(child.path.clone())
                            .await
                            .map_err(|e| SftpError::from_sftp(&child.path, e))?;
                    }
                }
            }
            Ok(())
        } else {
            self.sftp
                .remove_file(path.clone())
                .await
                .map_err(|e| SftpError::from_sftp(&path, e))
        }
    }

    pub async fn chmod(&self, path: &str, mode: u32) -> SftpResult<()> {
        let path = normalize_remote(path)?;
        let mut attrs = russh_sftp::client::fs::Metadata::empty();
        attrs.permissions = Some(mode & 0o7777);
        self.sftp
            .set_metadata(path.clone(), attrs)
            .await
            .map_err(|e| SftpError::from_sftp(&path, e))
    }

    /// Owner and group ids of `path` (not following a link), when the
    /// server reports them.
    pub(crate) async fn owner(&self, path: &str) -> SftpResult<(Option<u32>, Option<u32>)> {
        let path = normalize_remote(path)?;
        let meta = self
            .sftp
            .symlink_metadata(path.clone())
            .await
            .map_err(|e| SftpError::from_sftp(&path, e))?;
        Ok((meta.uid, meta.gid))
    }

    /// Sets owner and group; only root (or the owner, for a group it is in)
    /// may, so callers treat a refusal as "cannot keep the owner".
    pub(crate) async fn chown(&self, path: &str, uid: u32, gid: u32) -> SftpResult<()> {
        let path = normalize_remote(path)?;
        let mut attrs = russh_sftp::client::fs::Metadata::empty();
        attrs.uid = Some(uid);
        attrs.gid = Some(gid);
        self.sftp
            .set_metadata(path.clone(), attrs)
            .await
            .map_err(|e| SftpError::from_sftp(&path, e))
    }

    /// The real path behind `path` (links resolved by the server).
    pub(crate) async fn resolve(&self, path: &str) -> SftpResult<String> {
        let path = normalize_remote(path)?;
        let real = self
            .sftp
            .canonicalize(path.clone())
            .await
            .map_err(|e| SftpError::from_sftp(&path, e))?;
        normalize_remote(&real)
    }

    /// Best-effort removal of a temporary file.
    pub(crate) async fn discard(&self, path: &str) {
        let _ = self.sftp.remove_file(path.to_owned()).await;
    }
}
