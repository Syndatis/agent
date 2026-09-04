// Prevents an additional console window from opening on Windows in release
// builds. No-op on other platforms.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    syndatis_desktop_spike_lib::run();
}
