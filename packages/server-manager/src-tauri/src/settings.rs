//! User-editable manager settings, persisted at `~/.synagent/server-manager.json`.

use serde::{Deserialize, Serialize};

use crate::paths;

fn default_host() -> String {
    "127.0.0.1".to_string()
}

fn default_port() -> u16 {
    4040
}

fn default_node_bin() -> String {
    "node".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default = "default_host")]
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    /// `node` by default; an absolute path when the user runs a version manager
    /// whose shims are not on the desktop session's PATH.
    #[serde(default = "default_node_bin")]
    pub node_bin: String,
    /// Workspace checkout to run the server from. `None` means "discover by
    /// walking up from the manager's working directory".
    #[serde(default)]
    pub workspace_root: Option<String>,
    /// Start the server as soon as the manager launches.
    #[serde(default)]
    pub start_on_launch: bool,
    /// Install a `~/.config/autostart` entry for the manager itself.
    #[serde(default)]
    pub autostart: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            host: default_host(),
            port: default_port(),
            node_bin: default_node_bin(),
            workspace_root: None,
            start_on_launch: false,
            autostart: false,
        }
    }
}

impl Settings {
    pub fn base_url(&self) -> String {
        format!("http://{}:{}", self.host, self.port)
    }

    /// Read the settings file, falling back to defaults when it is missing or
    /// unparseable. A corrupt file must not stop the tray from coming up — the
    /// user's way to fix it is the settings window, which needs the app running.
    pub fn load() -> Self {
        let path = paths::settings_file();
        let Ok(text) = std::fs::read_to_string(&path) else {
            return Self::default();
        };
        match serde_json::from_str(&text) {
            Ok(settings) => settings,
            Err(error) => {
                eprintln!("[server-manager] ignoring unreadable {}: {error}", path.display());
                Self::default()
            }
        }
    }

    pub fn save(&self) -> Result<(), String> {
        let path = paths::settings_file();
        let text = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(&path, text).map_err(|e| format!("{}: {e}", path.display()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_fields_fall_back_to_defaults() {
        let settings: Settings = serde_json::from_str("{}").expect("empty object parses");
        assert_eq!(settings, Settings::default());
        assert_eq!(settings.base_url(), "http://127.0.0.1:4040");
    }

    #[test]
    fn partial_file_keeps_the_other_defaults() {
        let settings: Settings =
            serde_json::from_str(r#"{"port": 5000, "autostart": true}"#).expect("parses");
        assert_eq!(settings.port, 5000);
        assert!(settings.autostart);
        assert_eq!(settings.host, "127.0.0.1");
        assert_eq!(settings.node_bin, "node");
        assert_eq!(settings.base_url(), "http://127.0.0.1:5000");
    }

    #[test]
    fn round_trips_through_json() {
        let settings = Settings {
            host: "0.0.0.0".into(),
            port: 9999,
            node_bin: "/usr/local/bin/node".into(),
            workspace_root: Some("/home/dev/syndatis-agent".into()),
            start_on_launch: true,
            autostart: true,
        };
        let text = serde_json::to_string(&settings).expect("serializes");
        assert_eq!(serde_json::from_str::<Settings>(&text).expect("parses"), settings);
    }
}
