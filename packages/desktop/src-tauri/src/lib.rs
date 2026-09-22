//! Tauri 2 shell.
//!
//! On **desktop** the Rust shell first looks for a shared server already
//! running — the one the tray manager (`@syndatis-agent/server-manager`) owns
//! on `127.0.0.1:4040`, announced through `~/.synagent/server.runtime.json`.
//! When it finds one it *adopts* it, so sessions started in VS Code or the CLI
//! are the same sessions this window sees. Only when nothing is up does it
//! spawn the existing `@syndatis-agent/server` package as a private Node
//! sidecar child process. Either way `get_server_url` and `get_api_key` tell
//! the frontend where to talk and what to authenticate with, so nothing on
//! the frontend has to know which of the two happened.
//!
//! On **mobile** (Android/iOS) there is no Node runtime, so spawning a
//! sidecar is impossible. The `get_server_url` command returns an empty
//! string, which causes `api.ts` on the frontend to fall through to the
//! webapp branch (localStorage `syndatis.serverUrl` → `VITE_SERVER_URL` →
//! `window.location.origin`). The FirstRunSetup flow prompts the user for
//! the remote server URL on first launch.

#[cfg(desktop)]
pub mod adopt;

#[cfg(desktop)]
use std::path::{Path, PathBuf};
#[cfg(desktop)]
use std::process::{Child, Command, Stdio};
#[cfg(desktop)]
use std::sync::Mutex;

#[cfg(desktop)]
use tauri::{Manager, RunEvent};
use tauri::State;

/// Shared state holding the sidecar child process (desktop-only) and its URL.
///
/// Wrapped in a `Mutex` so the Tauri command and the shutdown hook can
/// both observe/modify it safely. On mobile the `child` slot is always
/// `None` and `url` is the empty string (the frontend falls back to
/// user-configured remote server URL).
pub struct SidecarState {
    #[cfg(desktop)]
    pub child: Mutex<Option<Child>>,
    pub url: String,
    /// Shared secret to hand to the frontend so it can auto-login
    /// against the local sidecar. Empty on mobile (no sidecar).
    pub auth_token: String,
}

#[cfg(desktop)]
#[derive(Debug)]
pub enum SidecarError {
    NoFreePort,
    ServerBundleMissing(PathBuf),
    Spawn(std::io::Error),
}

#[cfg(desktop)]
impl std::fmt::Display for SidecarError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SidecarError::NoFreePort => write!(f, "no free TCP port available"),
            SidecarError::ServerBundleMissing(p) => {
                write!(f, "server bundle missing at {}", p.display())
            }
            SidecarError::Spawn(e) => write!(f, "failed to spawn node sidecar: {e}"),
        }
    }
}

#[cfg(desktop)]
impl std::error::Error for SidecarError {}

/// Description of a sidecar we'd like to launch. Pure data so it can be
/// constructed and asserted on in tests without touching Tauri.
///
/// Desktop-only: mobile can't fork/exec `node`, so this type is gated.
#[cfg(desktop)]
#[derive(Debug)]
pub struct SidecarPlan {
    pub node_bin: String,
    pub entry: PathBuf,
    pub port: u16,
    pub agent_handlers_config: PathBuf,
    pub working_dir: PathBuf,
    /// Per-launch shared secret. Passed to the sidecar via the
    /// `SIDECAR_AUTH_TOKEN` env var and surfaced to the frontend via
    /// `invoke('get_api_key')`. Lets the desktop shell skip the human
    /// API-key handshake while still using the same auth contract.
    pub auth_token: String,
}

#[cfg(desktop)]
impl SidecarPlan {
    /// Build a plan from a workspace root (directory containing `packages/`).
    /// Picks a free port and the path to the compiled server entry.
    pub fn for_workspace(
        workspace_root: &Path,
        agent_handlers_config: PathBuf,
    ) -> Result<Self, SidecarError> {
        let port = portpicker::pick_unused_port().ok_or(SidecarError::NoFreePort)?;
        let entry = workspace_root
            .join("packages")
            .join("server")
            .join("dist")
            .join("src")
            .join("server")
            .join("main.js");
        if !entry.exists() {
            return Err(SidecarError::ServerBundleMissing(entry));
        }
        Ok(Self {
            node_bin: std::env::var("SYNDATIS_NODE_BIN").unwrap_or_else(|_| "node".to_string()),
            entry,
            port,
            agent_handlers_config,
            working_dir: workspace_root.to_path_buf(),
            auth_token: generate_auth_token(),
        })
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }
}

