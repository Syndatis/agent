//! Window chrome for the mobile app.
//!
//! The generated Android activity draws edge to edge, and with a modern
//! target SDK that cannot be turned off: the webview extends under the
//! status bar, the navigation bar and the keyboard, and Android's webview
//! exposes none of those as `env(safe-area-inset-*)`. The composer and the
//! new-session button sat under the navigation bar. `ShellPlugin.kt` listens
//! for the window insets and keeps the webview inside them. The strips left
//! around the webview take the color profile of the server (`set_bar_color`,
//! called by `src/lib/appearance.ts`).

use tauri::{
    plugin::{Builder, TauriPlugin},
    Runtime,
};

#[cfg(target_os = "android")]
const PLUGIN_IDENTIFIER: &str = "com.syndatis.shell";

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("android-shell")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            _api.register_android_plugin(PLUGIN_IDENTIFIER, "ShellPlugin")?;
            Ok(())
        })
        .build()
}
