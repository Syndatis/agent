//! Reusing a server that is already running instead of spawning a sidecar.
//!
//! The tray manager (`@syndatis-agent/server-manager`) runs one shared server
//! on a stable port and publishes `~/.synagent/server.runtime.json` describing
//! it, including that launch's `SIDECAR_AUTH_TOKEN`. A server the CLI started
//! is described the same way in `~/.synagent/cli-server.json`. When such a
//! server is up, the desktop app joins it rather than start a second one:
//! otherwise a chat opened in VS Code is invisible here, and two servers would
//! share one `~/.synagent`.
//!
//! Both files are claims, not proof. A crashed server leaves a stale one
//! behind, and something else may answer on its port later, so a claim is
//! trusted only when `/api/health` at its URL answers as the server it names:
//! the same pid (and start time) for the tray's file, the same boot for the
//! CLI's.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Deserialize;

/// How long to wait on one probe. This runs before the window appears, so it
/// must stay short: a slow answer costs startup time for every launch.
const PROBE_TIMEOUT: Duration = Duration::from_millis(1200);

/// How long to keep asking a server whose process is alive but does not answer
/// yet (starting up, or busy). Starting a second server beside it is worse
/// than a few seconds' wait.
const BUSY_RETRY_WINDOW: Duration = Duration::from_secs(8);
const BUSY_RETRY_INTERVAL: Duration = Duration::from_millis(400);

const DEFAULT_SHARED_URL: &str = "http://127.0.0.1:4040";

/// A server we can join, and the credential to join it with. An empty token
/// means the server answers but we hold no credential for it: the frontend
/// then asks the user for an API key.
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
    #[serde(default)]
    pid: Option<u32>,
    #[serde(default)]
    started_at: Option<String>,
    #[serde(default)]
    manager_pid: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CliClaim {
    url: String,
    auth_token: String,
    #[serde(default)]
    boot_id: Option<String>,
}

/// The parts of `GET /api/health` the shell reads.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    pub status: String,
    #[serde(default)]
    pub pid: Option<u32>,
    #[serde(default)]
    pub started_at: Option<String>,
    #[serde(default)]
    pub boot_id: Option<String>,
    #[serde(default)]
    pub previous_boot_id: Option<String>,
}

/// Find a shared server to adopt, or `None` to fall through to the sidecar.
///
/// Order of preference:
/// 1. `SYNDATIS_SERVER_URL`: an explicit override always wins, and skips the
///    handshake files entirely (its token, if any, comes from the env too).
/// 2. The tray's handshake file, when the server it names answers as itself.
/// 3. The CLI's claim file, when the boot it names answers.
/// 4. Anything answering health on the shared port, with no token: the user
///    is asked for a key rather than a second server being started on the
///    same `~/.synagent`.
pub fn discover() -> Option<AdoptedServer> {
    if let Ok(url) = std::env::var("SYNDATIS_SERVER_URL") {
        let url = url.trim_end_matches('/').to_string();
        if !url.is_empty() && probe(&url).is_some() {
            return Some(AdoptedServer {
                url,
                auth_token: std::env::var("SYNDATIS_SERVER_TOKEN").unwrap_or_default(),
            });
        }
        return None;
    }

    let dir = synagent_dir();
    if let Some(info) = read_runtime_file(&dir.join("server.runtime.json")) {
        if let Some(server) = adopt_runtime(&info) {
            return Some(server);
        }
    }
    if let Some(claim) = read_cli_claim(&dir.join("cli-server.json")) {
        if probe(&claim.url).is_some_and(|health| cli_claim_matches(&claim, &health)) {
            return Some(AdoptedServer {
                url: claim.url.trim_end_matches('/').to_string(),
                auth_token: claim.auth_token,
            });
        }
    }
    if probe(DEFAULT_SHARED_URL).is_some() {
        eprintln!(
            "[shell] a server answers at {DEFAULT_SHARED_URL} but no handshake file names it; joining it without a token"
        );
        return Some(AdoptedServer {
            url: DEFAULT_SHARED_URL.to_string(),
            auth_token: String::new(),
        });
    }
    None
}

