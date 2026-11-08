//! The plugin lives on the Android side: its `load` hook applies the window
//! insets, and `open_url` hands a link to the system browser.
const COMMANDS: &[&str] = &["open_url"];

fn main() {
    let result = tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .try_build();
    if !(cfg!(docsrs) && std::env::var("TARGET").unwrap().contains("android")) {
        result.unwrap();
    }
}
