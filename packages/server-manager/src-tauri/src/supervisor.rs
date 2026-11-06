//! Starting, stopping and observing the Node server process.
//!
//! The manager distinguishes a server it launched from one that was already
//! running (a `pnpm server:dev`, or the desktop app's own sidecar on the same
//! port). It will never kill a server it did not start: `stop` on an adopted
//! server is refused rather than silently reaching for someone else's pid.

use std::fs::OpenOptions;
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::health::{self, Health};
use crate::paths;
use crate::process;
use crate::runtime::{self, RuntimeInfo};
use crate::settings::Settings;

/// How long `start` waits for the server to answer its health probe before
/// giving up. Cold starts load MCP servers and restore sessions, so this is
/// generous; the tray shows `Starting` throughout.
const START_TIMEOUT: Duration = Duration::from_secs(60);
const PROBE_TIMEOUT: Duration = Duration::from_millis(1500);
/// How long a server we stop gets to run its own shutdown — settle running
/// turns, record them for resume after a restart, reap its MCP servers —
/// before it is killed. The same allowance a reclaimed server gets.
const STOP_GRACE: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum State {
    /// Nothing is listening on the configured host:port.
    Stopped,
    /// We spawned a child and are waiting for its first successful probe.
    Starting,
    /// Healthy, and it is our child.
    Running,
    /// Healthy, but someone else owns the process.
    Adopted,
    /// The last start attempt failed, or our child exited on its own.
    Failed,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub state: State,
    pub url: String,
    pub health: Option<Health>,
    /// Set when the failure needs explaining — a spawn error, a start that
    /// timed out, a child that exited early.
    pub message: Option<String>,
    pub log_file: String,
    /// False when no workspace checkout could be found, in which case the
    /// manager can observe a server but not start one.
    pub can_start: bool,
    /// True when this server is ours only because we reclaimed it — a manager
    /// died without reaping it. Controls work, but we hold no `Child`.
    pub reclaimed: bool,
}

pub struct Supervisor {
    inner: Mutex<Inner>,
    operation: Mutex<()>,
}

struct Inner {
    child: Option<Child>,
    /// A server a previous manager started and failed to reap. Not a `Child`
    /// of this process, so it can only be signalled by pid.
    reclaimed_pid: Option<u32>,
    /// Token we passed to our own child, republished on every restart.
    auth_token: String,
    state: State,
    message: Option<String>,
}

impl Default for Supervisor {
    fn default() -> Self {
        Self::new()
    }
}

impl Supervisor {
    pub fn new() -> Self {
        Self {
            operation: Mutex::new(()),
            inner: Mutex::new(Inner {
                child: None,
                reclaimed_pid: None,
                auth_token: String::new(),
                state: State::Stopped,
                message: None,
            }),
        }
    }

    /// Current status, refreshed from a live health probe.
    ///
    /// This is also where a child that died on its own is noticed: the process
    /// is reaped, and the state becomes `Failed` rather than a stale `Running`.
    pub fn status(&self, settings: &Settings) -> Status {
        let mut inner = self.lock();
        let url = settings.base_url();

        if let Some(child) = inner.child.as_mut() {
            match child.try_wait() {
                Ok(Some(exit)) => {
                    let pid = child.id();
                    inner.child = None;
                    inner.state = State::Failed;
                    inner.message = Some(format!(
                        "The server exited on its own ({exit}). See {}.",
                        paths::server_log_file().display()
                    ));
                    runtime::clear_if_ours(pid);
                }
                Ok(None) => {}
                Err(error) => {
                    inner.message = Some(format!("could not poll the server process: {error}"));
                }
            }
        }

        let health = health::probe(&url, PROBE_TIMEOUT);

        // A live server we hold no Child for may still be ours: a previous
        // manager started it and died without reaping it. Its handshake file
        // names us as owner and names the same pid /api/health reports.
        if inner.child.is_none() {
            inner.reclaimed_pid = health.as_ref().and_then(|h| reclaimable_pid(h));
        } else {
            inner.reclaimed_pid = None;
        }

        let reclaimed = inner.reclaimed_pid.is_some();
        let ours = inner.child.is_some() || reclaimed;
        let state = match (&health, ours, inner.state) {
            (Some(_), true, _) => State::Running,
            (Some(_), false, _) => State::Adopted,
            (None, true, _) => State::Starting,
            (None, false, State::Failed) => State::Failed,
            (None, false, _) => State::Stopped,
        };
        inner.state = state;
        if matches!(state, State::Running | State::Adopted | State::Stopped) {
            inner.message = None;
        }

        Status {
            state,
            url,
            health,
            message: inner.message.clone(),
            log_file: paths::server_log_file().display().to_string(),
            can_start: resolve_entry(settings).is_ok(),
            reclaimed,
        }
    }

