//! Reusing a server that is already running instead of spawning a sidecar.
//!
//! The tray manager (`@syndatis-agent/server-manager`) runs one shared server
//! on a stable port and publishes `~/.synagent/server.runtime.json` describing
//! it, including that launch's `SIDECAR_AUTH_TOKEN`. When such a server is up,
//! the desktop app should join it rather than start a second one — otherwise a
//! chat opened in VS Code is invisible here, and vice versa.
//!
//! The handshake file is a claim, not proof. A crashed server leaves a stale
//! one behind, so the token is only trusted after `/api/health` answers on the
//! URL it names.

use std::path::PathBuf;
use std::time::Duration;

use serde::Deserialize;

/// How long to wait on the probe. This runs before the window appears, so it
/// must stay short: a slow answer costs startup time for every launch.
const PROBE_TIMEOUT: Duration = Duration::from_millis(1200);

const DEFAULT_SHARED_URL: &str = "http://127.0.0.1:4040";

/// A server we can join, and the credential to join it with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdoptedServer {
    pub url: String,
    pub auth_token: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeInfo {
    url: String,
    auth_token: String,
}

#[derive(Debug, Deserialize)]
struct HealthPayload {
    status: String,
}

/// Find a shared server to adopt, or `None` to fall through to the sidecar.
///
/// Order of preference:
/// 1. `SYNDATIS_SERVER_URL` — an explicit override always wins, and skips the
///    handshake file entirely (its token, if any, comes from the env too).
/// 2. The handshake file, when the server it names actually answers.
///
/// Deliberately *not* included: a bare health check on the default port with
/// no token. Something answering there that did not publish a token cannot be
/// authenticated against, so adopting it would only produce 401s.
pub fn discover() -> Option<AdoptedServer> {
    if let Ok(url) = std::env::var("SYNDATIS_SERVER_URL") {
        let url = url.trim_end_matches('/').to_string();
        if !url.is_empty() && is_healthy(&url) {
            return Some(AdoptedServer {
                url,
                auth_token: std::env::var("SYNDATIS_SERVER_TOKEN").unwrap_or_default(),
            });
        }
        return None;
    }

    let info = read_runtime_file(&runtime_file_path())?;
    is_healthy(&info.url).then_some(AdoptedServer {
        url: info.url,
        auth_token: info.auth_token,
    })
}

fn runtime_file_path() -> PathBuf {
    std::env::var("HOME")
        .map(|home| PathBuf::from(home).join(".synagent"))
        .unwrap_or_else(|_| PathBuf::from(".synagent"))
        .join("server.runtime.json")
}

fn read_runtime_file(path: &std::path::Path) -> Option<RuntimeInfo> {
    let text = std::fs::read_to_string(path).ok()?;
    let info: RuntimeInfo = serde_json::from_str(&text).ok()?;
    // A file naming no URL or carrying no token is not adoptable: without the
    // token the frontend's POST /api/sessions handshake has nothing to send.
    (!info.url.is_empty() && !info.auth_token.is_empty()).then_some(info)
}

fn is_healthy(base_url: &str) -> bool {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(PROBE_TIMEOUT))
        .build()
        .into();
    let Ok(mut response) = agent.get(&format!("{base_url}/api/health")).call() else {
        return false;
    };
    let Ok(body) = response.body_mut().read_to_string() else {
        return false;
    };
    serde_json::from_str::<HealthPayload>(&body)
        .map(|health| health.status == "ok")
        .unwrap_or(false)
}

/// The address the tray manager uses by default, for log messages.
pub fn default_shared_url() -> &'static str {
    DEFAULT_SHARED_URL
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_file(name: &str, contents: &str) -> PathBuf {
        let path = std::env::temp_dir().join(name);
        fs::write(&path, contents).expect("write temp file");
        path
    }

    #[test]
    fn reads_a_well_formed_handshake() {
        let path = temp_file(
            "syndatis-adopt-good.json",
            r#"{"url":"http://127.0.0.1:4040","host":"127.0.0.1","port":4040,
                "pid":42,"authToken":"abc123","startedAt":"2026-09-11T12:00:00Z",
                "owner":"server-manager"}"#,
        );
        let info = read_runtime_file(&path).expect("parses");
        assert_eq!(info.url, "http://127.0.0.1:4040");
        assert_eq!(info.auth_token, "abc123");
    }

    #[test]
    fn rejects_a_handshake_with_no_token() {
        let path = temp_file(
            "syndatis-adopt-tokenless.json",
            r#"{"url":"http://127.0.0.1:4040","authToken":""}"#,
        );
        assert!(read_runtime_file(&path).is_none());
    }

    #[test]
    fn rejects_a_handshake_with_no_url() {
        let path = temp_file(
            "syndatis-adopt-urlless.json",
            r#"{"url":"","authToken":"abc123"}"#,
        );
        assert!(read_runtime_file(&path).is_none());
    }

    #[test]
    fn rejects_junk_and_missing_files() {
        let path = temp_file("syndatis-adopt-junk.json", "not json at all");
        assert!(read_runtime_file(&path).is_none());
        assert!(read_runtime_file(&std::env::temp_dir().join("syndatis-adopt-absent.json")).is_none());
    }

    #[test]
    fn an_unbound_port_is_not_healthy() {
        // Port 1 is privileged and unbound; the connection fails at once.
        assert!(!is_healthy("http://127.0.0.1:1"));
    }
}