/// 128-bit hex token (32 chars). Used as a per-launch shared secret
/// between the Rust shell, the Node sidecar, and the frontend webview.
/// Lives only for the process lifetime; never persisted.
#[cfg(desktop)]
fn generate_auth_token() -> String {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes).expect("system entropy unavailable");
    let mut s = String::with_capacity(32);
    for b in bytes.iter() {
        use std::fmt::Write;
        let _ = write!(&mut s, "{:02x}", b);
    }
    s
}

/// Launch the sidecar described by `plan`. Returns the running child.
#[cfg(desktop)]
pub fn spawn_sidecar(plan: &SidecarPlan) -> Result<Child, SidecarError> {
    let mut cmd = Command::new(&plan.node_bin);
    cmd.arg(&plan.entry)
        .env("PORT", plan.port.to_string())
        .env("AGENT_HANDLERS_CONFIG", &plan.agent_handlers_config)
        .env("SIDECAR_AUTH_TOKEN", &plan.auth_token)
        .env("SESSION_SECRET", &plan.auth_token)
        .env("HOST", "127.0.0.1")
        .env("NODE_ENV", "production")
        .current_dir(&plan.working_dir)
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    cmd.spawn().map_err(SidecarError::Spawn)
}

/// Resolve the workspace root by walking up from the current exe / CWD looking
/// for a `pnpm-workspace.yaml`. Returns the current working directory as a
/// fallback so dev-mode (`pnpm tauri dev`, started from `packages/desktop`) works.
#[cfg(desktop)]
pub fn resolve_workspace_root() -> PathBuf {
    // `pnpm tauri dev` executes with CWD = packages/desktop/src-tauri. Walk up.
    let mut cur = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    for _ in 0..6 {
        if cur.join("pnpm-workspace.yaml").is_file() {
            return cur;
        }
        if !cur.pop() {
            break;
        }
    }
    // Fallback: best-effort -- three levels up from a typical src-tauri cwd.
    std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .ancestors()
        .nth(2)
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."))
}

#[tauri::command]
fn get_server_url(state: State<'_, SidecarState>) -> String {
    state.url.clone()
}

/// Per-launch shared secret for the local sidecar. The frontend uses
/// this to call `POST /api/sessions` once, after which the
/// express-session cookie carries auth. Empty string on mobile
/// (no sidecar — user provides a real key via FirstRunSetup).
#[tauri::command]
fn get_api_key(state: State<'_, SidecarState>) -> String {
    state.auth_token.clone()
}

/// Attempt to stop the sidecar. Best-effort: we `kill()` first then `wait()` to
/// reap the child. Errors are logged to stderr only; we never want shutdown to
/// panic.
#[cfg(desktop)]
pub fn stop_sidecar(state: &SidecarState) {
    let mut guard = match state.child.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    if let Some(mut child) = guard.take() {
        match child.kill() {
            Ok(_) => {
                let _ = child.wait();
                eprintln!("[spike] sidecar stopped");
            }
            Err(e) => eprintln!("[spike] failed to kill sidecar: {e}"),
        }
    }
}

/// Main entry point called from `main.rs`. Kept in `lib.rs` so integration
/// tests can exercise pure helpers without dragging in the full Tauri runtime.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(desktop)]
    {
        run_desktop();
    }
    #[cfg(mobile)]
    {
        run_mobile();
    }
}

/// Desktop: spawn the Node sidecar (an in-process instance of
/// `@syndatis-agent/server`) and expose its URL via `get_server_url`.
#[cfg(desktop)]
fn run_desktop() {
    // A shared server, if one is up, beats starting a private one.
    if let Some(shared) = adopt::discover() {
        eprintln!("[shell] adopting the shared server at {}", shared.url);
        let sidecar_state = SidecarState {
            child: Mutex::new(None),
            url: shared.url,
            auth_token: shared.auth_token,
        };
        run_tauri(sidecar_state);
        return;
    }
    eprintln!(
        "[shell] no shared server at {} — starting a private sidecar",
        adopt::default_shared_url()
    );

    let workspace_root = resolve_workspace_root();
    let handlers_config = std::env::var("AGENT_HANDLERS_CONFIG")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            // Default to ~/.synagent/agent-handlers.json (same dir the
            // server uses via FileService.getSynagentDir()). Fall back
            // to CWD-relative if HOME is unset.
            let home = std::env::var("HOME").map(PathBuf::from).ok();
            home.map(|h| h.join(".synagent").join("agent-handlers.json"))
                .unwrap_or_else(|| PathBuf::from(".synagent/agent-handlers.json"))
        });

    let plan = SidecarPlan::for_workspace(&workspace_root, handlers_config)
        .expect("failed to plan sidecar launch");
    eprintln!(
        "[spike] launching sidecar: node {} (port={}, cwd={})",
        plan.entry.display(),
        plan.port,
        plan.working_dir.display()
    );
    let auth_token = plan.auth_token.clone();
    let child = spawn_sidecar(&plan).expect("failed to spawn sidecar");
    let url = plan.url();
    eprintln!("[spike] sidecar pid={} url={}", child.id(), url);

    let sidecar_state = SidecarState {
        child: Mutex::new(Some(child)),
        url,
        auth_token,
    };

    run_tauri(sidecar_state);
}