/// Adopt the tray's server when it answers as the one the file names. While
/// the server's process (or the tray restarting it) is alive and nothing
/// answers yet, keep asking for a few seconds.
fn adopt_runtime(info: &RuntimeInfo) -> Option<AdoptedServer> {
    let deadline = Instant::now() + BUSY_RETRY_WINDOW;
    loop {
        if let Some(health) = probe(&info.url) {
            // Something answers. Either it is the server the file names, or
            // the file is stale and that is someone else.
            return runtime_matches(info, &health).then(|| AdoptedServer {
                url: info.url.trim_end_matches('/').to_string(),
                auth_token: info.auth_token.clone(),
            });
        }
        let claimant_alive = info.pid.is_some_and(is_alive) || info.manager_pid.is_some_and(is_alive);
        if !claimant_alive || Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(BUSY_RETRY_INTERVAL);
    }
}

/// Does `health` come from the server the runtime file names? The pid must
/// agree when both name one, and so must the start time, since a recycled pid
/// passes the pid check alone.
fn runtime_matches(info: &RuntimeInfo, health: &Health) -> bool {
    let pid_ok = match (info.pid, health.pid) {
        (Some(claimed), Some(answered)) => claimed == answered,
        _ => true,
    };
    let started_ok = match (info.started_at.as_deref(), health.started_at.as_deref()) {
        (Some(claimed), Some(answered)) if !claimed.is_empty() && !answered.is_empty() => claimed == answered,
        _ => true,
    };
    pid_ok && started_ok
}

/// Does `health` come from the boot the CLI's claim names, or from the boot
/// that replaced it? A claim with no boot id proves nothing.
fn cli_claim_matches(claim: &CliClaim, health: &Health) -> bool {
    let Some(claimed) = claim.boot_id.as_deref().filter(|id| !id.is_empty()) else {
        return false;
    };
    health.boot_id.as_deref() == Some(claimed) || health.previous_boot_id.as_deref() == Some(claimed)
}

fn synagent_dir() -> PathBuf {
    std::env::var("HOME")
        .map(|home| PathBuf::from(home).join(".synagent"))
        .unwrap_or_else(|_| PathBuf::from(".synagent"))
}

fn read_runtime_file(path: &Path) -> Option<RuntimeInfo> {
    let text = std::fs::read_to_string(path).ok()?;
    let info: RuntimeInfo = serde_json::from_str(&text).ok()?;
    // A file naming no URL or carrying no token is not adoptable: without the
    // token the frontend's POST /api/sessions handshake has nothing to send.
    (!info.url.is_empty() && !info.auth_token.is_empty()).then_some(info)
}

fn read_cli_claim(path: &Path) -> Option<CliClaim> {
    let text = std::fs::read_to_string(path).ok()?;
    let claim: CliClaim = serde_json::from_str(&text).ok()?;
    (!claim.url.is_empty() && !claim.auth_token.is_empty()).then_some(claim)
}

/// `GET /api/health` at `base_url`, or `None` when nothing (or nothing of
/// ours) answers within the probe timeout.
pub fn probe(base_url: &str) -> Option<Health> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(PROBE_TIMEOUT))
        .build()
        .into();
    let mut response = agent.get(&format!("{base_url}/api/health")).call().ok()?;
    let body = response.body_mut().read_to_string().ok()?;
    parse_health(&body)
}

fn parse_health(body: &str) -> Option<Health> {
    serde_json::from_str::<Health>(body).ok().filter(|health| health.status == "ok")
}

/// Does the server at `base_url` accept `token` as its launch token? Asked of
/// an authenticated route, so a yes means the server was started with that
/// token (a replacement a restart handed over to), not a stranger on the port.
pub fn token_accepted(base_url: &str, token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(PROBE_TIMEOUT))
        .build()
        .into();
    agent
        .get(&format!("{base_url}/api/system/status"))
        .header("x-api-key", token)
        .call()
        .is_ok()
}

/// Is a process with this pid alive? `kill(pid, 0)` checks without signalling.
#[cfg(unix)]
pub fn is_alive(pid: u32) -> bool {
    // 0 and 1 are never a server: kill(0, _) addresses our own process group.
    // Safety: signal 0 only performs the existence and permission checks.
    pid > 1 && unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
}

