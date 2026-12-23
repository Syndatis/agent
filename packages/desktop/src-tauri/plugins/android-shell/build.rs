//! The plugin lives on the Android side: its `load` hook applies the window
//! insets, `open_url` hands a link to the system browser, and `set_bar_color`
//! paints the strips behind the system bars.
const COMMANDS: &[&str] = &["open_url", "set_bar_color"];

fn main() {
    let result = tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .try_build();
    if !(cfg!(docsrs) && std::env::var("TARGET").unwrap().contains("android")) {
        result.unwrap();
    }
}
