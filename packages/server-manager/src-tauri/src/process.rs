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

#[cfg(test)]
mod tests {
    use super::*;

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
