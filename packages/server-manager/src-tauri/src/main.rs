// Windows release builds should not pop a console window behind the tray.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    syndatis_server_manager_lib::run()
}
