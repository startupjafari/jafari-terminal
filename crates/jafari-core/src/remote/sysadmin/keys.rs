//! SSH authorized keys of an account (ТЗ §16 «Управление SSH Authorized
//! Keys»): `~/.ssh/authorized_keys` read, a key appended, a key removed.
//! Public keys are not secrets: the key line is on the command line, so the
//! confirmation shows exactly which key is added or removed.

use std::time::Duration;

use serde::Serialize;
use ts_rs::TS;

use super::{check_account, checksum, has_section, section, sections};
use crate::remote::registry::{CommandDef, Danger};
use crate::remote::shell::{Cmd, Script, check_abs_path};
use crate::{CoreError, CoreResult};

pub static KEYS_READ: CommandDef = CommandDef::read("users.keys", "Ключи SSH пользователя")
    .with_timeout(Duration::from_secs(15))
    .with_limit(1024 * 1024);
/// Grants login access.
pub static KEYS_ADD: CommandDef =
    CommandDef::action("users.keys_add", "Добавление ключа SSH", Danger::Caution);
/// Takes login access away (possibly the user's own).
pub static KEYS_REMOVE: CommandDef = CommandDef::action(
    "users.keys_remove",
    "Удаление ключа SSH",
    Danger::Destructive,
);

/// The longest key line accepted (an RSA-16384 key with options fits).
pub const MAX_KEY_LINE: usize = 16 * 1024;

fn paths(home: &str) -> CoreResult<(String, String)> {
    check_abs_path("home", home)?;
    let home = home.trim_end_matches('/');
    let dir = format!("{home}/.ssh");
    let file = format!("{dir}/authorized_keys");
    Ok((dir, file))
}

/// Reads `<home>/.ssh/authorized_keys`. A home or `.ssh` the login user
/// cannot enter is reported as «permission denied», not as «no keys».
pub fn read_script(home: &str) -> CoreResult<Script> {
    let (dir, file) = paths(home)?;
    Ok(Script::new()
        .cmd(Cmd::new("set").flag("--").arg(&file)?.arg(&dir)?.arg(home)?)
        .raw(";")
        .raw("for d in \"$3\" \"$2\"; do if [ -d \"$d\" ] && [ ! -x \"$d\" ]; then echo \"$d: Permission denied\" >&2; exit 1; fi; done;")
        .raw("if [ -e \"$1\" ]; then echo @@jt:keys; cat -- \"$1\" || exit 1; else echo @@jt:none; fi;")
        .raw("echo @@jt:end"))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AuthorizedKey {
    /// The exact line (what removal matches).
    pub line: String,
    /// `ssh-ed25519`, `ecdsa-sha2-nistp256`, `sk-ssh-ed25519@openssh.com` …
    pub key_type: String,
    /// `SHA256:…`; none when the key blob does not parse.
    pub fingerprint: Option<String>,
    pub comment: String,
    /// `from="10.0.0.0/8",no-pty` …
    pub options: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AuthorizedKeys {
    pub path: String,
    pub exists: bool,
    pub keys: Vec<AuthorizedKey>,
    /// Lines that are neither keys nor comments.
    pub invalid: Vec<String>,
    pub checksum: String,
}

/// Splits on whitespace outside double quotes (options may hold quoted
/// values with spaces: `command="echo hi"`).
fn tokens(line: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut start: Option<usize> = None;
    let mut quoted = false;
    let mut escaped = false;
    for (i, c) in line.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match c {
            '\\' if quoted => escaped = true,
            '"' => {
                quoted = !quoted;
                start.get_or_insert(i);
            }
            c if c.is_whitespace() && !quoted => {
                if let Some(s) = start.take() {
                    out.push((s, i));
                }
            }
            _ => {
                start.get_or_insert(i);
            }
        }
    }
    if let Some(s) = start {
        out.push((s, line.len()));
    }
    out
}

fn is_key_type(t: &str) -> bool {
    t.starts_with("ssh-")
        || t.starts_with("ecdsa-sha2-")
        || t.starts_with("sk-ssh-")
        || t.starts_with("sk-ecdsa-")
}

/// One `authorized_keys` line; `None` for blanks and comments, `Err` for
/// something else.
pub fn parse_line(line: &str) -> Option<Result<AuthorizedKey, ()>> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }
    let toks = tokens(trimmed);
    let at = toks
        .iter()
        .position(|&(s, e)| is_key_type(&trimmed[s..e]))
        .filter(|&i| i + 1 < toks.len());
    let Some(i) = at else {
        return Some(Err(()));
    };
    let (ts, te) = toks[i];
    let (bs, be) = toks[i + 1];
    let options = if i == 0 {
        String::new()
    } else {
        trimmed[..toks[i - 1].1].to_owned()
    };
    let comment = toks
        .get(i + 2)
        .map(|&(s, _)| trimmed[s..].trim().to_owned())
        .unwrap_or_default();
    Some(Ok(AuthorizedKey {
        line: line.trim_end_matches('\r').to_owned(),
        key_type: trimmed[ts..te].to_owned(),
        fingerprint: jafari_ssh::public_key_fingerprint(&trimmed[bs..be]),
        comment,
        options,
    }))
}

