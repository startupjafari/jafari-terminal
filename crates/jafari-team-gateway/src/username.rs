//! The SSH user name carries the target: `<os-user>%<server>`.
//!
//! `%` is the documented separator because OpenSSH passes it through
//! unchanged in `ssh -l 'deploy%web-01' gw.example` and in `User` lines of
//! `ssh_config`. `<os-user>@<server>` is accepted too (`ssh
//! deploy@web-01@gw.example` works with OpenSSH: it splits at the last
//! `@`). `<server>` is the server's name or id in the Team Server; the
//! server resolves it, the gateway only checks the shape.

use jafari_team_proto::gateway::split_target;

/// What a connection asks for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    pub os_user: String,
    pub server: String,
}

fn plain(s: &str, max: usize) -> bool {
    !s.is_empty()
        && s.len() <= max
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '$'))
}

/// `None` when the name does not name a target in the expected shape.
pub fn parse(username: &str) -> Option<Target> {
    let (os_user, server) = split_target(username)?;
    if !plain(os_user, 64) || !plain(server, 128) || os_user.starts_with('-') {
        return None;
    }
    Some(Target {
        os_user: os_user.to_owned(),
        server: server.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn targets() {
        assert_eq!(
            parse("deploy%web-01"),
            Some(Target {
                os_user: "deploy".into(),
                server: "web-01".into()
            })
        );
        assert_eq!(
            parse("deploy@db.prod").map(|t| t.server),
            Some("db.prod".into())
        );
        // A server id works as well as a name.
        assert!(parse("root%0193b3c2-77aa-7c41-a5f0-6f0d8f5c0d11").is_some());
        for bad in [
            "deploy",
            "%web",
            "deploy%",
            "de ploy%web",
            "deploy%web 01",
            "deploy%web%01",
            "-oProxyCommand%web",
            "deploy%web\n",
            "deploy%../../etc",
            "",
        ] {
            assert_eq!(parse(bad), None, "{bad:?}");
        }
        assert!(parse(&format!("{}%web", "a".repeat(65))).is_none());
    }
}