/// Run the Tauri app against whichever server `state` points at.
///
/// `stop_sidecar` is a no-op when the server was adopted rather than spawned,
/// so exit is correct in both cases: we never kill a server we did not start.
#[cfg(desktop)]
fn run_tauri(state: SidecarState) {
    tauri::Builder::default()
        .manage(state)
        // Same plugin as mobile, answering "unavailable": the composer's
        // microphone button then falls back to the browser's recogniser.
        .plugin(tauri_plugin_speech::init())
        .invoke_handler(tauri::generate_handler![get_server_url, get_api_key])
        .build(tauri::generate_context!())
        .expect("failed to build Tauri app")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                if let Some(state) = app.try_state::<SidecarState>() {
                    stop_sidecar(state.inner());
                }
            }
        });
}

/// Mobile: no sidecar. `get_server_url` returns an empty string so the
/// frontend falls through to its webapp branch (localStorage +
/// `VITE_SERVER_URL` + FirstRunSetup prompt).
#[cfg(mobile)]
fn run_mobile() {
    let sidecar_state = SidecarState {
        url: String::new(),
        auth_token: String::new(),
    };

    tauri::Builder::default()
        .manage(sidecar_state)
        // Native speech-to-text for the composer's microphone button.
        .plugin(tauri_plugin_speech::init())
        // Requests from Rust, not the webview: a phone's webview may refuse a
        // LAN address for reasons of its own (private-network rules, a
        // vendor policy) that no app configuration can lift.
        .plugin(tauri_plugin_http::init())
        // Keeps the page clear of the status bar, navigation bar and keyboard.
        .plugin(tauri_plugin_android_shell::init())
        .invoke_handler(tauri::generate_handler![get_server_url, get_api_key])
        .run(tauri::generate_context!())
        .expect("failed to run Tauri mobile app");
}

#[cfg(all(test, desktop))]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn sidecar_plan_rejects_missing_server_bundle() {
        let tmp = std::env::temp_dir().join("syndatis-spike-missing");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let cfg = tmp.join("agent-handlers.json");
        fs::write(&cfg, "{\"handlers\": []}").unwrap();
        let err = SidecarPlan::for_workspace(&tmp, cfg).unwrap_err();
        match err {
            SidecarError::ServerBundleMissing(_) => {}
            other => panic!("expected ServerBundleMissing, got {other:?}"),
        }
    }

    #[test]
    fn sidecar_plan_picks_free_port_and_builds_url() {
        // Fake a workspace layout so the `entry.exists()` check passes.
        let tmp = std::env::temp_dir().join("syndatis-spike-fake-ws");
        let _ = fs::remove_dir_all(&tmp);
        let entry_dir = tmp.join("packages/server/dist/src/server");
        fs::create_dir_all(&entry_dir).unwrap();
        fs::write(entry_dir.join("main.js"), "// stub\n").unwrap();
        let cfg = tmp.join("agent-handlers.json");
        fs::write(&cfg, "{\"handlers\": []}").unwrap();

        let plan = SidecarPlan::for_workspace(&tmp, cfg).expect("plan built");
        assert!(plan.port > 1024);
        assert_eq!(plan.url(), format!("http://127.0.0.1:{}", plan.port));
        assert!(plan.entry.ends_with("packages/server/dist/src/server/main.js"));
    }

    #[test]
    fn spawn_sidecar_uses_configured_node_binary() {
        // Use `/bin/true` as a fake "node" so the spawn returns immediately.
        let tmp = std::env::temp_dir().join("syndatis-spike-spawn");
        let _ = fs::remove_dir_all(&tmp);
        let entry_dir = tmp.join("packages/server/dist/src/server");
        fs::create_dir_all(&entry_dir).unwrap();
        fs::write(entry_dir.join("main.js"), "// stub\n").unwrap();
        let cfg = tmp.join("agent-handlers.json");
        fs::write(&cfg, "{\"handlers\": []}").unwrap();

        let mut plan = SidecarPlan::for_workspace(&tmp, cfg).expect("plan built");
        plan.node_bin = "/bin/true".into();
        let mut child = spawn_sidecar(&plan).expect("spawned");
        let status = child.wait().expect("wait");
        assert!(status.success(), "/bin/true should exit 0");
    }
}
