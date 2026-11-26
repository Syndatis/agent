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

/// The exit code with which a server started with `SYNDATIS_RESTART_SUPERVISED=1`
/// asks its launcher to start it again (`EX_TEMPFAIL`).
pub const RESTART_EXIT_CODE: i32 = 75;

/// `owner` in the handshake files this manager writes.
const OWNER: &str = "server-manager";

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
    /// True when this server is ours but not our child: a manager died
    /// without reaping it, or our own server restarted itself into a
    /// detached replacement. Controls work, but we hold no `Child`.
    pub reclaimed: bool,
}

pub struct Supervisor {
    inner: Mutex<Inner>,
    operation: Mutex<()>,
    /// The handshake file, `~/.synagent/server.runtime.json` outside tests.
    runtime_file: PathBuf,
}

struct Inner {
    child: Option<Child>,
    /// A server of ours that is not our child (see `Status::reclaimed`), so
    /// it can only be signalled by pid.
    reclaimed_pid: Option<u32>,
    /// Where the current server (our child or a reclaimed one) listens.
    /// Status and stop keep using it until that server is gone, so settings
    /// saved meanwhile do not lose track of it.
    url: Option<String>,
    /// Our child's launch secrets. Kept for a restart the server asks for, so
    /// clients' credentials stay good, and to recognise the replacement an
    /// older server hands over to when it restarts itself.
    launch: Option<Launch>,
    /// A pid being stopped, which is not reclaimed while it winds down.
    stopping_pid: Option<u32>,
    /// Our child (this pid) exited asking to be started again.
    restart_requested: Option<u32>,
    state: State,
    message: Option<String>,
}

#[derive(Clone)]
struct Launch {
    auth_token: String,
    session_secret: String,
}

impl Launch {
    fn fresh() -> Self {
        // A distinct secret rather than the auth token again: these protect
        // different things (one authenticates a client, one signs the session
        // cookie), and the server rejects anything under 32 characters — which
        // a 16-byte token only just clears.
        Self { auth_token: generate_token(), session_secret: generate_hex(32) }
    }
}

impl Default for Supervisor {
    fn default() -> Self {
        Self::new()
    }
}

impl Supervisor {
    pub fn new() -> Self {
        Self::with_runtime_file(paths::runtime_file())
    }

    fn with_runtime_file(runtime_file: PathBuf) -> Self {
        Self {
            operation: Mutex::new(()),
            runtime_file,
            inner: Mutex::new(Inner {
                child: None,
                reclaimed_pid: None,
                url: None,
                launch: None,
                stopping_pid: None,
                restart_requested: None,
                state: State::Stopped,
                message: None,
            }),
        }
    }

