//! Small JSON files under the data directory for per-server tool settings
//! (Git repositories the user added, saved database connections): no
//! SQLite migration (MODERNIZATION_PLAN.md §3 — a v7 schema would make the
//! database unreadable for older builds), no secrets (those live only in
//! jafari-security), written atomically (temp file + rename).

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::{CoreError, CoreResult};

/// Serializes read-modify-write of these files inside the process.
static LOCK: Mutex<()> = Mutex::new(());

pub fn file(data_dir: &Path, name: &str) -> PathBuf {
    data_dir.join("server-tools").join(name)
}

/// Reads `path` (missing or unreadable JSON → the default: a broken file
/// must not lock the user out of the module; it is replaced on next write).
fn read<T: DeserializeOwned + Default>(path: &Path) -> T {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            tracing::warn!(file = %path.display(), error = %e, "unreadable tool settings, starting empty");
            T::default()
        }),
        Err(_) => T::default(),
    }
}

fn write<T: Serialize>(path: &Path, value: &T) -> CoreResult<()> {
    let dir = path
        .parent()
        .ok_or_else(|| CoreError::Internal("no parent directory".into()))?;
    std::fs::create_dir_all(dir).map_err(|e| CoreError::Internal(e.to_string()))?;
    let tmp = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec_pretty(value).map_err(|e| CoreError::Internal(e.to_string()))?;
    std::fs::write(&tmp, bytes).map_err(|e| CoreError::Internal(e.to_string()))?;
    std::fs::rename(&tmp, path).map_err(|e| CoreError::Internal(e.to_string()))
}

/// Reads the file off the async workers.
pub async fn load<T>(path: PathBuf) -> CoreResult<T>
where
    T: DeserializeOwned + Default + Send + 'static,
{
    tokio::task::spawn_blocking(move || {
        let _g = LOCK.lock().unwrap_or_else(|p| p.into_inner());
        read::<T>(&path)
    })
    .await
    .map_err(|e| CoreError::Internal(e.to_string()))
}

/// Read, change, write — under the lock, off the async workers. `f`'s
/// result is returned.
pub async fn update<T, R, F>(path: PathBuf, f: F) -> CoreResult<R>
where
    T: DeserializeOwned + Serialize + Default + Send + 'static,
    R: Send + 'static,
    F: FnOnce(&mut T) -> CoreResult<R> + Send + 'static,
{
    tokio::task::spawn_blocking(move || {
        let _g = LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let mut value = read::<T>(&path);
        let r = f(&mut value)?;
        write(&path, &value)?;
        Ok(r)
    })
    .await
    .map_err(|e| CoreError::Internal(e.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    #[tokio::test]
    async fn round_trip_and_broken_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = file(dir.path(), "t.json");
        let v: BTreeMap<String, u32> = load(path.clone()).await.unwrap();
        assert!(v.is_empty());
        let n = update(path.clone(), |m: &mut BTreeMap<String, u32>| {
            m.insert("a".into(), 1);
            Ok(m.len())
        })
        .await
        .unwrap();
        assert_eq!(n, 1);
        let v: BTreeMap<String, u32> = load(path.clone()).await.unwrap();
        assert_eq!(v["a"], 1);
        std::fs::write(&path, b"{not json").unwrap();
        let v: BTreeMap<String, u32> = load(path.clone()).await.unwrap();
        assert!(v.is_empty());
    }
}