#[cfg(not(unix))]
pub fn is_alive(_pid: u32) -> bool {
    false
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

    fn health(pid: Option<u32>, started_at: Option<&str>, boot_id: Option<&str>) -> Health {
        Health {
            status: "ok".into(),
            pid,
            started_at: started_at.map(str::to_string),
            boot_id: boot_id.map(str::to_string),
            previous_boot_id: None,
        }
    }

    #[test]
    fn reads_a_well_formed_handshake() {
        let path = temp_file(
            "syndatis-adopt-good.json",
            r#"{"url":"http://127.0.0.1:4040","host":"127.0.0.1","port":4040,
                "pid":42,"authToken":"abc123","startedAt":"2026-09-11T12:00:00Z",
                "owner":"server-manager","managerPid":41}"#,
        );
        let info = read_runtime_file(&path).expect("parses");
        assert_eq!(info.url, "http://127.0.0.1:4040");
        assert_eq!(info.auth_token, "abc123");
        assert_eq!(info.pid, Some(42));
        assert_eq!(info.manager_pid, Some(41));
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
    fn a_stale_handshake_does_not_match_another_server() {
        let info: RuntimeInfo = serde_json::from_str(
            r#"{"url":"http://127.0.0.1:4040","authToken":"t","pid":42,"startedAt":"2026-01-01T00:00:00.000Z"}"#,
        )
        .unwrap();
        assert!(runtime_matches(&info, &health(Some(42), Some("2026-01-01T00:00:00.000Z"), None)));
        // Another process on the port.
        assert!(!runtime_matches(&info, &health(Some(99), Some("2026-01-01T00:00:00.000Z"), None)));
        // The same pid, recycled by a later process.
        assert!(!runtime_matches(&info, &health(Some(42), Some("2026-02-02T00:00:00.000Z"), None)));
        // An older health answer naming neither is taken at its word, as the CLI does.
        assert!(runtime_matches(&info, &health(None, None, None)));
    }

    #[test]
    fn a_cli_claim_matches_its_boot_or_the_one_that_replaced_it() {
        let claim: CliClaim =
            serde_json::from_str(r#"{"url":"http://127.0.0.1:4040","authToken":"t","bootId":"b1","pid":7}"#).unwrap();
        assert!(cli_claim_matches(&claim, &health(Some(7), None, Some("b1"))));
        assert!(!cli_claim_matches(&claim, &health(Some(7), None, Some("b2"))));
        let mut replaced = health(Some(8), None, Some("b2"));
        replaced.previous_boot_id = Some("b1".into());
        assert!(cli_claim_matches(&claim, &replaced));
        let unbooted: CliClaim = serde_json::from_str(r#"{"url":"http://x","authToken":"t"}"#).unwrap();
        assert!(!cli_claim_matches(&unbooted, &health(Some(7), None, Some("b1"))));
    }

    #[test]
    fn parses_health_and_refuses_other_answers() {
        let parsed = parse_health(
            r#"{"status":"ok","pid":12,"bootId":"b","startedAt":"2026-01-01T00:00:00.000Z","uptimeSeconds":3}"#,
        )
        .expect("ours");
        assert_eq!(parsed.pid, Some(12));
        assert_eq!(parsed.boot_id.as_deref(), Some("b"));
        assert!(parse_health(r#"{"status":"starting"}"#).is_none());
        assert!(parse_health("<html>").is_none());
    }

    #[test]
    fn an_unbound_port_is_not_healthy() {
        // Port 1 is privileged and unbound; the connection fails at once.
        assert!(probe("http://127.0.0.1:1").is_none());
    }

    #[test]
    fn a_dead_claimant_is_not_waited_for() {
        let info: RuntimeInfo =
            serde_json::from_str(r#"{"url":"http://127.0.0.1:1","authToken":"t","pid":0}"#).unwrap();
        let started = Instant::now();
        assert!(adopt_runtime(&info).is_none());
        assert!(started.elapsed() < BUSY_RETRY_WINDOW);
    }
}
