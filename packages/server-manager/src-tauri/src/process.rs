//! Signalling a server process we own but do not hold a `Child` for.
//!
//! Needed because a manager that was SIGKILLed leaves its server running. The
//! next manager launch can prove that server is one of ours — the handshake
//! file says `owner: "server-manager"` and names a pid, and `/api/health`
//! reports the same pid — and should be able to stop it. Without this it would
//! show as adopted forever, and the one tool whose job is managing that server
//! could not touch it.

/// Is a process with this pid alive? `kill(pid, 0)` performs the permission
/// and existence checks without delivering a signal.
#[cfg(unix)]
pub fn is_alive(pid: u32) -> bool {
    // Safety: `kill` with signal 0 only inspects; it cannot affect the target.
    unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
}

#[cfg(not(unix))]
pub fn is_alive(_pid: u32) -> bool {
    false
}

/// Ask a process to exit. Returns false when the signal could not be sent at
/// all (gone already, or not ours to signal).
#[cfg(unix)]
pub fn terminate(pid: u32) -> bool {
    // Safety: a plain SIGTERM to a pid this process is allowed to signal.
    unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) == 0 }
}

#[cfg(not(unix))]
pub fn terminate(_pid: u32) -> bool {
    false
}

/// Insist. Used only after `terminate` has been given time to work.
#[cfg(unix)]
pub fn kill_hard(pid: u32) -> bool {
    // Safety: SIGKILL to a pid this process is allowed to signal.
    unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) == 0 }
}

#[cfg(not(unix))]
pub fn kill_hard(_pid: u32) -> bool {
    false
}

/// The manager's binary name, as `/proc/<pid>/exe` names it.
pub const MANAGER_BINARY: &str = "syndatis-server-manager";

/// Is `pid` a running server manager? Read from `/proc/<pid>/exe`, whose
/// target gains " (deleted)" once the binary is rebuilt under a running
/// process, and from `/proc/<pid>/comm` (the first 15 characters of the
/// name) when the link cannot be read.
#[cfg(target_os = "linux")]
pub fn is_server_manager(pid: u32) -> bool {
    if let Ok(target) = std::fs::read_link(format!("/proc/{pid}/exe")) {
        let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        return name.trim_end_matches(" (deleted)") == MANAGER_BINARY;
    }
    std::fs::read_to_string(format!("/proc/{pid}/comm"))
        .map(|comm| comm.trim() == &MANAGER_BINARY[..15])
        .unwrap_or(false)
}

/// Without `/proc` a live pid is taken to be a manager: the caller then
/// leaves the server alone, which is the safe answer.
#[cfg(not(target_os = "linux"))]
pub fn is_server_manager(pid: u32) -> bool {
    is_alive(pid)
}

/// Is a server manager other than this process running?
#[cfg(target_os = "linux")]
pub fn another_server_manager_running() -> bool {
    let own = std::process::id();
    let Ok(entries) = std::fs::read_dir("/proc") else { return false };
    entries
        .filter_map(|entry| entry.ok()?.file_name().to_str()?.parse::<u32>().ok())
        .any(|pid| pid != own && is_server_manager(pid))
}

#[cfg(not(target_os = "linux"))]
pub fn another_server_manager_running() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    #[test]
    fn a_process_that_is_not_the_manager_is_not_taken_for_one() {
        // The test binary is not named syndatis-server-manager, and neither is init.
        assert!(!is_server_manager(std::process::id()));
        assert!(!is_server_manager(0x7FFF_FFFF));
    }

    #[test]
    fn our_own_process_is_alive() {
        assert!(is_alive(std::process::id()));
    }

    #[test]
    fn pid_zero_is_never_a_server_of_ours() {
        // kill(0, 0) addresses the whole process group, which would be a
        // catastrophic thing to signal. Callers must never pass 0; this
        // documents that the supervisor filters it out first.
        assert!(!super::super::supervisor::is_signalable_pid(0));
    }

    #[test]
    fn an_impossible_pid_is_not_alive() {
        // Well above /proc/sys/kernel/pid_max on any normal system.
        assert!(!is_alive(0x7FFF_FFFF));
    }
}
