//! Repository paths the user added, per SSH profile
//! (`<data>/server-tools/git-repos.json`: `{ "<profileId>": ["/srv/app"] }`).

use std::collections::BTreeMap;
use std::path::PathBuf;

use crate::CoreResult;
use crate::remote::jsonstore;

type Repos = BTreeMap<String, Vec<String>>;

/// Most paths kept per server.
const MAX_PER_PROFILE: usize = 200;

fn path(data_dir: &std::path::Path) -> PathBuf {
    jsonstore::file(data_dir, "git-repos.json")
}

pub async fn repos(data_dir: PathBuf, profile_id: String) -> CoreResult<Vec<String>> {
    let all: Repos = jsonstore::load(path(&data_dir)).await?;
    Ok(all.get(&profile_id).cloned().unwrap_or_default())
}

pub async fn add_repo(
    data_dir: PathBuf,
    profile_id: String,
    repo: String,
) -> CoreResult<Vec<String>> {
    jsonstore::update(path(&data_dir), move |all: &mut Repos| {
        let list = all.entry(profile_id).or_default();
        if !list.contains(&repo) {
            list.push(repo);
        }
        if list.len() > MAX_PER_PROFILE {
            list.drain(..list.len() - MAX_PER_PROFILE);
        }
        Ok(list.clone())
    })
    .await
}

pub async fn remove_repo(
    data_dir: PathBuf,
    profile_id: String,
    repo: String,
) -> CoreResult<Vec<String>> {
    jsonstore::update(path(&data_dir), move |all: &mut Repos| {
        let list = all.entry(profile_id.clone()).or_default();
        list.retain(|r| r != &repo);
        let out = list.clone();
        if out.is_empty() {
            all.remove(&profile_id);
        }
        Ok(out)
    })
    .await
}
