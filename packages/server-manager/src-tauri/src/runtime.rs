//! The `~/.synagent/server.runtime.json` handshake.
//!
//! Whoever owns a running server writes this file; anything that wants to
//! *adopt* that server instead of starting its own reads it. It carries the
//! per-launch `SIDECAR_AUTH_TOKEN`, which is why it is written 0600 — the same
//! protection `api_keys.sqlite` gets, in the same directory, for the same user.
//!
//! The file is a claim, not proof: a stale one survives a crash. Readers must
//! confirm with `health::probe` before trusting it, and `clear_if_ours` drops
//! it on a clean stop.

use serde::{Deserialize, Serialize};

use crate::paths;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeInfo {
    pub url: String,
    pub host: String,
    pub port: u16,
    pub pid: u32,
    /// The server's `SIDECAR_AUTH_TOKEN` for this launch. Lets an adopting
    /// client skip the human API-key handshake, exactly as the desktop shell
    /// does for a sidecar it spawned itself.
    pub auth_token: String,
    pub started_at: String,
    /// Who wrote this file, for diagnostics.
    pub owner: String,
}

pub fn write(info: &RuntimeInfo) -> Result<(), String> {
    let path = paths::runtime_file();
    let text = serde_json::to_string_pretty(info).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| format!("{}: {e}", path.display()))?;
    restrict(&path);
    Ok(())
}

#[cfg(unix)]
fn restrict(path: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn restrict(_path: &std::path::Path) {}

pub fn read() -> Option<RuntimeInfo> {
    let text = std::fs::read_to_string(paths::runtime_file()).ok()?;
    serde_json::from_str(&text).ok()
}

/// Remove the handshake file, but only when it still describes `pid`. Guards
/// against deleting the entry of a server someone else started in between.
pub fn clear_if_ours(pid: u32) {
    if matches!(read(), Some(info) if info.pid == pid) {
        let _ = std::fs::remove_file(paths::runtime_file());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> RuntimeInfo {
        RuntimeInfo {
            url: "http://127.0.0.1:4040".into(),
            host: "127.0.0.1".into(),
            port: 4040,
            pid: 4242,
            auth_token: "deadbeef".into(),
            started_at: "2026-09-11T12:00:00Z".into(),
            owner: "server-manager".into(),
        }
    }

    #[test]
    fn serializes_with_camel_case_keys() {
        let text = serde_json::to_string(&sample()).expect("serializes");
        assert!(text.contains("\"authToken\""), "got {text}");
        assert!(text.contains("\"startedAt\""), "got {text}");
        assert!(!text.contains("auth_token"), "snake_case leaked: {text}");
    }

    #[test]
    fn round_trips() {
        let text = serde_json::to_string(&sample()).expect("serializes");
        assert_eq!(serde_json::from_str::<RuntimeInfo>(&text).expect("parses"), sample());
    }
}
