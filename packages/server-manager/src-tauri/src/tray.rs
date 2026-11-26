//! The tray icon, its menu, and the poller that keeps both current.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::supervisor::{State, Status};
use crate::ManagerState;

/// How often the tray re-probes the server. Three seconds keeps the dot
/// honest without making a health request every frame.
const POLL_INTERVAL: Duration = Duration::from_secs(3);

pub const TRAY_ID: &str = "syndatis-server-manager";

/// Menu items we mutate as the status changes. Held in app state so the
/// poller can reach them.
pub struct TrayHandles<R: Runtime> {
    pub status: MenuItem<R>,
    pub detail: MenuItem<R>,
    pub start: MenuItem<R>,
    pub stop: MenuItem<R>,
    pub restart: MenuItem<R>,
}

pub struct TrayItems<R: Runtime>(pub Mutex<Option<TrayHandles<R>>>);

impl<R: Runtime> Default for TrayItems<R> {
    fn default() -> Self {
        Self(Mutex::new(None))
    }
}

pub fn build<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    let status = MenuItem::with_id(app, "status", "Checking…", false, None::<&str>)?;
    let detail = MenuItem::with_id(app, "detail", "", false, None::<&str>)?;
    let start = MenuItem::with_id(app, "start", "Start server", true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop", "Stop server", false, None::<&str>)?;
    let restart = MenuItem::with_id(app, "restart", "Restart server", false, None::<&str>)?;
    let keys = MenuItem::with_id(app, "keys", "Manage API keys…", true, None::<&str>)?;
    let logs = MenuItem::with_id(app, "logs", "Open server log", true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &status,
            &detail,
            &PredefinedMenuItem::separator(app)?,
            &start,
            &restart,
            &stop,
            &PredefinedMenuItem::separator(app)?,
            &keys,
            &settings,
            &logs,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon_for(State::Stopped)?)
        .tooltip("Syndatis Server Manager")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            // Left click opens the window; the menu stays on right click.
            if let TrayIconEvent::Click { button, .. } = event {
                if button == tauri::tray::MouseButton::Left {
                    show_window(tray.app_handle(), "keys");
                }
            }
        })
        .on_menu_event(|app, event| on_menu_event(app, event.id().as_ref()))
        .build(app)?;

    app.state::<TrayItems<R>>()
        .0
        .lock()
        .map(|mut slot| {
            *slot = Some(TrayHandles { status, detail, start, stop, restart });
        })
        .ok();

    Ok(())
}

fn on_menu_event<R: Runtime>(app: &AppHandle<R>, id: &str) {
    match id {
        "start" | "stop" | "restart" => {
            // Start can block for up to a minute; never do that on the menu
            // thread or the whole tray freezes.
            let app = app.clone();
            let id = id.to_string();
            std::thread::spawn(move || {
                let state = app.state::<ManagerState>();
                let settings = state.settings();
                let result = match id.as_str() {
                    "start" => state.supervisor.start(&settings),
                    "stop" => state.supervisor.stop(&settings),
                    _ => state.supervisor.restart(&settings),
                };
                if let Err(error) = result {
                    let _ = app.emit("server-manager://error", error);
                }
                refresh(&app);
            });
        }
        "keys" => show_window(app, "keys"),
        "settings" => show_window(app, "settings"),
        "logs" => {
            let path = crate::paths::server_log_file();
            if let Err(error) = tauri_plugin_opener::open_path(&path, None::<&str>) {
                eprintln!("[server-manager] could not open {}: {error}", path.display());
            }
        }
        "quit" => {
            app.state::<ManagerState>().supervisor.shutdown();
            app.exit(0);
        }
        _ => {}
    }
}

/// Bring the window up on `tab`, creating nothing — the window exists from
/// startup, just hidden.
pub fn show_window<R: Runtime>(app: &AppHandle<R>, tab: &str) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        let _ = window.emit("server-manager://tab", tab.to_string());
    }
}

/// Re-probe, then push the result to the tray and to any open window.
pub fn refresh<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<ManagerState>();
    let status = state.supervisor.status(&state.settings());
    apply(app, &status);
    let _ = app.emit("server-manager://status", &status);
    if state.supervisor.restart_requested() {
        resume_restart(app);
    }
}

/// The server exited asking to be started again: do it off this thread, as
/// a menu action would be, since a start can take a minute.
fn resume_restart<R: Runtime>(app: &AppHandle<R>) {
    static RESUMING: AtomicBool = AtomicBool::new(false);
    if RESUMING.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let state = app.state::<ManagerState>();
        let result = state.supervisor.resume_requested_restart(&state.settings());
        RESUMING.store(false, Ordering::SeqCst);
        if let Some(result) = result {
            if let Err(error) = result {
                let _ = app.emit("server-manager://error", error);
            }
            refresh(&app);
        }
    });
}

fn apply<R: Runtime>(app: &AppHandle<R>, status: &Status) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        if let Ok(icon) = icon_for(status.state) {
            let _ = tray.set_icon(Some(icon));
        }
        let _ = tray.set_tooltip(Some(tooltip(status)));
    }

    let items = app.state::<TrayItems<R>>();
    let Ok(slot) = items.0.lock() else { return };
    let Some(handles) = slot.as_ref() else { return };

    let _ = handles.status.set_text(headline(status));
    let _ = handles.detail.set_text(detail(status));

    let running = matches!(status.state, State::Running | State::Adopted);
    let ours = status.state == State::Running;
    let _ = handles.start.set_enabled(!running && status.can_start);
    // Only our own child is ours to stop or restart.
    let _ = handles.stop.set_enabled(ours);
    let _ = handles.restart.set_enabled(ours || (!running && status.can_start));
}