    /// Spawn the server and block until it answers a health probe.
    ///
    /// Refuses when something already answers on the port — adopting is the
    /// right outcome there, and a second server on a taken port would only
    /// fail to bind.
    pub fn start(&self, settings: &Settings) -> Result<Status, String> {
        let _operation = self.operation.try_lock().map_err(|_| "A server operation is already in progress.".to_string())?;
        self.start_inner(settings)
    }

    fn start_inner(&self, settings: &Settings) -> Result<Status, String> {
        let url = settings.base_url();
        if health::probe(&url, PROBE_TIMEOUT).is_some() {
            return Err(format!("A server is already listening on {url}."));
        }

        let entry = resolve_entry(settings)?;
        let workspace_root = entry
            .parent()
            .and_then(|p| p.ancestors().nth(3))
            .ok_or_else(|| "could not derive the workspace root from the server entry".to_string())?
            .to_path_buf();

        let auth_token = generate_token();
        // A distinct secret rather than the auth token again: these protect
        // different things (one authenticates a client, one signs the session
        // cookie), and the server rejects anything under 32 characters — which
        // a 16-byte token only just clears.
        let session_secret = generate_hex(32);
        let log = OpenOptions::new()
            .create(true)
            .append(true)
            .open(paths::server_log_file())
            .map_err(|e| format!("could not open the server log: {e}"))?;
        let log_err = log.try_clone().map_err(|e| format!("could not open the server log: {e}"))?;

        let child = Command::new(&settings.node_bin)
            .arg(&entry)
            .env("PORT", settings.port.to_string())
            .env("HOST", &settings.host)
            .env("SIDECAR_AUTH_TOKEN", &auth_token)
            .env("SESSION_SECRET", &session_secret)
            .env("NODE_ENV", "production")
            .current_dir(&workspace_root)
            .stdin(Stdio::null())
            .stdout(Stdio::from(log))
            .stderr(Stdio::from(log_err))
            .spawn()
            .map_err(|e| format!("could not launch `{}`: {e}", settings.node_bin))?;

        let pid = child.id();
        {
            let mut inner = self.lock();
            inner.child = Some(child);
            inner.auth_token = auth_token.clone();
            inner.state = State::Starting;
            inner.message = None;
        }

        match self.await_healthy(settings, pid) {
            Ok(health) => {
                let info = RuntimeInfo {
                    url: url.clone(),
                    host: settings.host.clone(),
                    port: settings.port,
                    pid,
                    auth_token,
                    started_at: health.started_at.clone(),
                    owner: "server-manager".into(),
                };
                if let Err(error) = runtime::write(&info) {
                    // Not fatal: the server is up and usable, only adoption by
                    // the desktop shell is lost. Say so rather than failing.
                    eprintln!("[server-manager] could not publish the runtime handshake: {error}");
                }
                Ok(self.status(settings))
            }
            Err(error) => {
                self.stop_child();
                let mut inner = self.lock();
                inner.state = State::Failed;
                inner.message = Some(error.clone());
                drop(inner);
                Err(error)
            }
        }
    }

