//! API keys in `~/.synagent/api_keys.sqlite`.
//!
//! Same table the server reads in `POST /api/sessions` and the same shape
//! `packages/server/scripts/generate_api_key.ts` writes, so a key minted here
//! works immediately — the server re-queries the table per handshake rather
//! than caching it, so nothing needs restarting.

use rusqlite::{params, Connection};
use serde::Serialize;

use crate::paths;

/// A key as `create` returns it: the one time the full value is handed out.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApiKey {
    pub id: i64,
    pub key: String,
    pub creation_date: String,
    pub description: Option<String>,
    pub status: String,
}

/// A key as `list` returns it: its first and last characters, enough to tell
/// rows apart and to match one against a client's configuration, so a
/// listing never carries a working credential.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyListing {
    pub id: i64,
    pub hint: String,
    pub creation_date: String,
    pub description: Option<String>,
    pub status: String,
}

/// `a1b2c3d4…9f0e`. A value too short to keep 12 characters of hidden is
/// shown as `…` alone.
pub fn hint(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.len() < 24 {
        return "…".into();
    }
    let head: String = chars[..8].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}…{tail}")
}

fn open() -> Result<Connection, String> {
    open_at(&paths::api_keys_db())
}

/// Split from `open` so the tests can drive a scratch database instead of the
/// real `~/.synagent` one.
fn open_at(path: &std::path::Path) -> Result<Connection, String> {
    let connection = Connection::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    connection
        .execute_batch(
            "CREATE TABLE IF NOT EXISTS api_keys (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                key TEXT NOT NULL UNIQUE,
                creation_date TEXT NOT NULL,
                description TEXT,
                status TEXT NOT NULL DEFAULT 'active'
            );",
        )
        .map_err(|e| e.to_string())?;
    restrict(path);
    Ok(connection)
}