pub fn headline(status: &Status) -> String {
    match status.state {
        State::Running => format!("● Server running — {}", authority(status)),
        State::Adopted => format!("● Server running (not ours) — {}", authority(status)),
        State::Starting => "◐ Server starting…".into(),
        State::Stopped => "○ Server stopped".into(),
        State::Failed => "✕ Server failed to start".into(),
    }
}

/// The second line: whatever is worth knowing but would crowd the headline.
pub fn detail(status: &Status) -> String {
    if let Some(message) = &status.message {
        return truncate(message, 72);
    }
    match (&status.health, status.state) {
        (Some(health), _) => {
            let summary =
                format!("pid {} · up {} · v{}", health.pid, humanize(health.uptime_seconds), health.version);
            if status.reclaimed {
                format!("{summary} · reclaimed")
            } else {
                summary
            }
        }
        (None, State::Stopped) if !status.can_start => "No built checkout found — see Settings".into(),
        (None, _) => status.url.clone(),
    }
}

fn tooltip(status: &Status) -> String {
    format!("Syndatis Server Manager\n{}\n{}", headline(status), detail(status))
}

fn authority(status: &Status) -> String {
    status.url.trim_start_matches("http://").to_string()
}

/// `2h14m`, `9m`, `45s` — short enough for a menu line.
pub fn humanize(seconds: u64) -> String {
    let (hours, minutes, secs) = (seconds / 3600, (seconds % 3600) / 60, seconds % 60);
    if hours > 0 {
        format!("{hours}h{minutes:02}m")
    } else if minutes > 0 {
        format!("{minutes}m")
    } else {
        format!("{secs}s")
    }
}

fn truncate(text: &str, limit: usize) -> String {
    let cleaned = text.replace('\n', " ");
    if cleaned.chars().count() <= limit {
        return cleaned;
    }
    let kept: String = cleaned.chars().take(limit.saturating_sub(1)).collect();
    format!("{kept}…")
}

fn icon_for(state: State) -> tauri::Result<Image<'static>> {
    let bytes: &[u8] = match state {
        State::Running => include_bytes!("../icons/tray-running.png"),
        State::Adopted => include_bytes!("../icons/tray-adopted.png"),
        State::Starting => include_bytes!("../icons/tray-starting.png"),
        State::Stopped => include_bytes!("../icons/tray-stopped.png"),
        State::Failed => include_bytes!("../icons/tray-failed.png"),
    };
    Image::from_bytes(bytes)
}

/// Background poller. Runs for the life of the app.
pub fn spawn_poller<R: Runtime>(app: AppHandle<R>) {
    std::thread::spawn(move || loop {
        refresh(&app);
        std::thread::sleep(POLL_INTERVAL);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::health::Health;

    fn status(state: State, health: Option<Health>) -> Status {
        Status {
            state,
            url: "http://127.0.0.1:4040".into(),
            health,
            message: None,
            log_file: "/tmp/server.log".into(),
            can_start: true,
            reclaimed: false,
        }
    }

    fn health() -> Health {
        Health {
            status: "ok".into(),
            pid: 1234,
            started_at: "2026-09-11T12:00:00.000Z".into(),
            uptime_seconds: 8040,
            version: "1.0.0".into(),
            host: "127.0.0.1".into(),
            port: 4040,
            managed: true,
        }
    }

    #[test]
    fn humanizes_uptime() {
        assert_eq!(humanize(45), "45s");
        assert_eq!(humanize(540), "9m");
        assert_eq!(humanize(8040), "2h14m");
        assert_eq!(humanize(3600), "1h00m");
    }

    #[test]
    fn headline_names_the_state_and_authority() {
        assert_eq!(
            headline(&status(State::Running, Some(health()))),
            "● Server running — 127.0.0.1:4040"
        );
        assert!(headline(&status(State::Adopted, Some(health()))).contains("not ours"));
        assert_eq!(headline(&status(State::Stopped, None)), "○ Server stopped");
    }

    #[test]
    fn detail_prefers_a_message_over_health() {
        let mut failed = status(State::Failed, None);
        failed.message = Some("The server exited during startup (exit status: 1).".into());
        assert!(detail(&failed).starts_with("The server exited"));
    }

    #[test]
    fn detail_falls_back_to_health_then_url() {
        assert_eq!(detail(&status(State::Running, Some(health()))), "pid 1234 · up 2h14m · v1.0.0");
        assert_eq!(detail(&status(State::Stopped, None)), "http://127.0.0.1:4040");
    }

    #[test]
    fn detail_flags_a_reclaimed_server() {
        let mut reclaimed = status(State::Running, Some(health()));
        reclaimed.reclaimed = true;
        assert!(detail(&reclaimed).ends_with("· reclaimed"), "got {}", detail(&reclaimed));
    }

    #[test]
    fn detail_explains_a_missing_checkout() {
        let mut stopped = status(State::Stopped, None);
        stopped.can_start = false;
        assert!(detail(&stopped).contains("No built checkout"));
    }

    #[test]
    fn long_messages_are_truncated_to_one_line() {
        let mut failed = status(State::Failed, None);
        failed.message = Some(format!("{}\n{}", "x".repeat(100), "y".repeat(100)));
        let rendered = detail(&failed);
        assert!(!rendered.contains('\n'));
        assert_eq!(rendered.chars().count(), 72);
        assert!(rendered.ends_with('…'));
    }
}