    /// Poll until the server answers, the child dies, or we run out of patience.
    fn await_healthy(&self, settings: &Settings, pid: u32) -> Result<Health, String> {
        let url = settings.base_url();
        let deadline = Instant::now() + START_TIMEOUT;
        while Instant::now() < deadline {
            if let Some(health) = health::probe(&url, PROBE_TIMEOUT) {
                return Ok(health);
            }
            {
                let mut inner = self.lock();
                if let Some(child) = inner.child.as_mut() {
                    if let Ok(Some(exit)) = child.try_wait() {
                        inner.child = None;
                        runtime::clear_if_ours(pid);
                        return Err(format!(
                            "The server exited during startup ({exit}). See {}.",
                            paths::server_log_file().display()
                        ));
                    }
                } else {
                    return Err("The server process disappeared during startup.".into());
                }
            }
            std::thread::sleep(Duration::from_millis(400));
        }
        Err(format!(
            "The server did not become healthy within {}s. See {}.",
            START_TIMEOUT.as_secs(),
            paths::server_log_file().display()
        ))
    }

    /// Stop the server, provided it is ours — a child we spawned, or one a
    /// previous manager left behind. A server started by anything else is
    /// refused rather than signalled.
    pub fn stop(&self, settings: &Settings) -> Result<Status, String> {
        let _operation = self.operation.try_lock().map_err(|_| "A server operation is already in progress.".to_string())?;
        self.stop_inner(settings)
    }

    fn stop_inner(&self, settings: &Settings) -> Result<Status, String> {
        if self.lock().child.is_some() {
            self.stop_child();
        } else {
            // Refresh first: `reclaimed_pid` is only set by a status probe.
            let status = self.status(settings);
            let reclaimed = self.lock().reclaimed_pid;
            match (reclaimed, status.health.is_some()) {
                (Some(pid), _) => self.stop_reclaimed(pid)?,
                (None, true) => {
                    return Err(
                        "That server was not started by this manager, so it will not be stopped here."
                            .into(),
                    )
                }
                (None, false) => return Ok(status),
            }
        }
        let mut inner = self.lock();
        inner.state = State::Stopped;
        inner.message = None;
        drop(inner);
        Ok(self.status(settings))
    }