pub fn parse(home: &str, output: &str) -> CoreResult<AuthorizedKeys> {
    let (_, file) = paths(home)?;
    let s = sections(output);
    if !has_section(&s, "end") {
        return Err(CoreError::domain(
            "sysadmin.failed",
            "the key list was cut off",
        ));
    }
    let lines = section(&s, "keys");
    let mut keys = Vec::new();
    let mut invalid = Vec::new();
    for l in lines {
        match parse_line(l) {
            Some(Ok(k)) => keys.push(k),
            Some(Err(())) => invalid.push((*l).to_owned()),
            None => {}
        }
    }
    let text = lines.join("\n");
    Ok(AuthorizedKeys {
        path: file,
        exists: has_section(&s, "keys"),
        keys,
        invalid,
        checksum: checksum(&text),
    })
}

/// Checks a key line the user pasted: one line, a known type, a blob that
/// parses as a public key.
pub fn check_new_key(line: &str) -> CoreResult<AuthorizedKey> {
    let line = line.trim();
    if line.len() > MAX_KEY_LINE || line.contains(['\n', '\r', '\0']) {
        return Err(CoreError::invalid("key", "one line, at most 16 KiB"));
    }
    match parse_line(line) {
        Some(Ok(k)) if k.fingerprint.is_some() => Ok(k),
        _ => Err(CoreError::invalid("key", "not an OpenSSH public key")),
    }
}

/// Appends `key` (creating `.ssh` 700 and the file 600, owned by `user`,
/// when missing).
pub fn add_script(user: &str, home: &str, key: &str) -> CoreResult<Script> {
    check_account("user", user)?;
    let k = check_new_key(key)?;
    let (dir, file) = paths(home)?;
    Ok(Script::new()
        .cmd(
            Cmd::new("set")
                .flag("--")
                .arg(&dir)?
                .arg(&file)?
                .arg(format!("{user}:"))?
                .arg(k.line.trim())?,
        )
        .raw(";")
        .raw("if [ ! -d \"$1\" ]; then mkdir -m 700 -- \"$1\" && chown -- \"$3\" \"$1\" || exit 1; fi;")
        .raw("if [ ! -e \"$2\" ]; then (umask 077 && : > \"$2\") && chown -- \"$3\" \"$2\" || exit 1; fi;")
        .raw("if grep -qxF -e \"$4\" -- \"$2\"; then echo 'already present' >&2; exit 3; fi;")
        .raw("if [ -s \"$2\" ] && [ -n \"$(tail -c 1 -- \"$2\")\" ]; then echo >> \"$2\" || exit 1; fi;")
        .raw("printf '%s\\n' \"$4\" >> \"$2\""))
}

