//! The channel's durable state, in its own SQLite file so it never shares a
//! migration with the process database:
//!
//! - `outbox`: events this server still has to get to a peer, in send order
//!   (`seq`) per peer. A row leaves only when the peer accepted it (Deliver)
//!   or acked it (Stream), or when it expires into `dead`.
//! - `seen`: events this server handled, by sender and id, with the handler's
//!   result, so a repeat is answered again without running the handler.
//! - `cursor`: per streaming peer, the last `seq` this server handled, so a
//!   new stream resumes after it.
//! - `dead`: events given up on, for the admin page and logs.

use std::path::Path;

use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};

/// Events not delivered within this long are given up on (Yiheng, 2026-12-22).
pub const EVENT_TTL_MS: i64 = 24 * 60 * 60 * 1000;
/// Delivery attempts before an event is given up on.
pub const MAX_ATTEMPTS: i64 = 30;
/// Seen ids outlive every resend of the same event.
pub const SEEN_TTL_MS: i64 = 2 * EVENT_TTL_MS;
/// Dead events are kept this long for inspection.
pub const DEAD_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;

const SCHEMA: &str = r#"
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS outbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    peer TEXT NOT NULL,
    id TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    coalesce_key TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
);
CREATE INDEX IF NOT EXISTS outbox_peer_seq ON outbox(peer, seq);
CREATE TABLE IF NOT EXISTS seen (
    sender TEXT NOT NULL,
    id TEXT NOT NULL,
    result TEXT,
    seen_ms INTEGER NOT NULL,
    PRIMARY KEY (sender, id)
);
CREATE TABLE IF NOT EXISTS cursor (
    peer TEXT PRIMARY KEY,
    seq INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dead (
    seq INTEGER NOT NULL,
    peer TEXT NOT NULL,
    id TEXT NOT NULL,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    reason TEXT NOT NULL,
    dead_ms INTEGER NOT NULL
);
"#;

/// One queued event.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OutboxEvent {
    pub seq: i64,
    pub peer: String,
    pub id: String,
    pub event_type: String,
    pub payload: String,
    pub created_at: String,
    pub attempts: i64,
}

/// One event given up on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeadEvent {
    pub peer: String,
    pub id: String,
    pub event_type: String,
    pub created_at: String,
    pub reason: String,
}

/// A handled event: `result` is the handler's answer, if it gave one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Seen {
    pub result: Option<String>,
}

pub struct Store {
    conn: Mutex<Connection>,
}

fn err(e: rusqlite::Error) -> String {
    e.to_string()
}