    /// Current status, refreshed from a live health probe.
    ///
    /// This is also where a child that exited is noticed: the process is
    /// reaped, and `after_exit` decides what its exit means. The probe runs
    /// without the lock, so a slow answer never stalls the poller or a control.
    pub fn status(&self, settings: &Settings) -> Status {
        let (exited, url) = {
            let mut inner = self.lock();
            let polled = inner.child.as_mut().map(|child| (child.id(), child.try_wait()));
            let exited = match polled {
                Some((pid, Ok(Some(exit)))) => {
                    inner.child = None;
                    Some((pid, exit))
                }
                Some((_, Err(error))) => {
                    inner.message = Some(format!("could not poll the server process: {error}"));
                    None
                }
                _ => None,
            };
            (exited, inner.url.clone().unwrap_or_else(|| settings.base_url()))
        };

        let mut health = health::probe(&url, PROBE_TIMEOUT);
        if let Some((pid, exit)) = exited {
            health = self.after_exit(pid, exit, &url, health);
        }

        // A live server we hold no Child for may still be ours: one we already
        // reclaimed, still answering with the same pid, or one whose handshake
        // file names us (or a manager that is gone) as its owner.
        let (has_child, known) = {
            let inner = self.lock();
            (inner.child.is_some(), inner.reclaimed_pid)
        };
        let reclaim = match (&health, has_child) {
            (Some(health), false) => known
                .filter(|pid| *pid == health.pid && process::is_alive(*pid))
                .or_else(|| self.reclaimable_pid(health)),
            _ => None,
        };

        let mut inner = self.lock();
        let stopping = inner.stopping_pid;
        inner.reclaimed_pid = if inner.child.is_some() { None } else { reclaim.filter(|pid| Some(*pid) != stopping) };
        let reclaimed = inner.reclaimed_pid.is_some();
        let ours = inner.child.is_some() || reclaimed;
        let state = match (&health, ours, inner.restart_requested.is_some(), inner.state) {
            (Some(_), true, _, _) => State::Running,
            (Some(_), false, _, _) => State::Adopted,
            (None, true, _, _) | (None, false, true, _) => State::Starting,
            (None, false, false, State::Failed) => State::Failed,
            (None, false, false, _) => State::Stopped,
        };
        inner.state = state;
        if matches!(state, State::Running | State::Adopted | State::Stopped) {
            inner.message = None;
        }
        if ours || inner.restart_requested.is_some() {
            inner.url.get_or_insert_with(|| url.clone());
        } else {
            inner.url = None;
            inner.launch = None;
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

    /// Our child exited. It asked to be started again (a supervised restart);
    /// or it restarted itself the older way, handing over to a detached
    /// replacement before exiting 0; or it died. Returns the health to report.
    fn after_exit(&self, pid: u32, exit: ExitStatus, url: &str, mut health: Option<Health>) -> Option<Health> {
        if exit.code() == Some(RESTART_EXIT_CODE) {
            let mut inner = self.lock();
            inner.restart_requested = Some(pid);
            inner.state = State::Starting;
            inner.message = None;
            return health;
        }
        let launch = self.lock().launch.clone();
        if let (true, Some(launch)) = (exit.success(), launch) {
            // The replacement listens before the old process exits; a busy
            // one may still be slow to answer.
            for _ in 0..3 {
                if health.is_some() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(500));
                health = health::probe(url, PROBE_TIMEOUT);
            }
            let replacement = health.as_ref().filter(|h| h.pid != pid && h.managed && is_signalable_pid(h.pid));
            // Only a server started with our token accepts it.
            if let Some(replacement) = replacement {
                if health::token_accepted(url, &launch.auth_token, PROBE_TIMEOUT) {
                    self.adopt_replacement(url, replacement, &launch);
                    return health;
                }
            }
        }
        let mut inner = self.lock();
        inner.state = State::Failed;
        inner.launch = None;
        inner.message = Some(format!(
            "The server exited on its own ({exit}). See {}.",
            paths::server_log_file().display()
        ));
        drop(inner);
        runtime::clear_at(&self.runtime_file, pid);
        health
    }

    /// Take over the replacement our server restarted into, and point the
    /// handshake at it, so clients keep finding it with the same token.
    fn adopt_replacement(&self, url: &str, health: &Health, launch: &Launch) {
        let info = RuntimeInfo {
            url: url.to_string(),
            host: health.host.clone(),
            port: health.port,
            pid: health.pid,
            auth_token: launch.auth_token.clone(),
            started_at: health.started_at.clone(),
            owner: OWNER.into(),
            manager_pid: Some(std::process::id()),
        };
        if let Err(error) = runtime::write_at(&self.runtime_file, &info) {
            eprintln!("[server-manager] could not publish the runtime handshake: {error}");
        }
        let mut inner = self.lock();
        inner.reclaimed_pid = Some(health.pid);
        inner.url = Some(url.to_string());
        inner.message = None;
    }

    /// Spawn the server and block until it answers a health probe.
    ///
    /// Refuses when something already answers on the port — adopting is the
    /// right outcome there, and a second server on a taken port would only
    /// fail to bind.
    pub fn start(&self, settings: &Settings) -> Result<Status, String> {
        let _operation = self.operation.try_lock().map_err(|_| "A server operation is already in progress.".to_string())?;
        self.start_inner(settings, None)
    }

    /// `launch` carries the secrets of a server that asked to be restarted;
    /// `None` mints new ones.
    fn start_inner(&self, settings: &Settings, launch: Option<Launch>) -> Result<Status, String> {
        let url = settings.base_url();
        if health::probe(&url, PROBE_TIMEOUT).is_some() {
            return Err(format!("A server is already listening on {url}."));
        }

        let entry = resolve_entry(settings)?;
        // `packages/server`, where `pnpm server:dev` and the CLI run it too:
        // the server reads `.env` from its working directory.
        let server_dir = entry
            .ancestors()
            .nth(4)
            .ok_or_else(|| "could not derive the server package from the server entry".to_string())?
            .to_path_buf();

        let launch = launch.unwrap_or_else(Launch::fresh);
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
            .env("SIDECAR_AUTH_TOKEN", &launch.auth_token)
            .env("SESSION_SECRET", &launch.session_secret)
            .env("NODE_ENV", "production")
            // How the server restarts itself. One that knows
            // SYNDATIS_RESTART_SUPERVISED exits with RESTART_EXIT_CODE and is
            // started again here; an older one re-executes itself, and
            // `after_exit` adopts the replacement. `reexec` keeps it from
            // restarting the systemd unit this manager may run in instead.
            .env("SYNDATIS_RESTART_SUPERVISED", "1")
            .env("SYNDATIS_RESTART_METHOD", "reexec")
            .current_dir(&server_dir)
            .stdin(Stdio::null())
            .stdout(Stdio::from(log))
            .stderr(Stdio::from(log_err))
            .spawn()
            .map_err(|e| format!("could not launch `{}`: {e}", settings.node_bin))?;

        let pid = child.id();
        {
            let mut inner = self.lock();
            inner.child = Some(child);
            inner.launch = Some(launch.clone());
            inner.url = Some(url.clone());
            inner.reclaimed_pid = None;
            inner.restart_requested = None;
            inner.state = State::Starting;
            inner.message = None;
        }

        match self.await_healthy(&url, pid) {
            Ok(health) => {
                let info = RuntimeInfo {
                    url: url.clone(),
                    host: settings.host.clone(),
                    port: settings.port,
                    pid,
                    auth_token: launch.auth_token,
                    started_at: health.started_at.clone(),
                    owner: OWNER.into(),
                    manager_pid: Some(std::process::id()),
                };
                if let Err(error) = runtime::write_at(&self.runtime_file, &info) {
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
                inner.launch = None;
                drop(inner);
                Err(error)
            }
        }
    }

    /// Poll until the server answers, the child dies, or we run out of patience.
    fn await_healthy(&self, url: &str, pid: u32) -> Result<Health, String> {
        let deadline = Instant::now() + START_TIMEOUT;
        while Instant::now() < deadline {
            if let Some(health) = health::probe(url, PROBE_TIMEOUT) {
                return Ok(health);
            }
            {
                let mut inner = self.lock();
                if let Some(child) = inner.child.as_mut() {
                    if let Ok(Some(exit)) = child.try_wait() {
                        inner.child = None;
                        drop(inner);
                        runtime::clear_at(&self.runtime_file, pid);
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

    /// Is a restart the server asked for waiting to be carried out?
    pub fn restart_requested(&self) -> bool {
        self.lock().restart_requested.is_some()
    }

    /// Start the server again after it exited asking for that, with the same
    /// launch secrets. `None` when no restart is pending, or when another
    /// operation holds the controls (the next poll tries again).
    pub fn resume_requested_restart(&self, settings: &Settings) -> Option<Result<Status, String>> {
        let _operation = self.operation.try_lock().ok()?;
        let (old_pid, launch) = {
            let mut inner = self.lock();
            (inner.restart_requested.take()?, inner.launch.clone())
        };
        let result = self.start_inner(settings, launch);
        if let Err(error) = &result {
            runtime::clear_at(&self.runtime_file, old_pid);
            let mut inner = self.lock();
            inner.state = State::Failed;
            inner.launch = None;
            inner.message = Some(format!("The server asked to be restarted, and starting it again failed: {error}"));
        }
        Some(result)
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
                (None, true) if self.lock().restart_requested.is_none() => {
                    return Err(
                        "That server was not started by this manager, so it will not be stopped here."
                            .into(),
                    )
                }
                _ => {}
            }
        }
        let mut inner = self.lock();
        inner.state = State::Stopped;
        inner.message = None;
        inner.url = None;
        inner.launch = None;
        // A stop also cancels a restart the server asked for.
        inner.restart_requested = None;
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
        self.lock().stopping_pid = Some(pid);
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
        runtime::clear_at(&self.runtime_file, pid);
        let mut inner = self.lock();
        inner.reclaimed_pid = None;
        inner.stopping_pid = None;
        Ok(())
    }

    pub fn restart(&self, settings: &Settings) -> Result<Status, String> {
        let _operation = self.operation.try_lock().map_err(|_| "A server operation is already in progress.".to_string())?;
        self.stop_inner(settings)?;
        self.start_inner(settings, None)
    }

    /// Best-effort teardown for app exit after an active operation finishes.
    ///
    /// Reaps a reclaimed server too: this manager took ownership of it, and
    /// leaving it behind is what created the orphan in the first place. A
    /// server another running manager owns is never reclaimed, so never
    /// reaped here.
    pub fn shutdown(&self) {
        let _operation = self.operation.lock().unwrap_or_else(|e| e.into_inner());
        self.stop_child();
        let reclaimed = {
            let mut inner = self.lock();
            inner.restart_requested = None;
            inner.reclaimed_pid.take()
        };
        if let Some(pid) = reclaimed {
            if is_signalable_pid(pid) && process::is_alive(pid) {
                process::terminate(pid);
                runtime::clear_at(&self.runtime_file, pid);
            }
        }
    }

    /// Stop our own child the way a reclaimed server is stopped: asked first.
    /// `Child::kill` is SIGKILL on unix, so the server's shutdown path never ran
    /// and a running turn was neither settled nor recorded for resume. Taken
    /// out of the lock first: the wait must not stall the status poller.
    fn stop_child(&self) {
        let child = {
            let mut inner = self.lock();
            let child = inner.child.take();
            inner.stopping_pid = child.as_ref().map(Child::id);
            child
        };
        if let Some(mut child) = child {
            let pid = child.id();
            let _ = stop_gracefully(&mut child, STOP_GRACE);
            runtime::clear_at(&self.runtime_file, pid);
            let mut inner = self.lock();
            inner.reclaimed_pid = None;
            inner.stopping_pid = None;
        }
    }

    /// Whether a healthy server is one this manager may take over: its
    /// handshake file claims `server-manager` as owner, names the very pid
    /// `/api/health` reports (which stops us signalling a stranger that holds
    /// the port after a stale file was written), and was written by this
    /// manager or by one that is no longer running.
    fn reclaimable_pid(&self, health: &Health) -> Option<u32> {
        let info = runtime::read_at(&self.runtime_file)?;
        let claimed = info.owner == OWNER && info.pid == health.pid && is_signalable_pid(info.pid) && process::is_alive(info.pid);
        let writer_gone = may_take_over(
            info.manager_pid,
            std::process::id(),
            process::is_server_manager,
            process::another_server_manager_running,
        );
        (claimed && writer_gone).then_some(info.pid)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        match self.inner.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }
}

/// May a manager (`own` pid) take over a server whose handshake the manager
/// `writer` wrote? Yes when it wrote it itself, or the writer is no longer a
/// running manager. A file from an older build names no writer; it is taken
/// over only while no other manager runs, since a second manager quitting
/// would otherwise stop the first one's server.
fn may_take_over(
    writer: Option<u32>,
    own: u32,
    is_manager: impl Fn(u32) -> bool,
    another_manager_running: impl Fn() -> bool,
) -> bool {
    match writer {
        Some(pid) => pid == own || !is_manager(pid),
        None => !another_manager_running(),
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

    /// A supervisor whose handshake file is a scratch path under `target/`, never the real one.
    fn test_supervisor(name: &str) -> (Supervisor, PathBuf) {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target/test-scratch")
            .join(format!("supervisor-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        let file = dir.join("server.runtime.json");
        (Supervisor::with_runtime_file(file.clone()), file)
    }

    /// A stand-in server on an ephemeral port: `/api/health` reports `pid`,
    /// and `/api/system/status` accepts only `token`.
    fn fake_server(pid: u32, token: &'static str) -> (String, u16) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("address").port();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut request = Vec::new();
                let mut buffer = [0u8; 1024];
                while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                    match stream.read(&mut buffer) {
                        Ok(0) | Err(_) => break,
                        Ok(read) => request.extend_from_slice(&buffer[..read]),
                    }
                }
                let text = String::from_utf8_lossy(&request).to_lowercase();
                let (status, body) = if text.starts_with("get /api/health") {
                    ("200 OK", format!(
                        r#"{{"status":"ok","pid":{pid},"startedAt":"2026-01-01T00:00:00.000Z","uptimeSeconds":1,"version":"1.0.0","host":"127.0.0.1","port":{port},"managed":true}}"#
                    ))
                } else if text.starts_with("get /api/system/status") && text.contains(&format!("x-api-key: {token}")) {
                    ("200 OK", r#"{"pending":false}"#.to_string())
                } else {
                    ("401 Unauthorized", r#"{"error":"no"}"#.to_string())
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        (format!("http://127.0.0.1:{port}"), port)
    }

    fn launch(token: &str) -> Launch {
        Launch { auth_token: token.into(), session_secret: "s".repeat(64) }
    }

    fn not_a_workspace() -> Settings {
        Settings {
            port: 1,
            workspace_root: Some(std::env::temp_dir().display().to_string()),
            ..Settings::default()
        }
    }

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
        let (supervisor, _) = test_supervisor("overlap");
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
        let supervisor = Arc::new(test_supervisor("stopped-child").0);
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
        let (supervisor, _) = test_supervisor("fresh");
        let settings = Settings { port: 1, ..Settings::default() };
        assert_eq!(supervisor.status(&settings).state, State::Stopped);
    }

    #[test]
    fn stop_without_a_child_on_a_dead_port_is_a_no_op() {
        let (supervisor, _) = test_supervisor("noop-stop");
        let settings = Settings { port: 1, ..Settings::default() };
        let status = supervisor.stop(&settings).expect("no-op stop succeeds");
        assert_eq!(status.state, State::Stopped);
    }

    #[test]
    fn another_running_manager_keeps_its_server() {
        let own = 100;
        assert!(may_take_over(Some(own), own, |_| true, || true), "a handshake this manager wrote");
        assert!(!may_take_over(Some(200), own, |_| true, || false), "its writer still runs");
        assert!(may_take_over(Some(200), own, |_| false, || true), "its writer is gone, or the pid was reused");
        assert!(!may_take_over(None, own, |_| false, || true), "an older build's file while another manager runs");
        assert!(may_take_over(None, own, |_| false, || false), "an older build's file, nobody else running");
    }

    #[test]
    fn only_a_handshake_naming_the_healthy_pid_and_our_owner_is_reclaimed() {
        let (supervisor, file) = test_supervisor("reclaim");
        let own = std::process::id();
        let health = Health {
            status: "ok".into(),
            pid: own,
            started_at: String::new(),
            uptime_seconds: 1,
            version: "1".into(),
            host: "127.0.0.1".into(),
            port: 4040,
            managed: true,
        };
        let info = |owner: &str, pid: u32| RuntimeInfo {
            url: "http://127.0.0.1:4040".into(),
            host: "127.0.0.1".into(),
            port: 4040,
            pid,
            auth_token: "t".into(),
            started_at: String::new(),
            owner: owner.into(),
            manager_pid: Some(own),
        };
        assert_eq!(supervisor.reclaimable_pid(&health), None, "no handshake file");
        runtime::write_at(&file, &info(OWNER, own)).expect("written");
        assert_eq!(supervisor.reclaimable_pid(&health), Some(own));
        runtime::write_at(&file, &info("someone-else", own)).expect("written");
        assert_eq!(supervisor.reclaimable_pid(&health), None, "another owner");
        runtime::write_at(&file, &info(OWNER, own + 1)).expect("written");
        assert_eq!(supervisor.reclaimable_pid(&health), None, "a different pid holds the port");
    }

    #[cfg(unix)]
    #[test]
    fn a_server_that_asks_to_be_restarted_keeps_its_secrets_until_started_again() {
        let (supervisor, _) = test_supervisor("restart-request");
        let settings = not_a_workspace();
        let child = Command::new("sh").args(["-c", "exit 75"]).spawn().expect("spawn sh");
        std::thread::sleep(Duration::from_millis(200));
        {
            let mut inner = supervisor.lock();
            inner.child = Some(child);
            inner.launch = Some(launch("feedface"));
            inner.url = Some(settings.base_url());
        }
        assert_eq!(supervisor.status(&settings).state, State::Starting);
        assert!(supervisor.restart_requested());
        assert_eq!(supervisor.lock().launch.as_ref().map(|l| l.auth_token.clone()), Some("feedface".into()));

        // Starting it again fails here (no checkout), and the status says why.
        let result = supervisor.resume_requested_restart(&settings).expect("a restart was pending");
        assert!(result.unwrap_err().contains("not a Syndatis workspace"));
        assert!(!supervisor.restart_requested());
        let status = supervisor.status(&settings);
        assert_eq!(status.state, State::Failed);
        assert!(status.message.unwrap_or_default().contains("asked to be restarted"));
        assert!(supervisor.resume_requested_restart(&settings).is_none(), "nothing left to resume");
    }

    #[cfg(unix)]
    #[test]
    fn stopping_cancels_a_restart_the_server_asked_for() {
        let (supervisor, _) = test_supervisor("cancel-restart");
        let settings = Settings { port: 1, ..Settings::default() };
        supervisor.lock().restart_requested = Some(4242);
        assert_eq!(supervisor.stop(&settings).expect("stopped").state, State::Stopped);
        assert!(!supervisor.restart_requested());
    }

    #[cfg(unix)]
    #[test]
    fn a_child_that_dies_is_reported_and_its_secrets_dropped() {
        let (supervisor, _) = test_supervisor("died");
        let settings = Settings { port: 1, ..Settings::default() };
        let child = Command::new("sh").args(["-c", "exit 0"]).spawn().expect("spawn sh");
        std::thread::sleep(Duration::from_millis(200));
        {
            let mut inner = supervisor.lock();
            inner.child = Some(child);
            inner.launch = Some(launch("feedface"));
        }
        let status = supervisor.status(&settings);
        assert_eq!(status.state, State::Failed);
        assert!(status.message.unwrap_or_default().contains("exited on its own"));
        assert!(supervisor.lock().launch.is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_server_that_restarted_itself_is_adopted_through_its_token() {
        let (supervisor, file) = test_supervisor("adopt");
        let mut replacement = Command::new("sleep").arg("30").spawn().expect("stand-in replacement");
        let replacement_pid = replacement.id();
        let (url, port) = fake_server(replacement_pid, "feedface");
        let settings = Settings { port, ..Settings::default() };
        let old = Command::new("sh").args(["-c", "exit 0"]).spawn().expect("old server");
        std::thread::sleep(Duration::from_millis(200));
        {
            let mut inner = supervisor.lock();
            inner.child = Some(old);
            inner.url = Some(url.clone());
            inner.launch = Some(launch("feedface"));
        }

        let status = supervisor.status(&settings);
        assert_eq!(status.state, State::Running, "{:?}", status.message);
        assert!(status.reclaimed);
        let info = runtime::read_at(&file).expect("the handshake names the replacement");
        assert_eq!((info.pid, info.auth_token.as_str()), (replacement_pid, "feedface"));
        assert_eq!(info.manager_pid, Some(std::process::id()));
        assert!(supervisor.status(&settings).reclaimed, "still ours on the next poll");

        // Stop reaches it, by pid.
        let reaper = std::thread::spawn(move || replacement.wait());
        supervisor.stop(&settings).expect("stopped");
        assert!(reaper.join().expect("reaper").is_ok());
        assert!(runtime::read_at(&file).is_none(), "the handshake is cleared");
    }

    #[cfg(unix)]
    #[test]
    fn a_server_that_refuses_our_token_is_not_adopted() {
        let (supervisor, file) = test_supervisor("refuse");
        let mut stranger = Command::new("sleep").arg("30").spawn().expect("stand-in stranger");
        let (url, port) = fake_server(stranger.id(), "feedface");
        let settings = Settings { port, ..Settings::default() };
        let old = Command::new("sh").args(["-c", "exit 0"]).spawn().expect("old server");
        std::thread::sleep(Duration::from_millis(200));
        {
            let mut inner = supervisor.lock();
            inner.child = Some(old);
            inner.url = Some(url);
            inner.launch = Some(launch("another-token"));
        }
        let status = supervisor.status(&settings);
        assert_eq!(status.state, State::Adopted);
        assert!(!status.reclaimed);
        assert!(runtime::read_at(&file).is_none());
        let _ = stranger.kill();
        let _ = stranger.wait();
    }

    #[cfg(unix)]
    #[test]
    fn a_running_server_is_tracked_on_its_own_address_after_a_settings_change() {
        let (supervisor, _) = test_supervisor("moved");
        let child = Command::new("sleep").arg("30").spawn().expect("stand-in server");
        let (url, _) = fake_server(child.id(), "feedface");
        {
            let mut inner = supervisor.lock();
            inner.child = Some(child);
            inner.url = Some(url.clone());
        }
        // The user saved port 1 since the server started.
        let settings = Settings { port: 1, ..Settings::default() };
        let status = supervisor.status(&settings);
        assert_eq!(status.state, State::Running);
        assert_eq!(status.url, url);
        assert_eq!(supervisor.stop(&settings).expect("stopped").url, settings.base_url());
    }
}
