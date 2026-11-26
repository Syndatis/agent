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
    let entry = desktop_entry(&exec_quoted(&exe.display().to_string()));
    std::fs::write(entry_path(), entry).map_err(|e| format!("{}: {e}", entry_path().display()))
}

fn disable() -> Result<(), String> {
    match std::fs::remove_file(entry_path()) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("{}: {error}", entry_path().display())),
    }
}

/// The binary's path as one `Exec` argument. The desktop-entry spec splits
/// `Exec` on spaces, so a path with one is quoted, with `"`, `` ` ``, `$` and
/// `\` escaped inside the quotes. Then each backslash is doubled again,
/// because `Exec` is a string value, whose own escapes are read first. A `%`
/// starts a field code, so a literal one is written `%%`.
fn exec_quoted(path: &str) -> String {
    let plain = !path.is_empty() && path.chars().all(|c| c.is_ascii_alphanumeric() || "/._-+,:@%".contains(c));
    if plain {
        return path.replace('%', "%%");
    }
    let mut quoted = String::from("\"");
    for c in path.chars() {
        if matches!(c, '"' | '`' | '$' | '\\') {
            quoted.push('\\');
        }
        quoted.push(c);
    }
    quoted.push('"');
    quoted.replace('\\', "\\\\").replace('%', "%%")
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

    #[test]
    fn a_plain_path_is_left_as_is() {
        assert_eq!(exec_quoted("/opt/syndatis/server-manager"), "/opt/syndatis/server-manager");
        assert_eq!(exec_quoted("/opt/100%/manager"), "/opt/100%%/manager");
    }

    #[test]
    fn a_path_with_spaces_or_specials_is_quoted_per_the_spec() {
        assert_eq!(exec_quoted("/home/user/My Projects/manager"), "\"/home/user/My Projects/manager\"");
        // `$` escaped inside the quotes, then the backslash doubled for the string value.
        assert_eq!(exec_quoted("/a b/$x"), "\"/a b/\\\\$x\"");
        assert_eq!(exec_quoted("/a\"b"), "\"/a\\\\\"b\"");
    }
}