impl Store {
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let conn = Connection::open(path).map_err(err)?;
        conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(err)?;
        conn.execute_batch(SCHEMA).map_err(err)?;
        Ok(Self { conn: Mutex::new(conn) })
    }

    pub fn open_in_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(err)?;
        conn.execute_batch(SCHEMA).map_err(err)?;
        Ok(Self { conn: Mutex::new(conn) })
    }

    /// Close the database file now (Windows can't delete an open file).
    /// Later calls fail: the store is left with an empty in-memory database.
    pub fn close(&self) {
        if let Ok(empty) = Connection::open_in_memory() {
            drop(std::mem::replace(&mut *self.conn.lock(), empty));
        }
    }

    /// Queue an event for `peer`. With a `coalesce_key`, an event with the
    /// same key still waiting for that peer stands for this one: its id is
    /// returned and nothing is added. Returns the event's id.
    #[allow(clippy::too_many_arguments)]
    pub fn enqueue(
        &self,
        peer: &str,
        id: &str,
        event_type: &str,
        payload: &str,
        created_at: &str,
        now_ms: i64,
        coalesce_key: Option<&str>,
    ) -> Result<String, String> {
        let conn = self.conn.lock();
        if let Some(key) = coalesce_key {
            let existing: Option<String> = conn
                .query_row(
                    "SELECT id FROM outbox WHERE peer = ?1 AND coalesce_key = ?2 AND attempts = 0 ORDER BY seq LIMIT 1",
                    params![peer, key],
                    |row| row.get(0),
                )
                .optional()
                .map_err(err)?;
            if let Some(existing) = existing {
                return Ok(existing);
            }
        }
        conn.execute(
            "INSERT INTO outbox (peer, id, type, payload, created_at, created_ms, coalesce_key) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![peer, id, event_type, payload, created_at, now_ms, coalesce_key],
        )
        .map_err(err)?;
        Ok(id.to_owned())
    }

    /// Count events up to `up_to_seq` as sent to `peer` (handed to its
    /// stream): a later event with the same coalesce key is then queued on its
    /// own, since the peer may have handled the sent one before that change.
    pub fn mark_sent(&self, peer: &str, up_to_seq: i64) -> Result<(), String> {
        self.conn
            .lock()
            .execute(
                "UPDATE outbox SET attempts = 1 WHERE peer = ?1 AND seq <= ?2 AND attempts = 0",
                params![peer, up_to_seq],
            )
            .map(|_| ())
            .map_err(err)
    }

    /// Events for `peer` after `after_seq`, oldest first.
    pub fn pending(
        &self,
        peer: &str,
        after_seq: i64,
        limit: u32,
    ) -> Result<Vec<OutboxEvent>, String> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare_cached(
                "SELECT seq, peer, id, type, payload, created_at, attempts FROM outbox WHERE peer = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3",
            )
            .map_err(err)?;
        let rows = stmt
            .query_map(params![peer, after_seq, limit], |row| {
                Ok(OutboxEvent {
                    seq: row.get(0)?,
                    peer: row.get(1)?,
                    id: row.get(2)?,
                    event_type: row.get(3)?,
                    payload: row.get(4)?,
                    created_at: row.get(5)?,
                    attempts: row.get(6)?,
                })
            })
            .map_err(err)?;
        rows.collect::<Result<_, _>>().map_err(err)
    }

    /// Peers with events waiting.
    pub fn peers_with_pending(&self) -> Result<Vec<String>, String> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare_cached("SELECT DISTINCT peer FROM outbox").map_err(err)?;
        let rows = stmt.query_map([], |row| row.get(0)).map_err(err)?;
        rows.collect::<Result<_, _>>().map_err(err)
    }

    /// Drop `peer`'s events up to and including `up_to_seq` (Stream acks).
    pub fn ack(&self, peer: &str, up_to_seq: i64) -> Result<usize, String> {
        self.conn
            .lock()
            .execute("DELETE FROM outbox WHERE peer = ?1 AND seq <= ?2", params![peer, up_to_seq])
            .map_err(err)
    }

    /// Drop one event the peer accepted (Deliver).
    pub fn remove(&self, id: &str) -> Result<(), String> {
        self.conn.lock().execute("DELETE FROM outbox WHERE id = ?1", params![id]).map_err(err)?;
        Ok(())
    }

    /// Count a failed attempt; returns the attempts so far.
    pub fn record_failure(&self, id: &str, error: &str) -> Result<i64, String> {
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE outbox SET attempts = attempts + 1, last_error = ?2 WHERE id = ?1",
            params![id, error],
        )
        .map_err(err)?;
        conn.query_row("SELECT attempts FROM outbox WHERE id = ?1", params![id], |row| row.get(0))
            .optional()
            .map_err(err)
            .map(|a| a.unwrap_or(0))
    }

    /// Move events older than `EVENT_TTL_MS` or past `MAX_ATTEMPTS` to `dead`,
    /// and drop old seen ids and dead events. Returns the events given up on.
    pub fn expire(&self, now_ms: i64) -> Result<Vec<DeadEvent>, String> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(err)?;
        let cutoff = now_ms - EVENT_TTL_MS;
        let mut given_up = Vec::new();
        {
            let mut stmt = tx
                .prepare(
                    "SELECT seq, peer, id, type, payload, created_at, attempts, last_error, created_ms FROM outbox WHERE created_ms < ?1 OR attempts >= ?2",
                )
                .map_err(err)?;
            let rows = stmt
                .query_map(params![cutoff, MAX_ATTEMPTS], |row| {
                    let attempts: i64 = row.get(6)?;
                    let last_error: Option<String> = row.get(7)?;
                    let created_ms: i64 = row.get(8)?;
                    let reason = if created_ms < cutoff {
                        format!("not delivered within 24 h ({attempts} attempts)")
                    } else {
                        format!("failed {attempts} times")
                    };
                    let reason = match last_error {
                        Some(e) if !e.is_empty() => format!("{reason}; last error: {e}"),
                        _ => reason,
                    };
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                        reason,
                    ))
                })
                .map_err(err)?;
            for row in rows {
                given_up.push(row.map_err(err)?);
            }
        }
        for (seq, peer, id, event_type, payload, created_at, reason) in &given_up {
            tx.execute(
                "INSERT INTO dead (seq, peer, id, type, payload, created_at, reason, dead_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![seq, peer, id, event_type, payload, created_at, reason, now_ms],
            )
            .map_err(err)?;
            tx.execute("DELETE FROM outbox WHERE seq = ?1", params![seq]).map_err(err)?;
        }
        tx.execute("DELETE FROM seen WHERE seen_ms < ?1", params![now_ms - SEEN_TTL_MS])
            .map_err(err)?;
        tx.execute("DELETE FROM dead WHERE dead_ms < ?1", params![now_ms - DEAD_TTL_MS])
            .map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(given_up
            .into_iter()
            .map(|(_, peer, id, event_type, _, created_at, reason)| DeadEvent {
                peer,
                id,
                event_type,
                created_at,
                reason,
            })
            .collect())
    }

    /// Events given up on, newest first.
    pub fn dead(&self, limit: u32) -> Result<Vec<DeadEvent>, String> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare_cached("SELECT peer, id, type, created_at, reason FROM dead ORDER BY dead_ms DESC, seq DESC LIMIT ?1")
            .map_err(err)?;
        let rows = stmt
            .query_map(params![limit], |row| {
                Ok(DeadEvent {
                    peer: row.get(0)?,
                    id: row.get(1)?,
                    event_type: row.get(2)?,
                    created_at: row.get(3)?,
                    reason: row.get(4)?,
                })
            })
            .map_err(err)?;
        rows.collect::<Result<_, _>>().map_err(err)
    }

    /// Whether `sender`'s event `id` was handled, and its result.
    pub fn seen(&self, sender: &str, id: &str) -> Result<Option<Seen>, String> {
        self.conn
            .lock()
            .query_row(
                "SELECT result FROM seen WHERE sender = ?1 AND id = ?2",
                params![sender, id],
                |row| Ok(Seen { result: row.get(0)? }),
            )
            .optional()
            .map_err(err)
    }

    pub fn mark_seen(
        &self,
        sender: &str,
        id: &str,
        result: Option<&str>,
        now_ms: i64,
    ) -> Result<(), String> {
        self.conn
            .lock()
            .execute(
                "INSERT OR REPLACE INTO seen (sender, id, result, seen_ms) VALUES (?1, ?2, ?3, ?4)",
                params![sender, id, result, now_ms],
            )
            .map_err(err)?;
        Ok(())
    }

    /// The last `seq` handled from streaming peer `peer` (0 when none).
    pub fn cursor(&self, peer: &str) -> Result<i64, String> {
        self.conn
            .lock()
            .query_row("SELECT seq FROM cursor WHERE peer = ?1", params![peer], |row| row.get(0))
            .optional()
            .map_err(err)
            .map(|s| s.unwrap_or(0))
    }

    pub fn set_cursor(&self, peer: &str, seq: i64) -> Result<(), String> {
        self.conn
            .lock()
            .execute(
                "INSERT INTO cursor (peer, seq) VALUES (?1, ?2) ON CONFLICT(peer) DO UPDATE SET seq = MAX(seq, excluded.seq)",
                params![peer, seq],
            )
            .map_err(err)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(store: &Store, peer: &str, id: &str, now: i64) -> String {
        store.enqueue(peer, id, "t", "{}", "2026-12-22T00:00:00Z", now, None).unwrap()
    }

    #[test]
    fn pending_is_per_peer_and_ordered() {
        let store = Store::open_in_memory().unwrap();
        put(&store, "a", "1", 0);
        put(&store, "b", "2", 0);
        put(&store, "a", "3", 0);
        let ids: Vec<_> = store.pending("a", 0, 10).unwrap().into_iter().map(|e| e.id).collect();
        assert_eq!(ids, ["1", "3"]);
        let first = store.pending("a", 0, 10).unwrap()[0].seq;
        let after: Vec<_> =
            store.pending("a", first, 10).unwrap().into_iter().map(|e| e.id).collect();
        assert_eq!(after, ["3"]);
        assert_eq!(store.peers_with_pending().unwrap().len(), 2);
    }

    #[test]
    fn ack_drops_up_to_seq_for_that_peer_only() {
        let store = Store::open_in_memory().unwrap();
        put(&store, "a", "1", 0);
        put(&store, "b", "2", 0);
        put(&store, "a", "3", 0);
        let seq = store.pending("a", 0, 1).unwrap()[0].seq;
        store.ack("a", seq).unwrap();
        assert_eq!(store.pending("a", 0, 10).unwrap().len(), 1);
        assert_eq!(store.pending("b", 0, 10).unwrap().len(), 1);
    }

    #[test]
    fn close_lets_go_of_the_file() {
        let dir = std::env::temp_dir().join(format!("peer-store-close-{}", std::process::id()));
        let path = dir.join("peer-channel.db");
        let store = Store::open(&path).unwrap();
        put(&store, "p", "1", 0);
        store.close();
        assert!(store.pending("p", 0, 10).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn coalesce_key_keeps_one_waiting_event() {
        let store = Store::open_in_memory().unwrap();
        let a = store.enqueue("p", "1", "t", "{}", "x", 0, Some("k")).unwrap();
        let b = store.enqueue("p", "2", "t", "{}", "x", 0, Some("k")).unwrap();
        assert_eq!(a, "1");
        assert_eq!(b, "1");
        assert_eq!(store.pending("p", 0, 10).unwrap().len(), 1);
        // An event already tried may be on its way: a new one is queued after it.
        store.record_failure("1", "down").unwrap();
        let c = store.enqueue("p", "3", "t", "{}", "x", 0, Some("k")).unwrap();
        assert_eq!(c, "3");
        // So may one handed to the peer's stream.
        let seq = store.pending("p", 0, 10).unwrap()[1].seq;
        store.mark_sent("p", seq).unwrap();
        let d = store.enqueue("p", "4", "t", "{}", "x", 0, Some("k")).unwrap();
        assert_eq!(d, "4");
        assert_eq!(store.enqueue("p", "5", "t", "{}", "x", 0, Some("k")).unwrap(), "4");
    }

    #[test]
    fn expire_moves_old_and_failing_events_to_dead() {
        let store = Store::open_in_memory().unwrap();
        put(&store, "p", "old", 0);
        put(&store, "p", "new", EVENT_TTL_MS);
        put(&store, "p", "failing", EVENT_TTL_MS);
        for _ in 0..MAX_ATTEMPTS {
            store.record_failure("failing", "boom").unwrap();
        }
        let dead = store.expire(EVENT_TTL_MS + 1).unwrap();
        let mut ids: Vec<_> = dead.iter().map(|d| d.id.as_str()).collect();
        ids.sort();
        assert_eq!(ids, ["failing", "old"]);
        assert!(dead.iter().any(|d| d.reason.contains("last error: boom")));
        let left: Vec<_> = store.pending("p", 0, 10).unwrap().into_iter().map(|e| e.id).collect();
        assert_eq!(left, ["new"]);
        assert_eq!(store.dead(10).unwrap().len(), 2);
    }

    #[test]
    fn seen_keeps_results_until_ttl() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(store.seen("s", "1").unwrap(), None);
        store.mark_seen("s", "1", Some("{\"ok\":1}"), 0).unwrap();
        assert_eq!(store.seen("s", "1").unwrap(), Some(Seen { result: Some("{\"ok\":1}".into()) }));
        assert_eq!(store.seen("other", "1").unwrap(), None);
        store.expire(SEEN_TTL_MS + 1).unwrap();
        assert_eq!(store.seen("s", "1").unwrap(), None);
    }

    #[test]
    fn cursor_only_moves_forward() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(store.cursor("p").unwrap(), 0);
        store.set_cursor("p", 5).unwrap();
        store.set_cursor("p", 3).unwrap();
        assert_eq!(store.cursor("p").unwrap(), 5);
    }

    #[test]
    fn survives_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("peer-channel.db");
        {
            let store = Store::open(&path).unwrap();
            put(&store, "p", "1", 0);
            store.set_cursor("q", 7).unwrap();
        }
        let store = Store::open(&path).unwrap();
        assert_eq!(store.pending("p", 0, 10).unwrap().len(), 1);
        assert_eq!(store.cursor("q").unwrap(), 7);
    }
}
