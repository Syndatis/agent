//! Locations under `~/.synagent` that the manager reads and writes.
//!
//! The Node side resolves these through `FileService.getSynagentDir()`; this
//! module is the Rust mirror of that. Kept in one place so the supervisor,
//! the key store and the runtime handshake cannot drift apart.

use std::path::PathBuf;

/// `~/.synagent`, created 0700 if absent (it holds the launch token and the
/// API keys). Falls back to `./.synagent` when `HOME` is unset, matching what
/// the Tauri desktop shell does for its handlers config.
pub fn synagent_dir() -> PathBuf {
    let dir = std::env::var("HOME")
        .map(|home| PathBuf::from(home).join(".synagent"))
        .unwrap_or_else(|_| PathBuf::from(".synagent"));
    let _ = create_private_dir(&dir);
    dir
}

#[cfg(unix)]
fn create_private_dir(dir: &std::path::Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)
}

#[cfg(not(unix))]
fn create_private_dir(dir: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)
}

pub fn settings_file() -> PathBuf {
    synagent_dir().join("server-manager.json")
}

/// Handshake file describing the server that is currently up. Written by
/// whoever owns that server, read by clients deciding whether to adopt it.
pub fn runtime_file() -> PathBuf {
    synagent_dir().join("server.runtime.json")
}

pub fn api_keys_db() -> PathBuf {
    synagent_dir().join("api_keys.sqlite")
}

/// `~/.synagent/logs`, created if absent.
pub fn logs_dir() -> PathBuf {
    let dir = synagent_dir().join("logs");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// The log the supervisor appends this launch's server output to.
pub fn server_log_file() -> PathBuf {
    logs_dir().join("server.log")
}

/// Find the Syndatis checkout to run the server from.
///
/// Tried in order:
/// 1. `SYNDATIS_WORKSPACE_ROOT`, for anyone who wants to be explicit.
/// 2. Upwards from this binary's own location. This is the one that matters
///    for a desktop launcher: a menu entry runs with the working directory set
///    to `$HOME` (or `/`), so walking up from the CWD finds nothing, while the
///    binary itself sits at `<root>/packages/server-manager/src-tauri/target/
///    release/…` and leads straight home.
/// 3. Upwards from the current directory, which is what works when the app is
///    launched from a terminal inside the checkout.
///
/// Returns `None` when none of them find a `pnpm-workspace.yaml`; the caller
/// turns that into "set the workspace folder in Settings".
pub fn resolve_workspace_root() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("SYNDATIS_WORKSPACE_ROOT") {
        let path = PathBuf::from(explicit);
        if is_workspace(&path) {
            return Some(path);
        }
    }
    std::env::current_exe()
        .ok()
        .and_then(|exe| ascend_to_workspace(&exe))
        .or_else(|| std::env::current_dir().ok().and_then(|cwd| ascend_to_workspace(&cwd)))
}

/// Walk `start` and its ancestors looking for a workspace marker.
///
/// The depth cap is generous enough for `target/release/<binary>` nested under
/// `packages/<pkg>/src-tauri` (six levels) plus room for a deeper checkout path.
fn ascend_to_workspace(start: &std::path::Path) -> Option<PathBuf> {
    start.ancestors().take(12).find(|dir| is_workspace(dir)).map(|dir| dir.to_path_buf())
}

fn is_workspace(dir: &std::path::Path) -> bool {
    dir.join("pnpm-workspace.yaml").is_file()
}

/// The compiled server entry point inside a workspace checkout.
pub fn server_entry(workspace_root: &std::path::Path) -> PathBuf {
    workspace_root
        .join("packages")
        .join("server")
        .join("dist")
        .join("src")
        .join("server")
        .join("main.js")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace_at(name: &str) -> PathBuf {
        let root = std::env::temp_dir().join(name);
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("packages/server-manager/src-tauri/target/release"))
            .expect("nested layout");
        std::fs::write(root.join("pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
            .expect("workspace marker");
        root
    }

    #[test]
    fn ascends_from_a_binary_buried_in_target_release() {
        let root = workspace_at("syndatis-paths-from-exe");
        let exe = root
            .join("packages/server-manager/src-tauri/target/release")
            .join("syndatis-server-manager");
        std::fs::write(&exe, b"stub").expect("stub binary");
        assert_eq!(ascend_to_workspace(&exe).as_deref(), Some(root.as_path()));
    }

    #[test]
    fn ascends_from_a_directory_inside_the_checkout() {
        let root = workspace_at("syndatis-paths-from-cwd");
        let deep = root.join("packages/server-manager/src-tauri");
        assert_eq!(ascend_to_workspace(&deep).as_deref(), Some(root.as_path()));
    }

    #[test]
    fn gives_up_outside_the_discovery_depth() {
        let stray = std::env::temp_dir().join("syndatis-paths-stray").join("nested/".repeat(13));
        let _ = std::fs::remove_dir_all(&stray);
        std::fs::create_dir_all(&stray).expect("temp dir");
        assert!(!is_workspace(&stray));
        assert_eq!(ascend_to_workspace(&stray), None);
    }

    #[cfg(unix)]
    #[test]
    fn the_synagent_directory_is_created_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target/test-scratch")
            .join(format!("paths-private-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        create_private_dir(&dir).expect("created");
        let mode = std::fs::metadata(&dir).expect("stat").permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_root_itself_counts_as_a_workspace() {
        let root = workspace_at("syndatis-paths-self");
        assert_eq!(ascend_to_workspace(&root).as_deref(), Some(root.as_path()));
    }
}
