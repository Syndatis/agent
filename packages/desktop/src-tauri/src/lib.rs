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
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::Mutex;
#[cfg(desktop)]
use std::time::{Duration, Instant};

use serde::Serialize;
#[cfg(desktop)]
use tauri::{Manager, RunEvent};
use tauri::State;

/// Where the frontend talks to, and what it authenticates with.
#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServerEndpoint {
    pub url: String,
    /// Shared secret the frontend logs in with. Empty on mobile (the user
    /// provides a real key in FirstRunSetup) and for a joined server that
    /// published no token.
    pub auth_token: String,
}

/// Shared state: the server the frontend talks to, and the sidecar child
/// process when the shell started one (desktop only).
///
/// The endpoint can change while the app runs: a joined server that the tray
/// restarted has a new launch token, which `refresh_server` reads again.
pub struct SidecarState {
    #[cfg(desktop)]
    pub child: Mutex<Option<Child>>,
    pub endpoint: Mutex<ServerEndpoint>,
    /// True when the server was joined rather than started here.
    #[cfg_attr(mobile, allow(dead_code))]
    pub adopted: bool,
}

impl SidecarState {
    fn endpoint(&self) -> ServerEndpoint {
        self.endpoint.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

#[cfg(desktop)]
#[derive(Debug)]
pub enum SidecarError {
    NoFreePort,
    WorkspaceNotFound,
    ServerBundleMissing(PathBuf),
    Spawn(std::io::Error),
}

#[cfg(desktop)]
impl std::fmt::Display for SidecarError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SidecarError::NoFreePort => write!(f, "no free TCP port available"),
            SidecarError::WorkspaceNotFound => write!(
                f,
                "no Syndatis checkout found (set SYNDATIS_WORKSPACE_ROOT to the folder holding pnpm-workspace.yaml)"
            ),
            SidecarError::ServerBundleMissing(p) => {
                write!(f, "server bundle missing at {} (run `pnpm build`)", p.display())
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
    /// Per-launch secret that signs the session cookie: its own random bytes,
    /// since it protects something other than the auth token does.
    pub session_secret: String,
}

#[cfg(desktop)]
impl SidecarPlan {
    /// Build a plan from a workspace root (directory containing `packages/`).
    /// Picks a free port and the path to the compiled server entry. The server
    /// runs in `packages/server`, as the tray and the CLI run it, so the same
    /// `.env` applies whoever starts it.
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
            working_dir: workspace_root.join("packages").join("server"),
            auth_token: generate_auth_token(),
            session_secret: random_hex(32),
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
    random_hex(16)
}

/// `len` random bytes as hex (twice as many characters).
#[cfg(desktop)]
fn random_hex(len: usize) -> String {
    let mut bytes = vec![0u8; len];
    getrandom::getrandom(&mut bytes).expect("system entropy unavailable");
    let mut s = String::with_capacity(len * 2);
    for b in bytes.iter() {
        use std::fmt::Write;
        let _ = write!(&mut s, "{:02x}", b);
    }
    s
}

/// Launch the sidecar described by `plan`. Returns the running child.
///
/// On Linux the child is told to receive SIGTERM when the shell dies, so a
/// crashed or killed shell does not leave its private server running.
#[cfg(desktop)]
pub fn spawn_sidecar(plan: &SidecarPlan) -> Result<Child, SidecarError> {
    let mut cmd = Command::new(&plan.node_bin);
    cmd.arg(&plan.entry)
        .env("PORT", plan.port.to_string())
        .env("AGENT_HANDLERS_CONFIG", &plan.agent_handlers_config)
        .env("SIDECAR_AUTH_TOKEN", &plan.auth_token)
        .env("SESSION_SECRET", &plan.session_secret)
        .env("HOST", "127.0.0.1")
        .env("NODE_ENV", "production")
        // A restart re-executes the server rather than restarting whatever
        // systemd unit the desktop session runs in.
        .env("SYNDATIS_RESTART_METHOD", "reexec")
        .current_dir(&plan.working_dir)
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::process::CommandExt;
        // Safety: prctl is async-signal-safe and touches only the child.
        unsafe {
            cmd.pre_exec(|| {
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }
    cmd.spawn().map_err(SidecarError::Spawn)
}

/// Find the Syndatis checkout to run the server from: `SYNDATIS_WORKSPACE_ROOT`,
/// then upwards from this binary, then upwards from the current directory.
///
/// A desktop entry or file manager starts the app with the working directory
/// at `$HOME`, so the binary's own location (under the checkout's `target/`)
/// is the one that finds it; `pnpm tauri dev` works from either.
#[cfg(desktop)]
pub fn resolve_workspace_root() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("SYNDATIS_WORKSPACE_ROOT") {
        let path = PathBuf::from(explicit);
        if is_workspace(&path) {
            return Some(path);
        }
    }
    std::env::current_exe()
        .ok()
        .and_then(|exe| ascend_to_workspace(&exe))
        .or_else(|| std::env::current_dir().ok().and_then(|cwd| ascend_to_workspace(&cwd)))
}

/// `start` and its ancestors, nearest first, up to a depth that covers
/// `packages/desktop/src-tauri/target/release/<binary>` with room to spare.
#[cfg(desktop)]
fn ascend_to_workspace(start: &Path) -> Option<PathBuf> {
    start.ancestors().take(12).find(|dir| is_workspace(dir)).map(Path::to_path_buf)
}

#[cfg(desktop)]
fn is_workspace(dir: &Path) -> bool {
    dir.join("pnpm-workspace.yaml").is_file()
}

#[tauri::command]
fn get_server_url(state: State<'_, SidecarState>) -> String {
    state.endpoint().url
}

/// Per-launch shared secret for the server. The frontend uses this to call
/// `POST /api/sessions` once, after which the express-session cookie carries
/// auth. Empty string on mobile (no sidecar: the user provides a real key via
/// FirstRunSetup).
#[tauri::command]
fn get_api_key(state: State<'_, SidecarState>) -> String {
    state.endpoint().auth_token
}

/// Read the joined server's handshake again and return the endpoint. The tray
/// mints a new launch token each time it starts its server, so after a tray
/// restart the token read at launch is refused; the frontend calls this when
/// its login is. A server the shell started itself keeps its token across a
/// restart, so its endpoint is returned as it is.
#[tauri::command]
async fn refresh_server(state: State<'_, SidecarState>) -> Result<ServerEndpoint, String> {
    #[cfg(desktop)]
    if state.adopted {
        let found = tauri::async_runtime::spawn_blocking(adopt::discover)
            .await
            .map_err(|e| e.to_string())?;
        if let Some(found) = found {
            let fresh = ServerEndpoint { url: found.url, auth_token: found.auth_token };
            *state.endpoint.lock().unwrap_or_else(|e| e.into_inner()) = fresh.clone();
            return Ok(fresh);
        }
    }
    Ok(state.endpoint())
}

/// How long a server we stop gets to run its own shutdown (settle running
/// turns, record them for resume, flush the event journal, reap its children)
/// before it is killed. The server gives itself 15 s.
#[cfg(desktop)]
const STOP_GRACE: Duration = Duration::from_secs(20);

/// Stop the server the shell started, asking first: SIGTERM, then SIGKILL if
/// it has not exited within [`STOP_GRACE`]. A no-op for a joined server.
///
/// A Restart from the app re-executes the server: the process we started exits
/// and a detached replacement, started with our token, takes over the port.
/// That replacement is ours too, and is stopped the same way.
#[cfg(desktop)]
pub fn stop_sidecar(state: &SidecarState) {
    let child = state.child.lock().unwrap_or_else(|e| e.into_inner()).take();
    let Some(mut child) = child else {
        return;
    };
    let endpoint = state.endpoint();
    let replacement = adopt::probe(&endpoint.url)
        .and_then(|health| health.pid)
        .filter(|pid| *pid != child.id() && is_signalable_pid(*pid))
        .filter(|_| adopt::token_accepted(&endpoint.url, &endpoint.auth_token));
    match stop_gracefully(&mut child, STOP_GRACE) {
        Ok(_) => eprintln!("[shell] sidecar stopped"),
        Err(e) => eprintln!("[shell] failed to stop the sidecar: {e}"),
    }
    if let Some(pid) = replacement {
        eprintln!("[shell] stopping the server a restart started (pid {pid})");
        stop_pid_gracefully(pid, STOP_GRACE);
    }
}

/// SIGTERM a child, SIGKILL it if it has not exited within `grace`, and reap
/// it. Signalling by pid is safe here: until we reap it, the pid is still this
/// child's, even once it has exited.
#[cfg(desktop)]
fn stop_gracefully(child: &mut Child, grace: Duration) -> std::io::Result<ExitStatus> {
    if let Some(exit) = child.try_wait()? {
        return Ok(exit);
    }
    if terminate(child.id()) {
        let deadline = Instant::now() + grace;
        while Instant::now() < deadline {
            if let Some(exit) = child.try_wait()? {
                return Ok(exit);
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    let _ = child.kill();
    child.wait()
}

/// The same for a process we hold no `Child` for.
#[cfg(desktop)]
fn stop_pid_gracefully(pid: u32, grace: Duration) {
    if !terminate(pid) {
        return;
    }
    let deadline = Instant::now() + grace;
    while Instant::now() < deadline {
        if !adopt::is_alive(pid) {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    kill_hard(pid);
}

/// A pid we are willing to signal: `kill(0, _)` addresses our own process
/// group, and 1 is init.
#[cfg(desktop)]
fn is_signalable_pid(pid: u32) -> bool {
    pid > 1
}

#[cfg(all(desktop, unix))]
fn terminate(pid: u32) -> bool {
    // Safety: a plain SIGTERM to a pid this process started.
    is_signalable_pid(pid) && unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) == 0 }
}

#[cfg(all(desktop, unix))]
fn kill_hard(pid: u32) {
    if is_signalable_pid(pid) {
        // Safety: SIGKILL to a pid this process started, after SIGTERM had its time.
        unsafe {
            libc::kill(pid as libc::pid_t, libc::SIGKILL);
        }
    }
}

#[cfg(all(desktop, not(unix)))]
fn terminate(_pid: u32) -> bool {
    false
}

#[cfg(all(desktop, not(unix)))]
fn kill_hard(_pid: u32) {}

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

/// Desktop: join a shared server when one is up, else spawn the Node sidecar
/// (a child process running `@syndatis-agent/server`) and expose its URL via
/// `get_server_url`.
#[cfg(desktop)]
fn run_desktop() {
    // A shared server, if one is up, beats starting a private one.
    if let Some(shared) = adopt::discover() {
        eprintln!("[shell] adopting the shared server at {}", shared.url);
        run_tauri(SidecarState {
            child: Mutex::new(None),
            endpoint: Mutex::new(ServerEndpoint { url: shared.url, auth_token: shared.auth_token }),
            adopted: true,
        });
        return;
    }
    eprintln!(
        "[shell] no shared server at {} — starting a private sidecar",
        adopt::default_shared_url()
    );

    match start_private_sidecar() {
        Ok((child, endpoint)) => {
            eprintln!("[shell] sidecar pid={} url={}", child.id(), endpoint.url);
            run_tauri(SidecarState {
                child: Mutex::new(Some(child)),
                endpoint: Mutex::new(endpoint),
                adopted: false,
            });
        }
        Err(err) => {
            // Open the window anyway: with no server URL the frontend shows
            // its connect screen, where another server can be named.
            eprintln!("[shell] could not start the server: {err}");
            run_tauri(SidecarState {
                child: Mutex::new(None),
                endpoint: Mutex::new(ServerEndpoint::default()),
                adopted: false,
            });
        }
    }
}

#[cfg(desktop)]
fn start_private_sidecar() -> Result<(Child, ServerEndpoint), SidecarError> {
    let workspace_root = resolve_workspace_root().ok_or(SidecarError::WorkspaceNotFound)?;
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
    let plan = SidecarPlan::for_workspace(&workspace_root, handlers_config)?;
    eprintln!(
        "[shell] launching sidecar: node {} (port={}, cwd={})",
        plan.entry.display(),
        plan.port,
        plan.working_dir.display()
    );
    let child = spawn_sidecar(&plan)?;
    Ok((child, ServerEndpoint { url: plan.url(), auth_token: plan.auth_token }))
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
        .invoke_handler(tauri::generate_handler![get_server_url, get_api_key, refresh_server])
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
        endpoint: Mutex::new(ServerEndpoint::default()),
        adopted: false,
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
        .invoke_handler(tauri::generate_handler![get_server_url, get_api_key, refresh_server])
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
    fn the_workspace_is_found_from_a_binary_deep_in_target() {
        let root = std::env::temp_dir().join("syndatis-shell-ws-lookup");
        let _ = fs::remove_dir_all(&root);
        let release = root.join("packages/desktop/src-tauri/target/release");
        fs::create_dir_all(&release).unwrap();
        fs::write(root.join("pnpm-workspace.yaml"), "packages:\n  - packages/*\n").unwrap();
        assert_eq!(ascend_to_workspace(&release.join("syndatis-desktop-spike")), Some(root.clone()));
        assert_eq!(ascend_to_workspace(&std::env::temp_dir().join("syndatis-shell-nowhere")), None);
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn stopping_a_child_asks_it_first() {
        // A shell that exits 0 on SIGTERM: killed with SIGKILL it would report a signal.
        let mut child = Command::new("sh")
            .arg("-c")
            .arg("trap 'exit 0' TERM; while :; do sleep 0.05; done")
            .spawn()
            .expect("spawn sh");
        std::thread::sleep(Duration::from_millis(200));
        let status = stop_gracefully(&mut child, Duration::from_secs(5)).expect("stopped");
        assert!(status.success(), "expected a clean exit on SIGTERM, got {status:?}");
    }

    #[cfg(unix)]
    #[test]
    fn a_child_that_ignores_sigterm_is_killed_after_the_grace() {
        let mut child = Command::new("sh")
            .arg("-c")
            .arg("trap '' TERM; while :; do sleep 0.05; done")
            .spawn()
            .expect("spawn sh");
        std::thread::sleep(Duration::from_millis(200));
        let started = Instant::now();
        let status = stop_gracefully(&mut child, Duration::from_millis(500)).expect("stopped");
        assert!(!status.success());
        assert!(started.elapsed() >= Duration::from_millis(500));
    }

    #[test]
    fn refuses_to_signal_pid_zero_or_init() {
        assert!(!is_signalable_pid(0));
        assert!(!is_signalable_pid(1));
        assert!(!terminate(0));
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

    #[test]
    fn sidecar_runs_in_the_server_package_with_its_own_session_secret() {
        let tmp = std::env::temp_dir().join("syndatis-spike-plan");
        let _ = fs::remove_dir_all(&tmp);
        let entry_dir = tmp.join("packages/server/dist/src/server");
        fs::create_dir_all(&entry_dir).unwrap();
        fs::write(entry_dir.join("main.js"), "// stub\n").unwrap();
        let plan = SidecarPlan::for_workspace(&tmp, tmp.join("agent-handlers.json")).expect("plan built");
        assert_eq!(plan.working_dir, tmp.join("packages").join("server"));
        assert_eq!(plan.auth_token.len(), 32);
        assert_eq!(plan.session_secret.len(), 64);
        assert_ne!(plan.session_secret, plan.auth_token);
        let _ = fs::remove_dir_all(&tmp);
    }
}