#[cfg(unix)]
fn restrict(path: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn restrict(_path: &std::path::Path) {}

pub fn list() -> Result<Vec<ApiKeyListing>, String> {
    list_in(&open()?)
}

fn list_in(connection: &Connection) -> Result<Vec<ApiKeyListing>, String> {
    let mut statement = connection
        .prepare("SELECT id, key, creation_date, description, status FROM api_keys ORDER BY id DESC")
        .map_err(|e| e.to_string())?;
    let rows = statement
        .query_map([], |row| {
            Ok(ApiKeyListing {
                id: row.get(0)?,
                hint: hint(&row.get::<_, String>(1)?),
                creation_date: row.get(2)?,
                description: row.get(3)?,
                status: row.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

/// Mint a key and return its full value. This is the only moment the caller
/// sees it in full; `list` gives out only a hint of it.
pub fn create(description: Option<String>) -> Result<ApiKey, String> {
    create_in(&open()?, description)
}

fn create_in(connection: &Connection, description: Option<String>) -> Result<ApiKey, String> {
    let key = generate();
    let creation_date = now_iso8601();
    connection
        .execute(
            "INSERT INTO api_keys (key, creation_date, description, status) VALUES (?1, ?2, ?3, 'active')",
            params![key, creation_date, description],
        )
        .map_err(|e| e.to_string())?;
    Ok(ApiKey {
        id: connection.last_insert_rowid(),
        key,
        creation_date,
        description,
        status: "active".into(),
    })
}

/// Flip a key to `revoked`. Kept as a status change rather than a delete so
/// the row still explains a later "invalid API key" in the server log.
pub fn revoke(id: i64) -> Result<(), String> {
    revoke_in(&open()?, id)
}

fn revoke_in(connection: &Connection, id: i64) -> Result<(), String> {
    let changed = connection
        .execute("UPDATE api_keys SET status = 'revoked' WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    if changed == 0 {
        return Err(format!("no API key with id {id}"));
    }
    Ok(())
}

pub fn delete(id: i64) -> Result<(), String> {
    delete_in(&open()?, id)
}

fn delete_in(connection: &Connection, id: i64) -> Result<(), String> {
    let changed = connection
        .execute("DELETE FROM api_keys WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    if changed == 0 {
        return Err(format!("no API key with id {id}"));
    }
    Ok(())
}

/// 256 bits of system entropy, hex-encoded — the same shape and strength as
/// `generate_api_key.ts`'s `crypto.randomBytes(32).toString('hex')`.
fn generate() -> String {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).expect("system entropy unavailable");
    let mut out = String::with_capacity(64);
    for byte in bytes.iter() {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

/// `YYYY-MM-DDTHH:MM:SS.sssZ`, matching the `new Date().toISOString()` values
/// already in the table. Hand-rolled to avoid pulling in a date crate for one
/// format; the civil-date conversion is the standard days-from-epoch algorithm.
fn now_iso8601() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    format_iso8601(now.as_secs() as i64, now.subsec_millis())
}

fn format_iso8601(epoch_seconds: i64, millis: u32) -> String {
    let days = epoch_seconds.div_euclid(86_400);
    let seconds_of_day = epoch_seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        seconds_of_day / 3600,
        (seconds_of_day % 3600) / 60,
        seconds_of_day % 60,
    )
}

/// Howard Hinnant's `civil_from_days`: days since 1970-01-01 → (y, m, d).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_keys_are_64_hex_chars_and_distinct() {
        let a = generate();
        let b = generate();
        assert_eq!(a.len(), 64);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn formats_the_epoch() {
        assert_eq!(format_iso8601(0, 0), "1970-01-01T00:00:00.000Z");
    }

    #[test]
    fn formats_a_known_instant() {
        // 2026-09-11T12:34:56.789Z
        assert_eq!(format_iso8601(1_789_130_096, 789), "2026-09-11T12:34:56.789Z");
    }

    #[test]
    fn handles_a_leap_day() {
        // 2024-02-29T00:00:00Z
        assert_eq!(format_iso8601(1_709_164_800, 0), "2024-02-29T00:00:00.000Z");
    }

    fn scratch_db() -> Connection {
        // In-memory, so each test gets its own table with no file to clean up.
        open_at(std::path::Path::new(":memory:")).expect("scratch database")
    }

    #[test]
    fn a_new_key_is_active_and_listed() {
        let db = scratch_db();
        let created = create_in(&db, Some("VS Code on this laptop".into())).expect("created");
        assert_eq!(created.status, "active");
        assert_eq!(created.key.len(), 64);

        let listed = list_in(&db).expect("listed");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, created.id);
        assert_eq!(listed[0].hint, hint(&created.key));
        assert_eq!(listed[0].description, created.description);
    }

    #[test]
    fn a_listing_never_carries_the_whole_key() {
        let db = scratch_db();
        let created = create_in(&db, None).expect("created");
        let listed = list_in(&db).expect("listed");
        assert!(!serde_json::to_string(&listed).expect("serializes").contains(&created.key));
        assert_eq!(listed[0].hint, format!("{}…{}", &created.key[..8], &created.key[60..]));
    }

    #[test]
    fn a_short_value_is_hidden_entirely() {
        assert_eq!(hint("short"), "…");
        assert_eq!(hint(&"a".repeat(23)), "…");
        assert_eq!(hint(&format!("{}beef", "a".repeat(60))), "aaaaaaaa…beef");
    }

    #[test]
    fn listing_is_newest_first() {
        let db = scratch_db();
        let first = create_in(&db, Some("first".into())).expect("created");
        let second = create_in(&db, Some("second".into())).expect("created");
        let listed = list_in(&db).expect("listed");
        assert_eq!(listed[0].id, second.id);
        assert_eq!(listed[1].id, first.id);
    }

    #[test]
    fn revoking_keeps_the_row_but_changes_its_status() {
        let db = scratch_db();
        let key = create_in(&db, None).expect("created");
        revoke_in(&db, key.id).expect("revoked");

        let listed = list_in(&db).expect("listed");
        assert_eq!(listed.len(), 1, "revoke must not delete the row");
        assert_eq!(listed[0].status, "revoked");
        assert_eq!(listed[0].id, key.id);
    }

    #[test]
    fn deleting_removes_the_row() {
        let db = scratch_db();
        let key = create_in(&db, None).expect("created");
        delete_in(&db, key.id).expect("deleted");
        assert!(list_in(&db).expect("listed").is_empty());
    }

    #[test]
    fn operating_on_an_unknown_id_says_so() {
        let db = scratch_db();
        assert!(revoke_in(&db, 999).unwrap_err().contains("999"));
        assert!(delete_in(&db, 999).unwrap_err().contains("999"));
    }

    #[test]
    fn a_description_is_optional() {
        let db = scratch_db();
        let key = create_in(&db, None).expect("created");
        assert_eq!(key.description, None);
        assert_eq!(list_in(&db).expect("listed")[0].description, None);
    }

    #[test]
    fn the_schema_matches_what_the_server_expects() {
        // packages/server/src/server/main.ts selects `key, status` from a table
        // it creates with this same DDL. Prove our table satisfies that query.
        let db = scratch_db();
        let created = create_in(&db, Some("probe".into())).expect("created");
        let (key, status): (String, String) = db
            .query_row(
                "SELECT key, status FROM api_keys WHERE key = ?1",
                params![created.key],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .expect("the server's query shape works against our table");
        assert_eq!(key, created.key);
        assert_eq!(status, "active");
    }
}
