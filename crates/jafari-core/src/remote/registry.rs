//! Command Registry: the static list of everything the GUI may run on a
//! server. A module adds its commands here (one `static` each) and builds
//! their [`Script`](super::shell::Script)s from typed parameters next to its
//! parser; the engine refuses nothing else because nothing else can be named.

use std::time::Duration;

use serde::Serialize;
use ts_rs::TS;

/// Reads collect data and never change the server; actions change it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum CommandKind {
    Read,
    Action,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub enum Danger {
    /// Reversible and harmless (start a service, create a folder).
    Safe,
    /// Interrupts something (stop/restart a service, kill a process).
    Caution,
    /// Loses data or access (delete files, remove a container, firewall).
    Destructive,
}

#[derive(Debug)]
pub struct CommandDef {
    /// Stable dotted id: `<module>.<command>`.
    pub id: &'static str,
    /// What the user sees in the operations list and the confirmation.
    pub label: &'static str,
    pub kind: CommandKind,
    pub danger: Danger,
    /// Whole-command deadline, channel opening included.
    pub timeout: Duration,
    /// Bytes kept of stdout and of stderr each.
    pub output_limit: usize,
}

impl CommandDef {
    pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
    pub const DEFAULT_LIMIT: usize = 4 * 1024 * 1024;

    pub const fn read(id: &'static str, label: &'static str) -> Self {
        Self {
            id,
            label,
            kind: CommandKind::Read,
            danger: Danger::Safe,
            timeout: Self::DEFAULT_TIMEOUT,
            output_limit: Self::DEFAULT_LIMIT,
        }
    }

    pub const fn action(id: &'static str, label: &'static str, danger: Danger) -> Self {
        Self {
            id,
            label,
            kind: CommandKind::Action,
            danger,
            timeout: Self::DEFAULT_TIMEOUT,
            output_limit: Self::DEFAULT_LIMIT,
        }
    }

    pub const fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub const fn with_limit(mut self, limit: usize) -> Self {
        self.output_limit = limit;
        self
    }
}

/// Capability detection right after connecting (and on «Обновить»).
pub static SYSTEM_CAPABILITIES: CommandDef =
    CommandDef::read("system.capabilities", "Определение возможностей сервера")
        .with_timeout(Duration::from_secs(20))
        .with_limit(64 * 1024);

/// Every registered command (for the contract test and diagnostics).
static ALL: &[&CommandDef] = &[&SYSTEM_CAPABILITIES];

pub fn all() -> &'static [&'static CommandDef] {
    ALL
}

pub fn find(id: &str) -> Option<&'static CommandDef> {
    all().iter().copied().find(|d| d.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_are_unique_dotted_and_bounded() {
        let mut seen = std::collections::HashSet::new();
        for d in all() {
            assert!(seen.insert(d.id), "duplicate {}", d.id);
            assert!(
                d.id.contains('.')
                    && d.id
                        .chars()
                        .all(|c| c.is_ascii_lowercase() || c == '.' || c == '_')
            );
            assert!(!d.label.is_empty());
            assert!(d.timeout <= Duration::from_secs(600));
            assert!(d.output_limit <= 64 * 1024 * 1024);
            // Reads are never dangerous.
            assert!(d.kind == CommandKind::Action || d.danger == Danger::Safe);
        }
        assert!(find("system.capabilities").is_some());
        assert!(find("rm -rf /").is_none());
    }
}
