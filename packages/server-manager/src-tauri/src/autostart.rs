//! Launch-on-login, via a freedesktop `~/.config/autostart` entry.
//!
//! Written by hand rather than with a plugin: the entry is three lines, and
//! the only thing that varies is this binary's own path.

use std::path::PathBuf;

const ENTRY_NAME: &str = "syndatis-server-manager.desktop";

fn autostart_dir() -> PathBuf {
    let base = std::env::var("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into())).join(".config")
        });
    base.join("autostart")
}

fn entry_path() -> PathBuf {
    autostart_dir().join(ENTRY_NAME)
}

pub fn is_enabled() -> bool {
    entry_path().is_file()
}

pub fn set(enabled: bool) -> Result<(), String> {
    if enabled {
        enable()
    } else {
        disable()
    }
}

fn enable() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("could not locate this binary: {e}"))?;
    let dir = autostart_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let entry = desktop_entry(&exe.display().to_string());
    std::fs::write(entry_path(), entry).map_err(|e| format!("{}: {e}", entry_path().display()))
}

fn disable() -> Result<(), String> {
    match std::fs::remove_file(entry_path()) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("{}: {error}", entry_path().display())),
    }
}

fn desktop_entry(exec: &str) -> String {
    format!(
        "[Desktop Entry]\n\
         Type=Application\n\
         Name=Syndatis Server Manager\n\
         Comment=Tray manager for the Syndatis Agent server\n\
         Exec={exec}\n\
         Terminal=false\n\
         X-GNOME-Autostart-enabled=true\n"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entry_names_the_binary_and_is_a_valid_desktop_file() {
        let entry = desktop_entry("/opt/syndatis/server-manager");
        assert!(entry.starts_with("[Desktop Entry]\n"));
        assert!(entry.contains("Exec=/opt/syndatis/server-manager\n"));
        assert!(entry.contains("Type=Application\n"));
        assert!(entry.ends_with('\n'));
    }
}
