//! Syndatis Server Manager — a tray app that owns the shared
//! `@syndatis-agent/server` instance on a stable port.
//!
//! It is the counterpart to the desktop app's private sidecar: where that one
//! spawns a server on a random port for its own use, this one runs a single
//! server on `127.0.0.1:4040` that the VS Code extension, the CLI, the web
//! client — and, when it is up, the desktop app — all share.
//!
//! Three jobs:
//!
//! - **Watch.** Poll `GET /api/health` and colour the tray by what it finds.
//!   A server that was already running is *adopted*, not fought over.
//! - **Control.** Start, stop and restart the server, logging its output to
//!   `~/.synagent/logs/server.log`.
//! - **Credentials.** Mint, list and revoke rows in `~/.synagent/api_keys.sqlite`,
//!   which is what the VS Code extension and other clients authenticate with.

pub mod autostart;
pub mod health;
pub mod keys;
pub mod paths;
pub mod process;
pub mod runtime;
pub mod settings;
pub mod supervisor;
pub mod tray;

use std::sync::Mutex;

use tauri::{Manager, RunEvent, State, WindowEvent};

use keys::ApiKey;
use settings::Settings;
use supervisor::{Status, Supervisor};

/// Everything the commands and the tray poller share.
pub struct ManagerState {
    pub supervisor: Supervisor,
    settings: Mutex<Settings>,
}

impl ManagerState {
    fn new(settings: Settings) -> Self {
        Self { supervisor: Supervisor::new(), settings: Mutex::new(settings) }
    }

    /// A snapshot of the current settings. Cloned rather than borrowed so no
    /// caller can hold the lock across a blocking start.
    pub fn settings(&self) -> Settings {
        match self.settings.lock() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }

    fn set_settings(&self, next: Settings) {
        match self.settings.lock() {
            Ok(mut guard) => *guard = next,
            Err(poisoned) => *poisoned.into_inner() = next,
        }
    }
}

#[tauri::command]
fn get_status(state: State<'_, ManagerState>) -> Status {
    state.supervisor.status(&state.settings())
}

#[tauri::command]
fn start_server(state: State<'_, ManagerState>) -> Result<Status, String> {
    state.supervisor.start(&state.settings())
}

#[tauri::command]
fn stop_server(state: State<'_, ManagerState>) -> Result<Status, String> {
    state.supervisor.stop(&state.settings())
}

#[tauri::command]
fn restart_server(state: State<'_, ManagerState>) -> Result<Status, String> {
    state.supervisor.restart(&state.settings())
}

#[tauri::command]
fn get_settings(state: State<'_, ManagerState>) -> Settings {
    let mut settings = state.settings();
    // The autostart entry is the source of truth for its own flag: the user
    // may have deleted the .desktop file behind our back.
    settings.autostart = autostart::is_enabled();
    settings
}

#[tauri::command]
fn save_settings(state: State<'_, ManagerState>, settings: Settings) -> Result<Settings, String> {
    autostart::set(settings.autostart)?;
    settings.save()?;
    state.set_settings(settings.clone());
    Ok(settings)
}

#[tauri::command]
fn list_api_keys() -> Result<Vec<ApiKey>, String> {
    keys::list()
}

#[tauri::command]
fn create_api_key(description: Option<String>) -> Result<ApiKey, String> {
    let description = description.filter(|text| !text.trim().is_empty());
    keys::create(description)
}

#[tauri::command]
fn revoke_api_key(id: i64) -> Result<(), String> {
    keys::revoke(id)
}

#[tauri::command]
fn delete_api_key(id: i64) -> Result<(), String> {
    keys::delete(id)
}

/// Where the server's output goes, so the window can offer to open it.
#[tauri::command]
fn log_file_path() -> String {
    paths::server_log_file().display().to_string()
}

/// Reap the server when the session ends.
///
/// Tauri's `RunEvent::Exit` never fires for a signal — the event loop is torn
/// down under it — so without this a logout, a `pkill`, or a Ctrl-C leaves the
/// Node server running and its handshake file claiming it is still managed.
#[cfg(unix)]
fn install_signal_handler(app: tauri::AppHandle) {
    use signal_hook::consts::{SIGHUP, SIGINT, SIGTERM};
    use signal_hook::iterator::Signals;

    std::thread::spawn(move || {
        let Ok(mut signals) = Signals::new([SIGTERM, SIGINT, SIGHUP]) else {
            eprintln!("[server-manager] could not install the signal handler");
            return;
        };
        if let Some(signal) = signals.forever().next() {
            eprintln!("[server-manager] signal {signal}; stopping the server");
            app.state::<ManagerState>().supervisor.shutdown();
            std::process::exit(0);
        }
    });
}

#[cfg(not(unix))]
fn install_signal_handler(_app: tauri::AppHandle) {}

pub fn run() {
    let settings = Settings::load();
    let start_on_launch = settings.start_on_launch;

    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .manage(ManagerState::new(settings))
        .manage(tray::TrayItems::<tauri::Wry>::default())
        .invoke_handler(tauri::generate_handler![
            get_status,
            start_server,
            stop_server,
            restart_server,
            get_settings,
            save_settings,
            list_api_keys,
            create_api_key,
            revoke_api_key,
            delete_api_key,
            log_file_path,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            tray::build(&handle)?;
            tray::spawn_poller(handle.clone());
            install_signal_handler(handle.clone());

            if start_on_launch {
                std::thread::spawn(move || {
                    let state = handle.state::<ManagerState>();
                    let settings = state.settings();
                    if let Err(error) = state.supervisor.start(&settings) {
                        eprintln!("[server-manager] start on launch failed: {error}");
                    }
                    tray::refresh(&handle);
                });
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window returns to the tray; it does not quit. Quit
            // is an explicit tray action, because quitting also stops the
            // server everything else is talking to.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build the server manager")
        .run(|app, event| match event {
            // Hiding the last window must not end the process — the tray is
            // the app's real surface.
            RunEvent::ExitRequested { api, code, .. } if code.is_none() => {
                api.prevent_exit();
            }
            RunEvent::Exit => {
                app.state::<ManagerState>().supervisor.shutdown();
            }
            _ => {}
        });
}
