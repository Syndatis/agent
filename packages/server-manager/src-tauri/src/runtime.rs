//! The `~/.synagent/server.runtime.json` handshake.
//!
//! Whoever owns a running server writes this file; anything that wants to
//! *adopt* that server instead of starting its own reads it. It carries the
//! per-launch `SIDECAR_AUTH_TOKEN`, which is why it is created 0600 — the same
//! protection `api_keys.sqlite` gets, in the same directory, for the same user.
//!
//! The file is a claim, not proof: a stale one survives a crash. Readers must
//! confirm with `health::probe` before trusting it, and `clear_at` drops
//! it on a clean stop.

use serde::{Deserialize, Serialize};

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
    /// The pid of the manager that wrote the file. Another manager reclaims
    /// the server only once this one is gone. Absent in files written by
    /// older builds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manager_pid: Option<u32>,
}

/// Write the handshake at `path` (`paths::runtime_file()` outside tests): to
/// a temporary file created 0600, then renamed over the old one, so the token
/// is never readable by others and a reader never sees half a file.
pub fn write_at(path: &std::path::Path, info: &RuntimeInfo) -> Result<(), String> {
    use std::io::Write;
    let text = serde_json::to_string_pretty(info).map_err(|e| e.to_string())?;
    let temp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    let _ = std::fs::remove_file(&temp);
    let result = create_private(&temp)
        .and_then(|mut file| file.write_all(text.as_bytes()).and_then(|()| file.sync_all()))
        .and_then(|()| std::fs::rename(&temp, path));
    if let Err(error) = result {
        let _ = std::fs::remove_file(&temp);
        return Err(format!("{}: {error}", path.display()));
    }
    Ok(())
}

#[cfg(unix)]
fn create_private(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)
}

#[cfg(not(unix))]
fn create_private(path: &std::path::Path) -> std::io::Result<std::fs::File> {
    std::fs::OpenOptions::new().write(true).create_new(true).open(path)
}

pub fn read_at(path: &std::path::Path) -> Option<RuntimeInfo> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

/// Remove the handshake file, but only when it still describes `pid`. Guards
/// against deleting the entry of a server someone else started in between.
pub fn clear_at(path: &std::path::Path, pid: u32) {
    if matches!(read_at(path), Some(info) if info.pid == pid) {
        let _ = std::fs::remove_file(path);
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
            manager_pid: Some(77),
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
        assert!(text.contains("\"managerPid\":77"), "got {text}");
        assert_eq!(serde_json::from_str::<RuntimeInfo>(&text).expect("parses"), sample());
    }

    #[test]
    fn a_file_from_an_older_build_has_no_manager_pid() {
        let old = r#"{"url":"http://127.0.0.1:4040","host":"127.0.0.1","port":4040,"pid":4242,
            "authToken":"deadbeef","startedAt":"2026-09-11T12:00:00Z","owner":"server-manager"}"#;
        assert_eq!(serde_json::from_str::<RuntimeInfo>(old).expect("parses").manager_pid, None);
    }

    #[cfg(unix)]
    #[test]
    fn the_file_is_private_from_creation_and_replaced_whole() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target/test-scratch")
            .join(format!("runtime-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        let path = dir.join("server.runtime.json");
        std::fs::write(&path, "stale, world-readable").expect("stale file");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).expect("chmod");

        write_at(&path, &sample()).expect("written");
        let mode = std::fs::metadata(&path).expect("stat").permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "a rename replaces the old inode and its mode");
        assert_eq!(read_at(&path), Some(sample()));
        let leftovers: Vec<_> = std::fs::read_dir(&dir).expect("list").filter_map(|e| e.ok()).collect();
        assert_eq!(leftovers.len(), 1, "no temporary file is left behind");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
