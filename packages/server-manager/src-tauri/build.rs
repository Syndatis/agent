fn main() {
    warn_if_built_without_the_tauri_cli();
    tauri_build::build()
}

/// Shout when a release build is made with bare `cargo build`.
///
/// `tauri build` runs the frontend build and prepares the context before
/// invoking cargo; plain `cargo build --release` does neither, and the binary
/// it writes — to the very path a desktop launcher points at — silently falls
/// back to loading `devUrl`. The window then shows "can't connect to
/// 127.0.0.1" with nothing in any log to explain it. A warning at the moment
/// of creation is much cheaper than rediscovering that.
///
/// `TAURI_CLI_VERBOSITY` is the marker: it is the one `TAURI_*` variable the
/// v2 CLI exports into the cargo environment for a desktop build.
fn warn_if_built_without_the_tauri_cli() {
    println!("cargo:rerun-if-env-changed=TAURI_CLI_VERBOSITY");
    let driven_by_cli = std::env::var_os("TAURI_CLI_VERBOSITY").is_some();
    let release = std::env::var("PROFILE").map(|p| p == "release").unwrap_or(false);
    if release && !driven_by_cli {
        println!(
            "cargo:warning=Built without the Tauri CLI: this binary will try to load the Vite dev \
             server instead of the bundled window. Use `pnpm manager:build` (tauri build) instead \
             of `cargo build --release`."
        );
    }
}