    /// SIGTERM a reclaimed server, escalating to SIGKILL if it will not go.
    fn stop_reclaimed(&self, pid: u32) -> Result<(), String> {
        if !is_signalable_pid(pid) {
            return Err(format!("refusing to signal pid {pid}"));
        }
        if !process::terminate(pid) && process::is_alive(pid) {
            return Err(format!("could not signal the server process (pid {pid})"));
        }
        let deadline = Instant::now() + STOP_GRACE;
        while Instant::now() < deadline {
            if !process::is_alive(pid) {
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        if process::is_alive(pid) {
            process::kill_hard(pid);
        }
        runtime::clear_if_ours(pid);
        self.lock().reclaimed_pid = None;
        Ok(())
    }

    pub fn restart(&self, settings: &Settings) -> Result<Status, String> {
        let _operation = self.operation.try_lock().map_err(|_| "A server operation is already in progress.".to_string())?;
        self.stop_inner(settings)?;
        self.start_inner(settings)
    }

    /// Best-effort teardown for app exit after an active operation finishes.
    ///
    /// Reaps a reclaimed server too: whichever manager started it, this one
    /// took ownership, and leaving it behind is what created the orphan in
    /// the first place.
    pub fn shutdown(&self) {
        let _operation = self.operation.lock().unwrap_or_else(|e| e.into_inner());
        self.stop_child();
        let reclaimed = self.lock().reclaimed_pid.take();
        if let Some(pid) = reclaimed {
            if is_signalable_pid(pid) {
                process::terminate(pid);
                runtime::clear_if_ours(pid);
            }
        }
    }

    /// Stop our own child the way a reclaimed server is stopped: asked first.
    /// `Child::kill` is SIGKILL on unix, so the server's shutdown path never ran
    /// and a running turn was neither settled nor recorded for resume. Taken
    /// out of the lock first: the wait must not stall the status poller.
    fn stop_child(&self) {
        let child = self.lock().child.take();
        if let Some(mut child) = child {
            let pid = child.id();
            let _ = stop_gracefully(&mut child, STOP_GRACE);
            runtime::clear_if_ours(pid);
            self.lock().reclaimed_pid = None;
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        match self.inner.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

/// Locate `packages/server/dist/src/server/main.js` for the configured (or
/// discovered) workspace, with an error a user can act on.
pub fn resolve_entry(settings: &Settings) -> Result<PathBuf, String> {
    let root = match settings.workspace_root.as_deref() {
        Some(configured) => PathBuf::from(configured),
        None => paths::resolve_workspace_root().ok_or_else(|| {
            "No Syndatis checkout found. Set the workspace folder in Settings.".to_string()
        })?,
    };
    if !root.join("pnpm-workspace.yaml").is_file() {
        return Err(format!("{} is not a Syndatis workspace.", root.display()));
    }
    let entry = paths::server_entry(&root);
    if !entry.is_file() {
        return Err(format!(
            "The server is not built at {}. Run `pnpm build` in {}.",
            entry.display(),
            root.display()
        ));
    }
    Ok(entry)
}

/// SIGTERM a child, SIGKILL it if it has not exited within `grace`, and reap
/// it. Signalling by pid is safe here: until we reap it, the pid is still this
/// child's, even once it has exited.
fn stop_gracefully(child: &mut Child, grace: Duration) -> std::io::Result<ExitStatus> {
    if let Some(exit) = child.try_wait()? {
        return Ok(exit);
    }
    let pid = child.id();
    if is_signalable_pid(pid) && process::terminate(pid) {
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

/// A pid we are willing to signal.
///
/// 0 is excluded deliberately: `kill(0, sig)` addresses the caller's entire
/// process group, which would take down the manager and everything beside it.
/// 1 is init. Neither can ever be a server we started.
pub fn is_signalable_pid(pid: u32) -> bool {
    pid > 1
}

/// Decide whether a healthy server is one a previous manager left behind.
///
/// Every condition has to hold: the handshake file must exist, claim
/// `server-manager` as its owner, and name the very pid `/api/health` reports.
/// The last check is what stops us signalling a stranger that happens to be
/// listening on the port after a stale file was written.
fn reclaimable_pid(health: &Health) -> Option<u32> {
    let info = runtime::read()?;
    (info.owner == "server-manager"
        && info.pid == health.pid
        && is_signalable_pid(info.pid)
        && process::is_alive(info.pid))
    .then_some(info.pid)
}

/// 128-bit hex launch secret, same contract as the desktop shell's.
fn generate_token() -> String {
    generate_hex(16)
}

/// `bytes` bytes of system entropy, hex-encoded to `bytes * 2` characters.
fn generate_hex(bytes: usize) -> String {
    let mut buffer = vec![0u8; bytes];
    getrandom::getrandom(&mut buffer).expect("system entropy unavailable");
    let mut out = String::with_capacity(bytes * 2);
    for byte in buffer.iter() {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_32_hex_chars_and_distinct() {
        let a = generate_token();
        let b = generate_token();
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn the_session_secret_clears_the_servers_32_character_floor() {
        // packages/server/src/server/securityConfig.ts rejects anything shorter.
        let secret = generate_hex(32);
        assert_eq!(secret.len(), 64);
        assert!(secret.len() >= 32);
        assert_ne!(secret, generate_hex(32));
    }

    #[test]
    fn resolve_entry_rejects_a_non_workspace() {
        let settings = Settings {
            workspace_root: Some(std::env::temp_dir().display().to_string()),
            ..Settings::default()
        };
        let error = resolve_entry(&settings).expect_err("temp dir is not a workspace");
        assert!(error.contains("not a Syndatis workspace"), "got {error}");
    }

    #[test]
    fn resolve_entry_explains_an_unbuilt_workspace() {
        let root = std::env::temp_dir().join("syndatis-manager-unbuilt");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("temp dir");
        std::fs::write(root.join("pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
            .expect("workspace marker");
        let settings = Settings {
            workspace_root: Some(root.display().to_string()),
            ..Settings::default()
        };
        let error = resolve_entry(&settings).expect_err("nothing is built");
        assert!(error.contains("pnpm build"), "got {error}");
    }

    #[test]
    fn never_signals_the_process_group_or_init() {
        assert!(!is_signalable_pid(0), "kill(0, sig) would hit our own process group");
        assert!(!is_signalable_pid(1), "pid 1 is init");
        assert!(is_signalable_pid(2));
        assert!(is_signalable_pid(std::process::id()));
    }

    #[cfg(unix)]
    #[test]
    fn a_child_is_asked_to_stop_before_it_is_killed() {
        use std::os::unix::process::ExitStatusExt;
        // Exits 0 from its SIGTERM trap: it was signalled, not killed.
        let mut polite = Command::new("sh")
            .args(["-c", "trap 'exit 0' TERM; while :; do sleep 0.05; done"])
            .spawn()
            .expect("spawn sh");
        std::thread::sleep(Duration::from_millis(200));
        let started = Instant::now();
        let exit = stop_gracefully(&mut polite, Duration::from_secs(5)).expect("reaped");
        assert_eq!(exit.code(), Some(0), "SIGTERM ran the trap: {exit:?}");
        assert!(started.elapsed() < Duration::from_secs(2), "did not wait out the grace");

        // Ignores SIGTERM: killed once the grace runs out, and still reaped.
        let mut stubborn = Command::new("sh")
            .args(["-c", "trap '' TERM; while :; do sleep 0.05; done"])
            .spawn()
            .expect("spawn sh");
        std::thread::sleep(Duration::from_millis(200));
        let started = Instant::now();
        let exit = stop_gracefully(&mut stubborn, Duration::from_millis(400)).expect("reaped");
        assert_eq!(exit.signal(), Some(libc::SIGKILL));
        assert!(started.elapsed() >= Duration::from_millis(400));

        // Already gone: nothing is signalled, its exit is returned.
        let mut done = Command::new("sh").args(["-c", "exit 3"]).spawn().expect("spawn sh");
        std::thread::sleep(Duration::from_millis(200));
        assert_eq!(stop_gracefully(&mut done, Duration::from_secs(5)).expect("reaped").code(), Some(3));
    }

    #[test]
    fn overlapping_control_operations_are_refused_without_blocking_status() {
        let supervisor = Supervisor::new();
        let settings = Settings { port: 1, ..Settings::default() };
        let _operation = supervisor.operation.lock().expect("operation lock");
        assert!(supervisor.start(&settings).unwrap_err().contains("already in progress"));
        assert!(supervisor.stop(&settings).unwrap_err().contains("already in progress"));
        assert!(supervisor.restart(&settings).unwrap_err().contains("already in progress"));
        assert_eq!(supervisor.status(&settings).state, State::Stopped);
    }

    #[cfg(unix)]
    #[test]
    fn a_stopped_child_cannot_remain_marked_as_reclaimed() {
        use std::io::{BufRead, BufReader};
        use std::sync::Arc;

        let mut child = Command::new("sh")
            .args(["-c", "trap 'sleep 0.3; exit 0' TERM; echo ready; while :; do sleep 0.05; done"])
            .stdout(Stdio::piped())
            .spawn().expect("stub child");
        let mut ready = String::new();
        BufReader::new(child.stdout.take().expect("stdout")).read_line(&mut ready).expect("ready");
        assert_eq!(ready.trim(), "ready");
        let pid = child.id();
        let supervisor = Arc::new(Supervisor::new());
        supervisor.lock().child = Some(child);
        let worker = Arc::clone(&supervisor);
        let stop = std::thread::spawn(move || worker.stop_child());
        let deadline = Instant::now() + Duration::from_secs(2);
        while supervisor.lock().child.is_some() {
            assert!(Instant::now() < deadline, "stop took the child");
            std::thread::yield_now();
        }
        supervisor.lock().reclaimed_pid = Some(pid);
        stop.join().expect("stop finished");
        assert!(supervisor.lock().reclaimed_pid.is_none());
    }

    #[test]
    fn a_fresh_supervisor_reports_stopped_on_an_unused_port() {
        let supervisor = Supervisor::new();
        let settings = Settings { port: 1, ..Settings::default() };
        assert_eq!(supervisor.status(&settings).state, State::Stopped);
    }

    #[test]
    fn stop_without_a_child_on_a_dead_port_is_a_no_op() {
        let supervisor = Supervisor::new();
        let settings = Settings { port: 1, ..Settings::default() };
        let status = supervisor.stop(&settings).expect("no-op stop succeeds");
        assert_eq!(status.state, State::Stopped);
    }
}
