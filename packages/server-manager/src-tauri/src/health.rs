//! Polling `GET /api/health` on the managed server.

use std::time::Duration;

use serde::{Deserialize, Serialize};

/// The unauthenticated payload served by `packages/server/src/routes/healthRoutes.ts`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    pub status: String,
    pub pid: u32,
    pub started_at: String,
    pub uptime_seconds: u64,
    pub version: String,
    pub host: String,
    pub port: u16,
    pub managed: bool,
}

/// Ask `base_url` whether a Syndatis server is alive there.
///
/// `None` covers every negative case alike — nothing listening, a connection
/// refused, a timeout, or *something else* answering on that port whose body is
/// not our health payload. The caller only ever needs "is our server up".
pub fn probe(base_url: &str, timeout: Duration) -> Option<Health> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(timeout))
        .build()
        .into();
    let mut response = agent.get(&format!("{base_url}/api/health")).call().ok()?;
    let body = response.body_mut().read_to_string().ok()?;
    parse(&body)
}

/// Does the server at `base_url` accept `token` as its launch token? Asked of
/// an authenticated route, so a yes means the server was started with that
/// token: a replacement it handed over to, not a stranger on the port.
pub fn token_accepted(base_url: &str, token: &str, timeout: Duration) -> bool {
    if token.is_empty() {
        return false;
    }
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(timeout))
        .build()
        .into();
    agent.get(&format!("{base_url}/api/system/status")).header("x-api-key", token).call().is_ok()
}

/// Split out from the transport so the "wrong thing on our port" case is
/// testable without a socket.
pub fn parse(body: &str) -> Option<Health> {
    let health: Health = serde_json::from_str(body).ok()?;
    (health.status == "ok").then_some(health)
}

#[cfg(test)]
mod tests {
    use super::*;

    const GOOD: &str = r#"{
        "status":"ok","pid":1234,"startedAt":"2026-09-11T12:00:00.000Z",
        "uptimeSeconds":42,"version":"1.0.0","host":"127.0.0.1",
        "port":4040,"managed":true
    }"#;

    #[test]
    fn parses_the_server_payload() {
        let health = parse(GOOD).expect("parses");
        assert_eq!(health.pid, 1234);
        assert_eq!(health.port, 4040);
        assert_eq!(health.uptime_seconds, 42);
        assert!(health.managed);
    }

    #[test]
    fn rejects_a_stranger_on_our_port() {
        assert!(parse("<html>hello</html>").is_none());
        assert!(parse(r#"{"status":"degraded"}"#).is_none());
        assert!(parse(r#"{"ok":true}"#).is_none());
    }

    #[test]
    fn probe_on_a_dead_port_is_none() {
        // Port 1 is privileged and unbound; the connection fails immediately.
        assert!(probe("http://127.0.0.1:1", Duration::from_millis(250)).is_none());
    }

    #[test]
    fn no_token_is_accepted_on_a_dead_port_or_when_empty() {
        assert!(!token_accepted("http://127.0.0.1:1", "deadbeef", Duration::from_millis(250)));
        assert!(!token_accepted("http://127.0.0.1:1", "", Duration::from_millis(250)));
    }
}