/// Removes every line equal to `line`, keeping the file's owner and mode.
pub fn remove_script(home: &str, line: &str) -> CoreResult<Script> {
    let (_, file) = paths(home)?;
    if line.trim().is_empty() || line.len() > MAX_KEY_LINE {
        return Err(CoreError::invalid("key", "empty or too long"));
    }
    Ok(Script::new()
        .cmd(Cmd::new("set").flag("--").arg(&file)?.arg(line)?)
        .raw(";")
        .raw("jt_t=$(mktemp \"$1.XXXXXX\") || exit 1;")
        .raw("grep -vxF -e \"$2\" -- \"$1\" > \"$jt_t\"; jt_c=$?;")
        .raw("if [ $jt_c -gt 1 ]; then rm -f -- \"$jt_t\"; exit 1; fi;")
        .raw("cat -- \"$jt_t\" > \"$1\"; jt_c=$?; rm -f -- \"$jt_t\"; exit $jt_c"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ED: &str = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEAqGetR5we5Cf3dzZRSehqjhGtoC4VML8k0b7yVd+Al alice@laptop";

    #[test]
    fn parses_keys_options_and_garbage() {
        let out = format!(
            "@@jt:keys\n# deploy keys\n{ED}\nfrom=\"10.0.0.0/8\",command=\"echo hi there\" {ED}\nnot a key\nssh-rsa NOTBASE64 x\n\n@@jt:end\n"
        );
        let k = parse("/home/alice", &out).unwrap();
        assert!(k.exists);
        assert_eq!(k.path, "/home/alice/.ssh/authorized_keys");
        assert_eq!(k.keys.len(), 3);
        assert_eq!(k.keys[0].key_type, "ssh-ed25519");
        assert!(
            k.keys[0]
                .fingerprint
                .as_deref()
                .unwrap()
                .starts_with("SHA256:")
        );
        assert_eq!(k.keys[0].comment, "alice@laptop");
        assert_eq!(
            k.keys[1].options,
            "from=\"10.0.0.0/8\",command=\"echo hi there\""
        );
        assert_eq!(k.keys[1].fingerprint, k.keys[0].fingerprint);
        assert_eq!(k.keys[2].fingerprint, None);
        assert_eq!(k.invalid, ["not a key"]);
        let none = parse("/home/alice/", "@@jt:none\n@@jt:end\n").unwrap();
        assert!(!none.exists && none.keys.is_empty());
        assert!(parse("/home/alice", "@@jt:keys\nssh-ed").is_err());
    }

    #[test]
    fn new_keys_are_checked() {
        assert!(check_new_key(ED).is_ok());
        assert!(check_new_key(&format!("{ED}\nssh-ed25519 AAAA")).is_err());
        assert!(check_new_key("ssh-ed25519 AAAAbroken").is_err());
        assert!(check_new_key("hello").is_err());
    }

    #[test]
    fn scripts_quote_everything() {
        let add = add_script("alice", "/home/alice", ED).unwrap().body();
        assert!(add.starts_with(&format!(
            "set -- /home/alice/.ssh /home/alice/.ssh/authorized_keys alice: '{ED}' ;"
        )));
        assert!(add_script("a;b", "/home/alice", ED).is_err());
        assert!(add_script("alice", "home", ED).is_err());
        let rm = remove_script("/home/alice", "ssh-ed25519 AAAA x'y")
            .unwrap()
            .body();
        assert!(
            rm.starts_with(r"set -- /home/alice/.ssh/authorized_keys 'ssh-ed25519 AAAA x'\''y' ;")
        );
        assert!(remove_script("/home/alice", " ").is_err());
    }

    /// Add and remove against a real `sh` in a temp dir.
    #[cfg(unix)]
    #[test]
    fn add_and_remove_on_a_real_shell() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().to_str().unwrap().to_owned();
        let me = String::from_utf8(
            std::process::Command::new("id")
                .arg("-un")
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap()
        .trim()
        .to_owned();
        let run = |s: Script| {
            std::process::Command::new("sh")
                .arg("-c")
                .arg(s.body())
                .output()
                .unwrap()
        };
        let out = run(add_script(&me, &home, ED).unwrap());
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let file = dir.path().join(".ssh/authorized_keys");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), format!("{ED}\n"));
        // A second add of the same key is refused.
        assert_eq!(
            run(add_script(&me, &home, ED).unwrap()).status.code(),
            Some(3)
        );
        // A file without a final newline gets one before the new key.
        std::fs::write(&file, "# keep\nssh-ed25519 AAAA other").unwrap();
        assert!(run(add_script(&me, &home, ED).unwrap()).status.success());
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            format!("# keep\nssh-ed25519 AAAA other\n{ED}\n")
        );
        assert!(run(remove_script(&home, ED).unwrap()).status.success());
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            "# keep\nssh-ed25519 AAAA other\n"
        );
        // Removing the last line leaves an empty file, not an error.
        assert!(
            run(remove_script(&home, "# keep").unwrap())
                .status
                .success()
        );
        assert!(
            run(remove_script(&home, "ssh-ed25519 AAAA other").unwrap())
                .status
                .success()
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "");
    }
}
