//! Native speech-to-text for the mobile app.
//!
//! On Android the work is done by `SpeechPlugin.kt` (the platform's
//! `SpeechRecognizer`, on-device where the OS offers it); the Rust side only
//! registers that class. Every `plugin:speech|<command>` invoke that no Rust
//! command handles is forwarded to it by the runtime, and its partial and
//! final results come back as plugin events (`addPluginListener('speech', …)`).
//!
//! On desktop there is no native recogniser. The commands exist so the same
//! frontend code can ask and be told "no" instead of failing the invoke; the
//! frontend then falls back to the browser's Web Speech API where one exists.

use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "com.syndatis.speech";

#[cfg(desktop)]
mod desktop {
    use serde::Serialize;

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Availability {
        pub available: bool,
        pub on_device: bool,
        pub reason: Option<String>,
    }

    #[tauri::command]
    pub fn is_available() -> Availability {
        Availability {
            available: false,
            on_device: false,
            reason: Some("Native speech recognition is only available on mobile.".into()),
        }
    }

    #[tauri::command]
    pub fn start() -> Result<(), String> {
        Err("Native speech recognition is only available on mobile.".into())
    }

    #[tauri::command]
    pub fn stop() -> Result<(), String> {
        Ok(())
    }

    #[tauri::command]
    pub fn cancel() -> Result<(), String> {
        Ok(())
    }
}

/// Initializes the plugin.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    let builder = Builder::new("speech");
    #[cfg(desktop)]
    let builder = builder.invoke_handler(tauri::generate_handler![
        desktop::is_available,
        desktop::start,
        desktop::stop,
        desktop::cancel
    ]);
    builder
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            _api.register_android_plugin(PLUGIN_IDENTIFIER, "SpeechPlugin")?;
            Ok(())
        })
        .build()
}

#[cfg(all(test, desktop))]
mod tests {
    #[test]
    fn desktop_reports_unavailable_rather_than_failing() {
        let a = super::desktop::is_available();
        assert!(!a.available);
        assert!(a.reason.is_some());
        assert!(super::desktop::start().is_err());
        assert!(super::desktop::stop().is_ok());
    }
}
