//! The channel's durable state, in its own SQLite file so it never shares a
//! migration with the process database:
//!
//! - `outbox`: events this server still has to get to a peer, in send order
//!   (`seq`) per peer. A row leaves only when the peer accepted it (Deliver)
//!   or acked it (Stream), or when it expires into `dead`.
//! - `seen`: events this server handled, except unqueued read-only RPCs, by
//!   sender and id, with the handler's result, so a repeat is answered again
//!   without running the handler.
//! - `inbox`: per sender, the sending database's epoch and the highest `seq`
//!   handled from it ([`coc_api_core::peer_delivery`] decides with it), so a
//!   repeat is told apart by number and a new stream resumes after it.
//! - `dead`: events given up on, for the admin page and logs.
//! - `data_out` / `data_in`: large data this server shares with a peer, and
//!   data a peer shares with it, with how much of it is here
//!   ([`super::data`] keeps the bytes in files beside the database).
//!
//! The rules (what runs, when an event is given up, how long a record is
//! kept) are `coc_api_core::peer_delivery`, proved with Verus.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;

use coc_api::v1::PeerEvent;
use coc_api_core::peer_delivery::{self, Admit};
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};

#[cfg(test)]
use std::sync::atomic::AtomicU64;

#[cfg(test)]
struct LockTimer<'a> {
    started: Instant,
    max: &'a AtomicU64,
}

#[cfg(test)]
impl Drop for LockTimer<'_> {
    fn drop(&mut self) {
        self.max.fetch_max(self.started.elapsed().as_micros() as u64, Ordering::Relaxed);
    }
}

/// Events not delivered within this long are given up on (Yiheng, 2026-12-22).
pub const EVENT_TTL_MS: i64 = peer_delivery::EVENT_TTL_MS as i64;
/// Seen ids outlive every resend of the same event.
pub const SEEN_TTL_MS: i64 = peer_delivery::SEEN_TTL_MS as i64;
/// Dead events are kept this long for inspection.
pub const DEAD_TTL_MS: i64 = 7 * 24 * 60 * 60 * 1000;
const MAX_COMPACT_LIVE_BYTES: i64 = 8 * 1024 * 1024;
const COMPACT_RESERVE_BYTES: i64 = 16 * 1024 * 1024;
/// Free pages an incremental file hands back per step; the store's lock is
/// released between steps, so a step never holds it for long.
const SHRINK_STEP_PAGES: i64 = 512;
/// An incremental file is shrunk once this much of it is free.
const SHRINK_FREE_BYTES: i64 = 1024 * 1024;

// A new file shrinks in steps (incremental vacuum). An older file keeps
// `auto_vacuum = NONE` until its next full VACUUM, which switches it.
const SCHEMA: &str = r#"
PRAGMA auto_vacuum = INCREMENTAL;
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
CREATE TABLE IF NOT EXISTS inbox (
    sender TEXT PRIMARY KEY,
    epoch TEXT NOT NULL,
    seq INTEGER NOT NULL,
    seen_ms INTEGER NOT NULL
);
DROP TABLE IF EXISTS cursor;
CREATE TABLE IF NOT EXISTS data_out (
    id TEXT PRIMARY KEY,
    peer TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS data_in (
    sender TEXT NOT NULL,
    id TEXT NOT NULL,
    type TEXT NOT NULL,
    meta TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    received INTEGER NOT NULL DEFAULT 0,
    done INTEGER NOT NULL DEFAULT 0,
    handled INTEGER NOT NULL DEFAULT 0,
    created_ms INTEGER NOT NULL,
    PRIMARY KEY (sender, id)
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

const EXPIRY_INDEXES: &str = r#"
CREATE INDEX IF NOT EXISTS seen_seen_ms ON seen(seen_ms);
CREATE INDEX IF NOT EXISTS inbox_seen_ms ON inbox(seen_ms);
CREATE INDEX IF NOT EXISTS data_in_created_ms ON data_in(created_ms);
CREATE INDEX IF NOT EXISTS data_out_created_ms ON data_out(created_ms);
CREATE INDEX IF NOT EXISTS dead_dead_ms ON dead(dead_ms);
CREATE INDEX IF NOT EXISTS outbox_created_ms ON outbox(created_ms);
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

pub struct Store {
    conn: Mutex<Connection>,
    epoch: String,
    path: Option<PathBuf>,
    stopping: Arc<AtomicBool>,
    indexed: AtomicBool,
    #[cfg(test)]
    max_maintenance_lock_us: AtomicU64,
    #[cfg(test)]
    after_maintenance_batch: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// Full VACUUMs that switched an old file to incremental vacuum.
    #[cfg(test)]
    switches: AtomicU64,
    #[cfg(test)]
    switch_lock_us: AtomicU64,
    /// Shrink steps taken, the most pages one freed, and the longest lock one held.
    #[cfg(test)]
    shrink_steps: AtomicU64,
    #[cfg(test)]
    max_step_pages: AtomicU64,
    #[cfg(test)]
    step_lock_us: AtomicU64,
    /// Runs once between two shrink steps, with the lock released.
    #[cfg(test)]
    between_shrink_steps: Mutex<Option<Box<dyn FnOnce() + Send>>>,
}

/// Milliseconds for the proved rules, which count from 0.
fn ms(value: i64) -> u64 {
    value.max(0) as u64
}

fn err(e: rusqlite::Error) -> String {
    e.to_string()
}

/// Runs `work` on `conn`; with `relaxed`, its commits skip the sync to disk
/// (`synchronous = NORMAL` in WAL mode: a crash of this process loses none, a
/// power cut may undo the last ones). Only for commits that drop records past
/// their time, which a later pass drops again: never for an accepted event,
/// an acknowledgement or a give-up. A sync can take seconds on a busy Windows
/// disk, and the store's lock is held meanwhile.
fn with_sync<T>(
    conn: &mut Connection,
    relaxed: bool,
    work: impl FnOnce(&mut Connection) -> Result<T, String>,
) -> Result<T, String> {
    if !relaxed {
        return work(conn);
    }
    let level: i64 = conn.query_row("PRAGMA synchronous", [], |row| row.get(0)).map_err(err)?;
    conn.execute_batch("PRAGMA synchronous = NORMAL").map_err(err)?;
    let done = work(conn);
    let restored = conn.execute_batch(&format!("PRAGMA synchronous = {level}")).map_err(err);
    let done = done?;
    restored?;
    Ok(done)
}

impl Store {
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let conn = Connection::open(path).map_err(err)?;
        conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(err)?;
        let mut store = Self::ready(conn)?;
        store.path = Some(path.to_owned());
        Ok(store)
    }

    pub fn open_in_memory() -> Result<Self, String> {
        Self::ready(Connection::open_in_memory().map_err(err)?)
    }

    fn ready(conn: Connection) -> Result<Self, String> {
        conn.execute_batch(SCHEMA).map_err(err)?;
        // New on every open, so a database restored from a copy (whose
        // numbers may repeat ones a peer already counted) never has an
        // event skipped: the peer's count for an older epoch doesn't apply.
        let epoch = uuid::Uuid::new_v4().simple().to_string();
        Ok(Self {
            conn: Mutex::new(conn),
            epoch,
            path: None,
            stopping: Arc::new(AtomicBool::new(false)),
            indexed: AtomicBool::new(false),
            #[cfg(test)]
            max_maintenance_lock_us: AtomicU64::new(0),
            #[cfg(test)]
            after_maintenance_batch: Mutex::new(None),
            #[cfg(test)]
            switches: AtomicU64::new(0),
            #[cfg(test)]
            switch_lock_us: AtomicU64::new(0),
            #[cfg(test)]
            shrink_steps: AtomicU64::new(0),
            #[cfg(test)]
            max_step_pages: AtomicU64::new(0),
            #[cfg(test)]
            step_lock_us: AtomicU64::new(0),
            #[cfg(test)]
            between_shrink_steps: Mutex::new(None),
        })
    }

    pub(super) fn request_stop(&self) {
        self.stopping.store(true, Ordering::Relaxed);
    }

    pub(super) fn is_stopping(&self) -> bool {
        self.stopping.load(Ordering::Relaxed)
    }

    /// Run on the maintenance worker, never in the constructor. An old file
    /// can require reading GB to find timestamps after the stored answers.
    pub fn prepare_maintenance(&self) -> Result<bool, String> {
        if self.is_stopping() {
            return Ok(false);
        }
        if self.indexed.load(Ordering::Relaxed) {
            return Ok(true);
        }
        let mut conn = self.conn.lock();
        #[cfg(test)]
        let _timer = LockTimer { started: Instant::now(), max: &self.max_maintenance_lock_us };
        if self.is_stopping() {
            return Ok(false);
        }
        let stopping = self.stopping.clone();
        conn.progress_handler(1_000, Some(move || stopping.load(Ordering::Relaxed)))
            .map_err(|e| format!("failed to install index progress handler: {e}"))?;
        let result = conn.execute_batch(EXPIRY_INDEXES);
        conn.progress_handler(0, None::<fn() -> bool>).map_err(|e| {
            format!("failed to remove index progress handler: {e}; index build result: {result:?}")
        })?;
        match result {
            Ok(()) => {
                self.indexed.store(true, Ordering::Relaxed);
                Ok(!self.is_stopping())
            }
            Err(rusqlite::Error::SqliteFailure(error, _))
                if self.is_stopping()
                    && error.code == rusqlite::ErrorCode::OperationInterrupted =>
            {
                Ok(false)
            }
            Err(error) => Err(err(error)),
        }
    }

    /// This open database's id, sent with every queued event.
    pub fn epoch(&self) -> &str {
        &self.epoch
    }

    /// Close the database file now (Windows can't delete an open file).
    /// Later calls fail: the store is left with an empty in-memory database.
    pub fn close(&self) {
        self.request_stop();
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
            // A repeat of an id still queued is the same event.
            "INSERT INTO outbox (peer, id, type, payload, created_at, created_ms, coalesce_key) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT(id) DO NOTHING",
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

    /// Move events not delivered within `EVENT_TTL_MS` to `dead`, and drop
    /// old records of handled events and dead events. Returns the events
    /// given up on. Only time gives an event up, never a count of tries.
    pub fn expire(&self, now_ms: i64) -> Result<Vec<DeadEvent>, String> {
        let mut dead = Vec::new();
        if !self.prepare_maintenance()? {
            return Ok(dead);
        }
        while !self.is_stopping() {
            let (given_up, changed) = self.expire_batch(now_ms)?;
            dead.extend(given_up);
            if changed == 0 {
                return Ok(dead);
            }
            #[cfg(test)]
            if let Some(after_batch) = self.after_maintenance_batch.lock().take() {
                after_batch();
            }
            // Release the connection between bounded transactions, including
            // while draining a database with several GB of legacy answers.
            std::thread::yield_now();
        }
        Ok(dead)
    }

    fn expire_batch(&self, now_ms: i64) -> Result<(Vec<DeadEvent>, usize), String> {
        let mut conn = self.conn.lock();
        #[cfg(test)]
        let _timer = LockTimer { started: Instant::now(), max: &self.max_maintenance_lock_us };
        let gives_up = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM outbox WHERE created_ms <= ?1 AND ?2 >= ?3)",
                params![now_ms.saturating_sub(EVENT_TTL_MS), now_ms, EVENT_TTL_MS],
                |row| row.get::<_, bool>(0),
            )
            .map_err(err)?;
        with_sync(&mut conn, !gives_up, |conn| Self::expire_in(conn, now_ms))
    }

    fn expire_in(conn: &mut Connection, now_ms: i64) -> Result<(Vec<DeadEvent>, usize), String> {
        let tx = conn.transaction().map_err(err)?;
        let mut given_up = Vec::new();
        {
            let mut stmt = tx
                .prepare(
                    "SELECT seq, peer, id, type, payload, created_at, attempts, last_error, created_ms FROM outbox WHERE created_ms <= ?1 AND ?2 >= ?3 ORDER BY created_ms LIMIT 1",
                )
                .map_err(err)?;
            let rows = stmt
                .query_map(
                    params![now_ms.saturating_sub(EVENT_TTL_MS), now_ms, EVENT_TTL_MS],
                    |row| {
                        let attempts: i64 = row.get(6)?;
                        let last_error: Option<String> = row.get(7)?;
                        let created_ms: i64 = row.get(8)?;
                        let reason = format!("not delivered within 24 h ({attempts} attempts)");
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
                            created_ms,
                        ))
                    },
                )
                .map_err(err)?;
            for row in rows {
                let (seq, peer, id, event_type, payload, created_at, reason, created_ms) =
                    row.map_err(err)?;
                if peer_delivery::give_up(ms(created_ms), ms(now_ms)) {
                    given_up.push((seq, peer, id, event_type, payload, created_at, reason));
                }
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
        // The same cut as `peer_delivery::keep_seen`, done in SQL.
        let mut changed = given_up.len();
        changed += tx.execute(
            "DELETE FROM seen WHERE rowid IN (SELECT rowid FROM seen WHERE seen_ms < ?1 ORDER BY seen_ms LIMIT 1)",
            params![now_ms.saturating_sub(SEEN_TTL_MS)],
        )
            .map_err(err)?;
        changed += tx.execute(
            "DELETE FROM inbox WHERE rowid IN (SELECT rowid FROM inbox WHERE seen_ms < ?1 ORDER BY seen_ms LIMIT 1)",
            params![now_ms.saturating_sub(SEEN_TTL_MS)],
        )
            .map_err(err)?;
        changed += tx.execute(
            "DELETE FROM dead WHERE rowid IN (SELECT rowid FROM dead WHERE dead_ms < ?1 ORDER BY dead_ms LIMIT 1)",
            params![now_ms.saturating_sub(DEAD_TTL_MS)],
        )
            .map_err(err)?;
        tx.commit().map_err(err)?;
        let dead = given_up
            .into_iter()
            .map(|(_, peer, id, event_type, _, created_at, reason)| DeadEvent {
                peer,
                id,
                event_type,
                created_at,
                reason,
            })
            .collect();
        Ok((dead, changed))
    }

    /// Hand free pages back to the disk. A file in incremental vacuum mode
    /// shrinks in steps of [`SHRINK_STEP_PAGES`], the store's lock released
    /// between them. An older file (`auto_vacuum = NONE`) gets one full
    /// VACUUM, which also switches it to incremental: only when it is mostly
    /// free and its live data is small, so a large live database is never
    /// rewritten and the disk space it needs stays proportional to the live data.
    pub fn compact(&self) -> Result<bool, String> {
        self.compact_with_space(|parent| {
            crate::sandbox_manager::free_space(parent).map_err(|e| e.to_string())
        })
    }

    fn compact_with_space(
        &self,
        space: impl FnOnce(&Path) -> Result<f64, String>,
    ) -> Result<bool, String> {
        if self.is_stopping() {
            return Ok(false);
        }
        let Some(path) = &self.path else { return Ok(false) };
        let mode: i64 =
            self.conn.lock().query_row("PRAGMA auto_vacuum", [], |r| r.get(0)).map_err(err)?;
        if mode == 2 {
            return self.shrink_in_steps();
        }
        let conn = self.conn.lock();
        if self.is_stopping() {
            return Ok(false);
        }
        let page_size: i64 = conn.query_row("PRAGMA page_size", [], |r| r.get(0)).map_err(err)?;
        let pages: i64 = conn.query_row("PRAGMA page_count", [], |r| r.get(0)).map_err(err)?;
        let free: i64 = conn.query_row("PRAGMA freelist_count", [], |r| r.get(0)).map_err(err)?;
        let live_bytes = (pages - free) * page_size;
        if pages * page_size <= MAX_COMPACT_LIVE_BYTES {
            // Finish a small VACUUM whose checkpoint was deferred by a reader.
            conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE)").map_err(err)?;
            return Ok(false);
        }
        if pages * page_size < COMPACT_RESERVE_BYTES
            || free < pages - pages / 4
            || live_bytes > MAX_COMPACT_LIVE_BYTES
        {
            return Ok(false);
        }
        let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or(Path::new("."));
        let available = space(parent)?;
        if available < (live_bytes * 2 + COMPACT_RESERVE_BYTES) as f64 {
            eprintln!("[peer-channel] skipping VACUUM: not enough free disk space; will retry after cleanup or restart");
            return Ok(false);
        }
        let started = Instant::now();
        if self.is_stopping() {
            return Ok(false);
        }
        // Once per file: `auto_vacuum = INCREMENTAL` (set at open) takes
        // effect with this VACUUM, so later shrinks go in steps.
        #[cfg(test)]
        let _timer = LockTimer { started, max: &self.switch_lock_us };
        conn.execute_batch("VACUUM").map_err(err)?;
        #[cfg(test)]
        self.switches.fetch_add(1, Ordering::Relaxed);
        // A busy reader can defer truncation; later cleanup passes retry it.
        conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE)").map_err(err)?;
        eprintln!(
            "[peer-channel] compacted {} bytes ({} live bytes) in {:?}; it shrinks in steps from now on",
            pages * page_size,
            live_bytes,
            started.elapsed()
        );
        Ok(true)
    }

    /// One step at a time, each a commit that hands back at most
    /// [`SHRINK_STEP_PAGES`] free pages and a checkpoint that cuts them off
    /// the file. A reader holding an old snapshot defers the cut; a later
    /// pass finishes it.
    fn shrink_in_steps(&self) -> Result<bool, String> {
        let mut shrank = false;
        loop {
            if shrank {
                #[cfg(test)]
                if let Some(between) = self.between_shrink_steps.lock().take() {
                    between();
                }
            }
            let mut conn = self.conn.lock();
            #[cfg(test)]
            let _timer = LockTimer { started: Instant::now(), max: &self.step_lock_us };
            if self.is_stopping() {
                return Ok(shrank);
            }
            let page_size: i64 =
                conn.query_row("PRAGMA page_size", [], |r| r.get(0)).map_err(err)?;
            let free: i64 =
                conn.query_row("PRAGMA freelist_count", [], |r| r.get(0)).map_err(err)?;
            if free == 0 || (!shrank && free * page_size < SHRINK_FREE_BYTES) {
                conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE)").map_err(err)?;
                return Ok(shrank);
            }
            // Free pages only: losing this commit to a power cut loses nothing.
            with_sync(&mut conn, true, |conn| {
                // The pragma frees one page per row it steps over: read them all.
                let mut step = conn
                    .prepare(&format!("PRAGMA incremental_vacuum({SHRINK_STEP_PAGES})"))
                    .map_err(err)?;
                let mut rows = step.query([]).map_err(err)?;
                while rows.next().map_err(err)?.is_some() {}
                Ok(())
            })?;
            #[cfg(test)]
            {
                let left: i64 =
                    conn.query_row("PRAGMA freelist_count", [], |r| r.get(0)).map_err(err)?;
                self.shrink_steps.fetch_add(1, Ordering::Relaxed);
                self.max_step_pages.fetch_max((free - left) as u64, Ordering::Relaxed);
            }
            conn.execute_batch("PRAGMA wal_checkpoint(PASSIVE)").map_err(err)?;
            shrank = true;
        }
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

    /// Where `sender`'s queued events stand here: the epoch and the last
    /// `seq` handled from it (`("", 0)` when none). A stream from `sender`
    /// resumes after it.
    pub fn inbox(&self, sender: &str) -> Result<(String, i64), String> {
        self.conn
            .lock()
            .query_row("SELECT epoch, seq FROM inbox WHERE sender = ?1", params![sender], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()
            .map_err(err)
            .map(|r| r.unwrap_or_default())
    }

    /// Whether to run `sender`'s event, by [`peer_delivery::admit`]: a
    /// repeat is answered with the first run's result instead.
    pub fn admit_event(&self, sender: &str, event: &PeerEvent) -> Result<Received, String> {
        if super::rpc::unrecorded_read(event) {
            return Ok(Received::Run);
        }
        self.admit(sender, &event.epoch, event.seq, &event.id)
    }

    pub fn commit_event(
        &self,
        sender: &str,
        event: &PeerEvent,
        result: Option<&str>,
        now_ms: i64,
    ) -> Result<(), String> {
        if super::rpc::unrecorded_read(event) {
            return Ok(());
        }
        self.commit(sender, &event.epoch, event.seq, &event.id, result, now_ms)
    }

    pub fn admit(&self, sender: &str, epoch: &str, seq: i64, id: &str) -> Result<Received, String> {
        let conn = self.conn.lock();
        let seen: Option<Option<String>> = conn
            .query_row(
                "SELECT result FROM seen WHERE sender = ?1 AND id = ?2",
                params![sender, id],
                |row| row.get(0),
            )
            .optional()
            .map_err(err)?;
        let inbox: Option<(String, i64)> = conn
            .query_row("SELECT epoch, seq FROM inbox WHERE sender = ?1", params![sender], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()
            .map_err(err)?;
        let (same_epoch, cursor) = match &inbox {
            Some((e, c)) => (e == epoch && !epoch.is_empty(), ms(*c)),
            None => (false, 0),
        };
        Ok(match peer_delivery::admit(same_epoch, cursor, ms(seq), seen.is_some()) {
            Admit::Run => Received::Run,
            Admit::Duplicate => Received::Duplicate(seen.flatten()),
        })
    }

    /// Record that `sender`'s event ran, with its result, and move the
    /// sender's count on by [`peer_delivery::advance`], in one transaction.
    pub fn commit(
        &self,
        sender: &str,
        epoch: &str,
        seq: i64,
        id: &str,
        result: Option<&str>,
        now_ms: i64,
    ) -> Result<(), String> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(err)?;
        tx.execute(
            "INSERT OR REPLACE INTO seen (sender, id, result, seen_ms) VALUES (?1, ?2, ?3, ?4)",
            params![sender, id, result, now_ms],
        )
        .map_err(err)?;
        if seq > 0 && !epoch.is_empty() {
            let inbox: Option<(String, i64)> = tx
                .query_row(
                    "SELECT epoch, seq FROM inbox WHERE sender = ?1",
                    params![sender],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(err)?;
            let (same_epoch, cursor) = match &inbox {
                Some((e, c)) => (e == epoch, ms(*c)),
                None => (false, 0),
            };
            let next = peer_delivery::advance(same_epoch, cursor, ms(seq));
            tx.execute(
                "INSERT INTO inbox (sender, epoch, seq, seen_ms) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(sender) DO UPDATE SET epoch = excluded.epoch, seq = excluded.seq, seen_ms = excluded.seen_ms",
                params![sender, epoch, next as i64, now_ms],
            )
            .map_err(err)?;
        }
        tx.commit().map_err(err)
    }

    pub fn add_data_out(&self, row: &DataOut, now_ms: i64) -> Result<(), String> {
        self.conn
            .lock()
            .execute(
                "INSERT INTO data_out (id, peer, size, sha256, created_ms) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![row.id, row.peer, row.size, row.sha256, now_ms],
            )
            .map_err(err)?;
        Ok(())
    }

    /// Data shared with `peer` (all peers when `None`) that it doesn't have yet.
    pub fn data_out(&self, peer: Option<&str>) -> Result<Vec<DataOut>, String> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare_cached(
                "SELECT id, peer, size, sha256 FROM data_out WHERE ?1 IS NULL OR peer = ?1 ORDER BY created_ms",
            )
            .map_err(err)?;
        let rows = stmt
            .query_map(params![peer], |row| {
                Ok(DataOut {
                    id: row.get(0)?,
                    peer: row.get(1)?,
                    size: row.get(2)?,
                    sha256: row.get(3)?,
                })
            })
            .map_err(err)?;
        rows.collect::<Result<_, _>>().map_err(err)
    }

    pub fn remove_data_out(&self, id: &str) -> Result<(), String> {
        self.conn.lock().execute("DELETE FROM data_out WHERE id = ?1", params![id]).map_err(err)?;
        Ok(())
    }

    /// Note data `sender` announced; a repeat changes nothing.
    pub fn add_data_in(&self, sender: &str, row: &DataIn, now_ms: i64) -> Result<(), String> {
        self.conn
            .lock()
            .execute(
                "INSERT INTO data_in (sender, id, type, meta, size, sha256, created_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT(sender, id) DO NOTHING",
                params![sender, row.id, row.data_type, row.meta, row.size, row.sha256, now_ms],
            )
            .map_err(err)?;
        Ok(())
    }

    pub fn data_in(&self, sender: &str, id: &str) -> Result<Option<DataIn>, String> {
        self.conn
            .lock()
            .query_row(
                "SELECT id, type, meta, size, sha256, received, done, handled FROM data_in WHERE sender = ?1 AND id = ?2",
                params![sender, id],
                data_in_row,
            )
            .optional()
            .map_err(err)
    }

    /// Data from `sender` (all senders when `None`) still coming or not yet handled.
    pub fn data_in_open(&self, sender: Option<&str>) -> Result<Vec<(String, DataIn)>, String> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare_cached(
                "SELECT id, type, meta, size, sha256, received, done, handled, sender FROM data_in WHERE handled = 0 AND (?1 IS NULL OR sender = ?1) ORDER BY created_ms",
            )
            .map_err(err)?;
        let rows = stmt
            .query_map(params![sender], |row| Ok((row.get(8)?, data_in_row(row)?)))
            .map_err(err)?;
        rows.collect::<Result<_, _>>().map_err(err)
    }

    pub fn set_data_in(
        &self,
        sender: &str,
        id: &str,
        received: i64,
        done: bool,
    ) -> Result<(), String> {
        self.conn
            .lock()
            .execute(
                "UPDATE data_in SET received = ?3, done = ?4 WHERE sender = ?1 AND id = ?2",
                params![sender, id, received, done],
            )
            .map_err(err)?;
        Ok(())
    }

    pub fn data_in_handled(&self, sender: &str, id: &str) -> Result<(), String> {
        self.conn
            .lock()
            .execute(
                "UPDATE data_in SET handled = 1 WHERE sender = ?1 AND id = ?2",
                params![sender, id],
            )
            .map_err(err)?;
        Ok(())
    }

    /// Shared data past its time: outgoing after `EVENT_TTL_MS` (given up),
    /// incoming after `SEEN_TTL_MS`. Their rows are removed; the caller
    /// removes their files.
    pub fn expire_data(&self, now_ms: i64) -> Result<ExpiredData, String> {
        let (mut out, mut gone) = (Vec::new(), Vec::new());
        if !self.prepare_maintenance()? {
            return Ok((out, gone));
        }
        while !self.is_stopping() {
            let (batch_out, batch_gone) = self.expire_data_batch(now_ms)?;
            if batch_out.is_empty() && batch_gone.is_empty() {
                return Ok((out, gone));
            }
            out.extend(batch_out);
            gone.extend(batch_gone);
            #[cfg(test)]
            if let Some(after_batch) = self.after_maintenance_batch.lock().take() {
                after_batch();
            }
            std::thread::yield_now();
        }
        Ok((out, gone))
    }

    pub(super) fn expire_data_batch(&self, now_ms: i64) -> Result<ExpiredData, String> {
        if !self.prepare_maintenance()? {
            return Ok((Vec::new(), Vec::new()));
        }
        let mut conn = self.conn.lock();
        #[cfg(test)]
        let _timer = LockTimer { started: Instant::now(), max: &self.max_maintenance_lock_us };
        let gives_up = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM data_out WHERE created_ms <= ?1 AND ?2 >= ?3)",
                params![now_ms.saturating_sub(EVENT_TTL_MS), now_ms, EVENT_TTL_MS],
                |row| row.get::<_, bool>(0),
            )
            .map_err(err)?;
        with_sync(&mut conn, !gives_up, |conn| Self::expire_data_in(conn, now_ms))
    }

    fn expire_data_in(conn: &mut Connection, now_ms: i64) -> Result<ExpiredData, String> {
        let tx = conn.transaction().map_err(err)?;
        let out: Vec<DataOut> = {
            let mut stmt = tx
                .prepare("SELECT id, peer, size, sha256, created_ms FROM data_out WHERE created_ms <= ?1 AND ?2 >= ?3 ORDER BY created_ms LIMIT 1")
                .map_err(err)?;
            let rows = stmt
                .query_map(
                    params![now_ms.saturating_sub(EVENT_TTL_MS), now_ms, EVENT_TTL_MS],
                    |row| {
                        Ok((
                            DataOut {
                                id: row.get(0)?,
                                peer: row.get(1)?,
                                size: row.get(2)?,
                                sha256: row.get(3)?,
                            },
                            row.get::<_, i64>(4)?,
                        ))
                    },
                )
                .map_err(err)?;
            let mut out = Vec::new();
            for row in rows {
                let (data, created_ms) = row.map_err(err)?;
                if peer_delivery::give_up(ms(created_ms), ms(now_ms)) {
                    out.push(data);
                }
            }
            out
        };
        for data in &out {
            tx.execute("DELETE FROM data_out WHERE id = ?1", params![data.id]).map_err(err)?;
        }
        let gone: Vec<(String, String)> = {
            let mut stmt =
                tx.prepare("SELECT sender, id FROM data_in WHERE created_ms < ?1 ORDER BY created_ms LIMIT 1").map_err(err)?;
            let rows = stmt
                .query_map(params![now_ms.saturating_sub(SEEN_TTL_MS)], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .map_err(err)?;
            rows.collect::<Result<_, _>>().map_err(err)?
        };
        for (sender, id) in &gone {
            tx.execute("DELETE FROM data_in WHERE sender = ?1 AND id = ?2", params![sender, id])
                .map_err(err)?;
        }
        tx.commit().map_err(err)?;
        Ok((out, gone))
    }
}

/// Data this server shares with `peer`.
/// Data given up on the sending side, and `(sender, id)` of data let go here.
pub type ExpiredData = (Vec<DataOut>, Vec<(String, String)>);

#[derive(Clone, Debug, PartialEq, Eq)]

pub struct DataOut {
    pub id: String,
    pub peer: String,
    pub size: i64,
    pub sha256: String,
}

/// Data a peer shares with this server, and how much of it is here.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DataIn {
    pub id: String,
    pub data_type: String,
    pub meta: String,
    pub size: i64,
    pub sha256: String,
    pub received: i64,
    pub done: bool,
    pub handled: bool,
}

fn data_in_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<DataIn> {
    Ok(DataIn {
        id: row.get(0)?,
        data_type: row.get(1)?,
        meta: row.get(2)?,
        size: row.get(3)?,
        sha256: row.get(4)?,
        received: row.get(5)?,
        done: row.get(6)?,
        handled: row.get(7)?,
    })
}

/// What to do with a received event.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Received {
    /// Run its handler, then [`Store::commit`].
    Run,
    /// It ran before: answer with this result, if the record still has it.
    Duplicate(Option<String>),
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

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
    fn expire_gives_up_by_time_only() {
        let store = Store::open_in_memory().unwrap();
        put(&store, "p", "old", 0);
        put(&store, "p", "new", EVENT_TTL_MS);
        put(&store, "p", "failing", EVENT_TTL_MS);
        // However often a peer refuses an event, it is kept for the full 24 h.
        for _ in 0..1000 {
            store.record_failure("failing", "boom").unwrap();
        }
        let dead = store.expire(EVENT_TTL_MS + 1).unwrap();
        let ids: Vec<_> = dead.iter().map(|d| d.id.as_str()).collect();
        assert_eq!(ids, ["old"]);
        let left: Vec<_> = store.pending("p", 0, 10).unwrap().into_iter().map(|e| e.id).collect();
        assert_eq!(left, ["new", "failing"]);
        let dead = store.expire(2 * EVENT_TTL_MS + 1).unwrap();
        assert!(dead.iter().any(|d| d.id == "failing" && d.reason.contains("last error: boom")));
        assert_eq!(store.dead(10).unwrap().len(), 3);
    }

    #[test]
    fn cleanup_alone_skips_the_sync_and_everything_else_keeps_it() {
        let dir = std::env::temp_dir().join(format!("peer-store-sync-{}", std::process::id()));
        let store = Store::open(&dir.join("peer-channel.db")).unwrap();
        let level = |store: &Store| -> i64 {
            store.conn.lock().query_row("PRAGMA synchronous", [], |row| row.get(0)).unwrap()
        };
        let full = level(&store);
        assert_eq!(full, 2, "accepted events are synced to disk");
        // Old records only: dropped without a sync, then back to a full one.
        assert_eq!(store.admit("s", "e1", 1, "a").unwrap(), Received::Run);
        store.commit("s", "e1", 1, "a", None, 0).unwrap();
        store.expire(SEEN_TTL_MS + 1).unwrap();
        assert_eq!(level(&store), full);
        // A give-up is synced like any accepted change.
        put(&store, "p", "old", 0);
        let dead = store.expire(2 * EVENT_TTL_MS + SEEN_TTL_MS).unwrap();
        assert_eq!(dead.len(), 1);
        assert_eq!(level(&store), full);
        store.close();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_handled_event_is_answered_from_its_record() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(store.admit("s", "e1", 1, "a").unwrap(), Received::Run);
        store.commit("s", "e1", 1, "a", Some("{\"ok\":1}"), 0).unwrap();
        assert_eq!(
            store.admit("s", "e1", 1, "a").unwrap(),
            Received::Duplicate(Some("{\"ok\":1}".into()))
        );
        // Another sender's event with the same id is its own.
        assert_eq!(store.admit("other", "e1", 1, "a").unwrap(), Received::Run);
        // A request (seq 0) is told apart by its record alone.
        assert_eq!(store.admit("s", "", 0, "r").unwrap(), Received::Run);
        store.commit("s", "", 0, "r", None, 0).unwrap();
        assert_eq!(store.admit("s", "", 0, "r").unwrap(), Received::Duplicate(None));
        assert_eq!(store.inbox("s").unwrap(), ("e1".into(), 1));
    }

    #[test]
    fn the_count_skips_numbers_already_handled_and_restarts_with_a_new_epoch() {
        let store = Store::open_in_memory().unwrap();
        store.commit("s", "e1", 5, "a", None, 0).unwrap();
        // The count never moves back.
        store.commit("s", "e1", 3, "b", None, 0).unwrap();
        assert_eq!(store.inbox("s").unwrap(), ("e1".into(), 5));
        // A lower number from the same database ran already, record or not.
        assert_eq!(store.admit("s", "e1", 4, "c").unwrap(), Received::Duplicate(None));
        assert_eq!(store.admit("s", "e1", 6, "d").unwrap(), Received::Run);
        // The sender reopened its database: its numbers count from scratch.
        assert_eq!(store.admit("s", "e2", 1, "e").unwrap(), Received::Run);
        store.commit("s", "e2", 1, "e", None, 0).unwrap();
        assert_eq!(store.inbox("s").unwrap(), ("e2".into(), 1));
    }

    #[test]
    fn records_last_twice_as_long_as_an_event_is_resent() {
        let store = Store::open_in_memory().unwrap();
        store.commit("s", "e1", 1, "a", Some("1"), 0).unwrap();
        store.expire(EVENT_TTL_MS + 1).unwrap();
        assert_eq!(store.admit("s", "e2", 0, "a").unwrap(), Received::Duplicate(Some("1".into())));
        store.expire(SEEN_TTL_MS + 1).unwrap();
        assert_eq!(store.admit("s", "e2", 0, "a").unwrap(), Received::Run);
        assert_eq!(store.inbox("s").unwrap(), (String::new(), 0));
    }

    #[test]
    fn expiry_finds_old_rows_through_covering_timestamp_indexes() {
        let store = Store::open_in_memory().unwrap();
        assert!(store.prepare_maintenance().unwrap());
        let conn = store.conn.lock();
        for (table, column, index) in [
            ("seen", "seen_ms", "seen_seen_ms"),
            ("inbox", "seen_ms", "inbox_seen_ms"),
            ("dead", "dead_ms", "dead_dead_ms"),
            ("data_in", "created_ms", "data_in_created_ms"),
            ("data_out", "created_ms", "data_out_created_ms"),
            ("outbox", "created_ms", "outbox_created_ms"),
        ] {
            let plan: String = conn
                .query_row(
                    &format!("EXPLAIN QUERY PLAN SELECT rowid FROM {table} WHERE {column} < ?1"),
                    [1],
                    |row| row.get(3),
                )
                .unwrap();
            assert!(plan.contains("COVERING INDEX") && plan.contains(index), "{plan}");
            let plan: String = conn
                .query_row(
                    &format!("EXPLAIN QUERY PLAN DELETE FROM {table} WHERE {column} < ?1"),
                    [1],
                    |row| row.get(3),
                )
                .unwrap();
            assert!(plan.contains(index) && !plan.contains("SCAN"), "{plan}");
        }
        let plan: Vec<String> = conn.prepare(
            "EXPLAIN QUERY PLAN DELETE FROM seen WHERE rowid IN (SELECT rowid FROM seen WHERE seen_ms < ?1 ORDER BY seen_ms LIMIT 1)"
        ).unwrap().query_map([1], |row| row.get(3)).unwrap()
            .collect::<Result<_, _>>().unwrap();
        assert!(plan.iter().any(|line| line.contains("COVERING INDEX seen_seen_ms")), "{plan:?}");
        assert!(plan.iter().all(|line| !line.contains("SCAN seen")), "{plan:?}");
    }

    fn legacy_cleanup_and_compaction(rows: usize) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("peer-channel.db");
        let now = SEEN_TTL_MS + 1;
        {
            let mut conn = Connection::open(&path).unwrap();
            let old_schema = SCHEMA
                .lines()
                .filter(|line| {
                    !line.starts_with("CREATE INDEX") && !line.starts_with("PRAGMA auto_vacuum")
                })
                .collect::<Vec<_>>()
                .join("\n");
            conn.execute_batch(&old_schema).unwrap();
            // Fixture construction only; production durability is unchanged.
            conn.execute_batch("PRAGMA journal_mode = DELETE; PRAGMA synchronous = OFF;").unwrap();
            let tx = conn.transaction().unwrap();
            let answer = "x".repeat(512 * 1024);
            {
                let mut insert = tx.prepare(
                    "INSERT INTO seen (sender, id, result, seen_ms) VALUES ('remote', ?1, ?2, 0)"
                ).unwrap();
                for id in 0..rows {
                    insert.execute(params![id.to_string(), answer]).unwrap();
                }
            }
            tx.execute(
                "INSERT INTO seen (sender, id, result, seen_ms) VALUES ('remote', 'changing', 'first answer', ?1), ('remote', 'unclassified', 'keep me', ?1)",
                [now],
            ).unwrap();
            tx.execute(
                "INSERT INTO outbox (peer, id, type, payload, created_at, created_ms) VALUES ('remote', 'waiting', 'thread.start', '{}', 'x', ?1)",
                [now],
            ).unwrap();
            tx.execute(
                "INSERT INTO inbox (sender, epoch, seq, seen_ms) VALUES ('remote', 'before', 9, ?1)",
                [now],
            ).unwrap();
            tx.commit().unwrap();
        }
        let before = std::fs::metadata(&path).unwrap().len();
        let opened = Instant::now();
        let store = Store::open(&path).unwrap();
        let open_time = opened.elapsed();
        let indexes: i64 = store
            .conn
            .lock()
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = 'seen_seen_ms'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(indexes, 0, "opening must not build the legacy timestamp index");
        let indexing = Instant::now();
        assert!(store.prepare_maintenance().unwrap());
        let index_time = indexing.elapsed();
        let index_lock =
            Duration::from_micros(store.max_maintenance_lock_us.swap(0, Ordering::Relaxed));
        assert!(!store.compact().unwrap(), "must not copy the large live database");
        // A non-expired legacy answer must remain, whatever its shape.
        assert_eq!(
            store.admit("remote", "", 0, "0").unwrap(),
            Received::Duplicate(Some("x".repeat(512 * 1024)))
        );
        assert!(store.expire(SEEN_TTL_MS).unwrap().is_empty());
        assert_eq!(
            store.admit("remote", "", 0, "0").unwrap(),
            Received::Duplicate(Some("x".repeat(512 * 1024)))
        );
        let cleanup = Instant::now();
        assert!(store.expire(now).unwrap().is_empty());
        let cleanup_time = cleanup.elapsed();
        let before_skip = std::fs::metadata(&path).unwrap().len();
        assert!(!store.compact_with_space(|_| Ok(0.0)).unwrap());
        assert_eq!(std::fs::metadata(&path).unwrap().len(), before_skip);
        let vacuum = Instant::now();
        assert!(store.compact().unwrap());
        let vacuum_time = vacuum.elapsed();
        let after = std::fs::metadata(&path).unwrap().len();
        assert!(after < before / 4, "{before} -> {after}");
        // The one full VACUUM switched the file; its time is the disk's, so
        // it is checked by count, not by the clock.
        assert_eq!(store.switches.load(Ordering::Relaxed), 1);
        let mode: i64 =
            store.conn.lock().query_row("PRAGMA auto_vacuum", [], |row| row.get(0)).unwrap();
        assert_eq!(mode, 2, "the VACUUM must switch the file to incremental vacuum");
        let switch_lock = Duration::from_micros(store.switch_lock_us.load(Ordering::Relaxed));
        assert_eq!(store.pending("remote", 0, 10).unwrap()[0].id, "waiting");
        assert_eq!(store.inbox("remote").unwrap(), ("before".into(), 9));
        for (id, answer) in [("changing", "first answer"), ("unclassified", "keep me")] {
            assert_eq!(
                store.admit("remote", "", 0, id).unwrap(),
                Received::Duplicate(Some(answer.into()))
            );
        }
        // From now on the file shrinks in steps, never by another full VACUUM.
        let answer = "y".repeat(512 * 1024);
        for id in 0..rows {
            store.commit("remote", "", 0, &format!("later-{id}"), Some(&answer), now).unwrap();
        }
        store.conn.lock().execute_batch("PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
        let grown = std::fs::metadata(&path).unwrap().len();
        store
            .conn
            .lock()
            .execute("UPDATE seen SET seen_ms = 0 WHERE id LIKE 'later-%'", [])
            .unwrap();
        assert!(store.expire(now).unwrap().is_empty());
        let steps = Instant::now();
        assert!(store.compact().unwrap());
        let steps_time = steps.elapsed();
        let shrunk = std::fs::metadata(&path).unwrap().len();
        assert!(shrunk < grown / 4, "{grown} -> {shrunk}");
        assert_eq!(
            store.switches.load(Ordering::Relaxed),
            1,
            "a switched file must not be vacuumed again"
        );
        assert!(!store.compact().unwrap(), "nothing is left to hand back");
        assert_eq!(store.pending("remote", 0, 10).unwrap()[0].id, "waiting");
        let max_lock = Duration::from_micros(store.max_maintenance_lock_us.load(Ordering::Relaxed));
        eprintln!(
            "peer-store benchmark: {rows} rows x 512 KiB; {before} -> {after} bytes; open={open_time:?}; indexes={index_time:?}; cleanup={cleanup_time:?}; switch vacuum_checkpoint={vacuum_time:?} (lock {switch_lock:?}); {grown} -> {shrunk} bytes in steps={steps_time:?}; longest step lock={:?}; max cleanup lock held={max_lock:?}; max store lock including index build={:?}",
            Duration::from_micros(store.step_lock_us.load(Ordering::Relaxed)),
            max_lock.max(index_lock)
        );
        assert!(store.max_step_pages.load(Ordering::Relaxed) <= SHRINK_STEP_PAGES as u64);
        assert!(max_lock < Duration::from_secs(1), "maintenance lock held {max_lock:?}");
        drop(store);
        let reopened = Store::open(&path).unwrap();
        assert_eq!(reopened.pending("remote", 0, 10).unwrap()[0].id, "waiting");
        assert_eq!(
            reopened.admit("remote", "", 0, "changing").unwrap(),
            Received::Duplicate(Some("first answer".into()))
        );
        assert!(!reopened.compact().unwrap());
    }

    /// The schema as builds before incremental vacuum wrote it.
    fn previous_schema() -> String {
        SCHEMA
            .lines()
            .filter(|line| !line.starts_with("PRAGMA auto_vacuum"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// An old file (`auto_vacuum = NONE`): 64 expired answers of 512 KiB,
    /// one waiting event and one live answer.
    fn old_file_with_expired_answers(path: &Path, now: i64) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(&previous_schema()).unwrap();
        let answer = "x".repeat(512 * 1024);
        for id in 0..64 {
            conn.execute(
                "INSERT INTO seen (sender, id, result, seen_ms) VALUES ('remote', ?1, ?2, 0)",
                params![id.to_string(), answer],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO seen (sender, id, result, seen_ms) VALUES ('remote', 'changing', 'first answer', ?1)",
            [now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO outbox (peer, id, type, payload, created_at, created_ms) VALUES ('remote', 'waiting', 'thread.start', '{}', 'x', ?1)",
            [now],
        )
        .unwrap();
    }

    fn keeps_waiting_event_and_live_answer(store: &Store) {
        assert_eq!(store.pending("remote", 0, 10).unwrap()[0].id, "waiting");
        assert_eq!(
            store.admit("remote", "", 0, "changing").unwrap(),
            Received::Duplicate(Some("first answer".into()))
        );
    }

    fn auto_vacuum(conn: &Connection) -> i64 {
        conn.query_row("PRAGMA auto_vacuum", [], |row| row.get(0)).unwrap()
    }

    #[test]
    fn a_new_file_shrinks_in_steps_without_a_full_vacuum() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("peer-channel.db");
        let store = Arc::new(Store::open(&path).unwrap());
        assert_eq!(auto_vacuum(&store.conn.lock()), 2);
        let answer = "x".repeat(512 * 1024);
        for id in 0..64 {
            store.commit("remote", "", 0, &id.to_string(), Some(&answer), 0).unwrap();
        }
        put(&store, "remote", "waiting", SEEN_TTL_MS + 1);
        store.commit("remote", "", 0, "changing", Some("first answer"), SEEN_TTL_MS + 1).unwrap();
        store.conn.lock().execute_batch("PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
        let before = std::fs::metadata(&path).unwrap().len();
        store.expire(SEEN_TTL_MS + 1).unwrap();
        // Another writer gets in between two steps: the lock is released.
        let writer = store.clone();
        *store.between_shrink_steps.lock() = Some(Box::new(move || {
            writer.commit("remote", "", 0, "between", Some("steps"), SEEN_TTL_MS + 1).unwrap();
        }));
        assert!(store.compact().unwrap());
        assert!(std::fs::metadata(&path).unwrap().len() < before / 4);
        // What the code decides, not how fast the disk is: no full VACUUM, and
        // many small steps instead.
        assert_eq!(store.switches.load(Ordering::Relaxed), 0);
        assert!(store.shrink_steps.load(Ordering::Relaxed) > 1);
        assert!(store.max_step_pages.load(Ordering::Relaxed) <= SHRINK_STEP_PAGES as u64);
        assert!(store.between_shrink_steps.lock().is_none(), "no second step ran");
        assert_eq!(
            store.admit("remote", "", 0, "between").unwrap(),
            Received::Duplicate(Some("steps".into()))
        );
        keeps_waiting_event_and_live_answer(&store);
    }

    #[test]
    fn an_old_file_with_much_live_data_is_left_as_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("peer-channel.db");
        let now = SEEN_TTL_MS + 1;
        old_file_with_expired_answers(&path, now);
        let store = Store::open(&path).unwrap();
        assert!(!store.compact().unwrap(), "32 MB of live answers must not be rewritten");
        assert_eq!(auto_vacuum(&store.conn.lock()), 0, "the file switches only with a VACUUM");
        assert_eq!(store.switches.load(Ordering::Relaxed), 0);
        keeps_waiting_event_and_live_answer(&store);
        store.commit("remote", "", 0, "new", Some("answer"), now).unwrap();
        store.expire(now).unwrap();
        assert_eq!(
            store.admit("remote", "", 0, "new").unwrap(),
            Received::Duplicate(Some("answer".into()))
        );
    }

    #[test]
    fn a_switch_cut_off_halfway_leaves_the_old_file_usable() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("peer-channel.db");
        let now = SEEN_TTL_MS + 1;
        old_file_with_expired_answers(&path, now);
        let store = Store::open(&path).unwrap();
        store.expire(now).unwrap();
        // Stands for a kill or a full disk in the middle of the VACUUM.
        store.conn.lock().progress_handler(100, Some(|| true)).unwrap();
        assert!(store.compact().is_err());
        store.conn.lock().progress_handler(0, None::<fn() -> bool>).unwrap();
        assert_eq!(auto_vacuum(&store.conn.lock()), 0);
        assert_eq!(store.switches.load(Ordering::Relaxed), 0);
        keeps_waiting_event_and_live_answer(&store);
        drop(store);
        let integrity: String = Connection::open(&path)
            .unwrap()
            .query_row("PRAGMA integrity_check", [], |row| row.get(0))
            .unwrap();
        assert_eq!(integrity, "ok");
        let reopened = Store::open(&path).unwrap();
        keeps_waiting_event_and_live_answer(&reopened);
        assert!(reopened.compact().unwrap(), "the next pass switches it");
        assert_eq!(auto_vacuum(&reopened.conn.lock()), 2);
        keeps_waiting_event_and_live_answer(&reopened);
    }

    #[test]
    fn the_previous_build_opens_a_switched_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("peer-channel.db");
        let now = SEEN_TTL_MS + 1;
        old_file_with_expired_answers(&path, now);
        let store = Store::open(&path).unwrap();
        store.expire(now).unwrap();
        assert!(store.compact().unwrap());
        drop(store);
        let previous = Connection::open(&path).unwrap();
        previous.execute_batch(&previous_schema()).unwrap();
        let integrity: String =
            previous.query_row("PRAGMA integrity_check", [], |row| row.get(0)).unwrap();
        assert_eq!(integrity, "ok");
        let waiting: String =
            previous.query_row("SELECT id FROM outbox", [], |row| row.get(0)).unwrap();
        assert_eq!(waiting, "waiting");
        let answer: String = previous
            .query_row("SELECT result FROM seen WHERE id = 'changing'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(answer, "first answer");
        // The previous build writes, frees and vacuums it as it always did.
        previous
            .execute("INSERT INTO seen (sender, id, result, seen_ms) VALUES ('remote', 'back', zeroblob(1048576), ?1)", [now])
            .unwrap();
        previous.execute("DELETE FROM seen WHERE id = 'back'", []).unwrap();
        previous.execute_batch("VACUUM").unwrap();
        drop(previous);
        let store = Store::open(&path).unwrap();
        keeps_waiting_event_and_live_answer(&store);
    }

    #[test]
    fn an_old_large_file_shrinks_without_losing_waiting_events_or_live_records() {
        legacy_cleanup_and_compaction(64);
    }

    #[test]
    fn stopping_during_cleanup_keeps_the_rest_for_the_next_start() {
        use super::super::{HandleFuture, Inbound, Options, PeerChannel};
        use std::sync::mpsc;

        struct Noop;
        impl Inbound for Noop {
            fn handle(&self, _: &str, _: PeerEvent) -> HandleFuture {
                Box::pin(async { Ok(None) })
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("peer-channel.db");
        let mut options = Options::new("local", Some(path.clone()));
        options.expire_every = Duration::from_millis(20);
        let channel = Arc::new(PeerChannel::open(options, Arc::new(Noop)).unwrap());
        let store = &channel.shared.store;
        let now = jiff::Timestamp::now().as_millisecond();
        let (batch_done, batch_wait) = mpsc::channel();
        let (resume, paused) = mpsc::channel();
        {
            let mut conn = store.conn.lock();
            let tx = conn.transaction().unwrap();
            let answer = "x".repeat(512 * 1024);
            for id in 0..128 {
                tx.execute(
                    "INSERT INTO seen (sender, id, result, seen_ms) VALUES ('remote', ?1, ?2, 0)",
                    params![id.to_string(), answer],
                )
                .unwrap();
            }
            tx.execute(
                "INSERT INTO seen (sender, id, result, seen_ms) VALUES ('remote', 'changing', 'first answer', ?1)",
                [now],
            ).unwrap();
            tx.execute(
                "INSERT INTO outbox (peer, id, type, payload, created_at, created_ms) VALUES ('remote', 'waiting', 'thread.start', '{}', 'x', ?1)",
                [now],
            ).unwrap();
            tx.commit().unwrap();
            *store.after_maintenance_batch.lock() = Some(Box::new(move || {
                batch_done.send(()).unwrap();
                paused.recv_timeout(Duration::from_secs(5)).unwrap();
            }));
        }
        batch_wait.recv_timeout(Duration::from_secs(10)).unwrap();
        let closing = {
            let channel = channel.clone();
            std::thread::spawn(move || {
                let started = Instant::now();
                channel.close();
                started.elapsed()
            })
        };
        let deadline = Instant::now() + Duration::from_secs(1);
        while !store.is_stopping() {
            assert!(Instant::now() < deadline, "close did not request a maintenance stop");
            std::thread::sleep(Duration::from_millis(1));
        }
        resume.send(()).unwrap();
        let elapsed = closing.join().unwrap();
        assert!(elapsed < Duration::from_secs(1), "close took {elapsed:?}");
        assert!(!store.compact().unwrap(), "must not compact after a stop");
        drop(channel);

        let store = Store::open(&path).unwrap();
        let remaining: i64 = store
            .conn
            .lock()
            .query_row("SELECT count(*) FROM seen WHERE seen_ms = 0", [], |row| row.get(0))
            .unwrap();
        assert_eq!(remaining, 127);
        assert_eq!(
            store.admit("remote", "", 0, "127").unwrap(),
            Received::Duplicate(Some("x".repeat(512 * 1024)))
        );
        assert_eq!(store.pending("remote", 0, 10).unwrap()[0].id, "waiting");
        assert_eq!(
            store.admit("remote", "", 0, "changing").unwrap(),
            Received::Duplicate(Some("first answer".into()))
        );
        store.expire(now).unwrap();
        assert_eq!(store.admit("remote", "", 0, "127").unwrap(), Received::Run);
        assert_eq!(
            store.admit("remote", "", 0, "changing").unwrap(),
            Received::Duplicate(Some("first answer".into()))
        );
    }

    #[test]
    fn incoming_data_cleanup_also_stops_between_batches() {
        let store = Store::open_in_memory().unwrap();
        for id in 0..4 {
            store.conn.lock().execute(
                "INSERT INTO data_in (sender, id, type, meta, size, sha256, created_ms) VALUES ('remote', ?1, 'data', '{}', 0, '', 0)",
                [id.to_string()],
            ).unwrap();
        }
        let stopping = store.stopping.clone();
        *store.after_maintenance_batch.lock() = Some(Box::new(move || {
            stopping.store(true, Ordering::Relaxed);
        }));
        let (_, gone) = store.expire_data(SEEN_TTL_MS + 1).unwrap();
        assert_eq!(gone.len(), 1);
        let remaining: i64 = store
            .conn
            .lock()
            .query_row("SELECT count(*) FROM data_in", [], |row| row.get(0))
            .unwrap();
        assert_eq!(remaining, 3);
    }

    #[test]
    fn a_running_channel_reclaims_space_on_its_cleanup_timer_without_a_restart() {
        use super::super::{HandleFuture, Inbound, Options, PeerChannel};
        use std::sync::Arc;

        struct Noop;
        impl Inbound for Noop {
            fn handle(&self, _: &str, _: PeerEvent) -> HandleFuture {
                Box::pin(async { Ok(None) })
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("peer-channel.db");
        let mut options = Options::new("local", Some(path.clone()));
        options.expire_every = Duration::from_millis(20);
        let channel = PeerChannel::open(options, Arc::new(Noop)).unwrap();
        let store = &channel.shared.store;
        let now = jiff::Timestamp::now().as_millisecond();
        let answer = "x".repeat(512 * 1024);
        for id in 0..64 {
            store.commit("remote", "", 0, &id.to_string(), Some(&answer), now).unwrap();
        }
        put(store, "remote", "waiting", now);
        store.commit("remote", "", 0, "changing", Some("first answer"), now).unwrap();
        store.conn.lock().execute_batch("PRAGMA wal_checkpoint(TRUNCATE)").unwrap();
        let before = std::fs::metadata(&path).unwrap().len();
        store
            .conn
            .lock()
            .execute("UPDATE seen SET seen_ms = 0 WHERE id != 'changing'", [])
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while std::fs::metadata(&path).unwrap().len() >= before / 4 {
            assert!(Instant::now() < deadline, "running channel did not compact its file");
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(store.pending("remote", 0, 10).unwrap()[0].id, "waiting");
        assert_eq!(
            store.admit("remote", "", 0, "changing").unwrap(),
            Received::Duplicate(Some("first answer".into()))
        );
        channel.close();
    }

    #[test]
    fn a_reader_can_defer_the_checkpoint_but_later_cleanup_reclaims_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("peer-channel.db");
        let store = Store::open(&path).unwrap();
        store.conn.lock().execute_batch(
            "INSERT INTO seen (sender, id, result, seen_ms) VALUES ('s', 'old', zeroblob(33554432), 0);
             PRAGMA wal_checkpoint(TRUNCATE);"
        ).unwrap();
        store.commit("s", "", 0, "changing", Some("first answer"), SEEN_TTL_MS + 1).unwrap();
        let reader = Connection::open(&path).unwrap();
        reader.execute_batch("BEGIN; SELECT count(*) FROM seen;").unwrap();
        let before = std::fs::metadata(&path).unwrap().len();
        store.expire(SEEN_TTL_MS + 1).unwrap();
        assert!(store.compact().unwrap());
        assert_eq!(std::fs::metadata(&path).unwrap().len(), before);
        reader.execute_batch("ROLLBACK").unwrap();
        drop(reader);
        store.compact().unwrap();
        assert!(std::fs::metadata(&path).unwrap().len() < before / 4);
        assert_eq!(
            store.admit("s", "", 0, "changing").unwrap(),
            Received::Duplicate(Some("first answer".into()))
        );
    }

    /// Run in CI or by hand, never against a real channel database:
    /// cargo test -p coc-native-core peer_store_five_gib -- --ignored --nocapture
    #[test]
    #[ignore = "5 GiB temporary-file benchmark"]
    fn peer_store_five_gib() {
        legacy_cleanup_and_compaction(10_240);
    }

    #[test]
    fn each_open_has_its_own_epoch_and_keeps_the_rest() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("peer-channel.db");
        let first = {
            let store = Store::open(&path).unwrap();
            put(&store, "p", "1", 0);
            store.commit("q", "x", 7, "a", None, 0).unwrap();
            store.epoch().to_owned()
        };
        let store = Store::open(&path).unwrap();
        assert_ne!(store.epoch(), first);
        assert_eq!(store.pending("p", 0, 10).unwrap().len(), 1);
        assert_eq!(store.inbox("q").unwrap(), ("x".into(), 7));
    }

    /// The receiver stops (crash, kill, power loss) at each point of
    /// receiving one event; the sender then sends it again, as it does until
    /// the event is accepted or acked.
    #[test]
    fn a_receiver_crash_at_any_point_neither_loses_nor_repeats_a_recorded_event() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("peer-channel.db");
        let reopen = || Store::open(&path).unwrap();

        // Before the handler: nothing ran, so the repeat runs.
        assert_eq!(reopen().admit("s", "e1", 1, "a").unwrap(), Received::Run);
        assert_eq!(reopen().admit("s", "e1", 1, "a").unwrap(), Received::Run);

        // Between the handler and the record: the repeat runs the handler
        // again. This is the one case handlers must absorb (they are safe to
        // run twice for one event id); the record can't share a transaction
        // with what the handler changed.
        assert_eq!(reopen().admit("s", "e1", 1, "a").unwrap(), Received::Run);

        // After the record, before the ack: the repeat is answered from the
        // record and the handler does not run.
        reopen().commit("s", "e1", 1, "a", Some("done"), 0).unwrap();
        let store = reopen();
        assert_eq!(
            store.admit("s", "e1", 1, "a").unwrap(),
            Received::Duplicate(Some("done".into()))
        );
        // And a stream resumes after it.
        assert_eq!(store.inbox("s").unwrap(), ("e1".into(), 1));
    }

    #[test]
    fn a_sender_crash_before_the_ack_resends_and_after_it_does_not() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("peer-channel.db");
        {
            let store = Store::open(&path).unwrap();
            put(&store, "p", "1", 0);
            put(&store, "p", "2", 0);
            let first = store.pending("p", 0, 1).unwrap()[0].seq;
            store.ack("p", first).unwrap();
        }
        // Reopened (a new epoch): the unacked event is still there to send.
        let store = Store::open(&path).unwrap();
        let left: Vec<_> = store.pending("p", 0, 10).unwrap().into_iter().map(|e| e.id).collect();
        assert_eq!(left, ["2"]);
    }

    #[test]
    fn sending_an_id_again_while_it_waits_queues_nothing_new() {
        let store = Store::open_in_memory().unwrap();
        assert_eq!(store.enqueue("p", "fixed", "t", "{}", "x", 0, None).unwrap(), "fixed");
        assert_eq!(store.enqueue("p", "fixed", "t", "{}", "x", 0, None).unwrap(), "fixed");
        assert_eq!(store.pending("p", 0, 10).unwrap().len(), 1);
    }

    /// A database written by the previous release (a `cursor` table, no
    /// `inbox`) upgrades in place: waiting events stay queued once each, and
    /// handled events are still answered from their record.
    #[test]
    fn a_database_from_the_previous_release_upgrades_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("peer-channel.db");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                r#"
CREATE TABLE outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, peer TEXT NOT NULL, id TEXT NOT NULL UNIQUE, type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, created_ms INTEGER NOT NULL, coalesce_key TEXT, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT);
CREATE INDEX outbox_peer_seq ON outbox(peer, seq);
CREATE TABLE seen (sender TEXT NOT NULL, id TEXT NOT NULL, result TEXT, seen_ms INTEGER NOT NULL, PRIMARY KEY (sender, id));
CREATE TABLE cursor (peer TEXT PRIMARY KEY, seq INTEGER NOT NULL);
CREATE TABLE dead (seq INTEGER NOT NULL, peer TEXT NOT NULL, id TEXT NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, reason TEXT NOT NULL, dead_ms INTEGER NOT NULL);
INSERT INTO outbox (peer, id, type, payload, created_at, created_ms, attempts) VALUES ('p', 'w1', 't', '{}', 'x', 0, 0), ('p', 'w2', 't', '{}', 'x', 0, 31);
INSERT INTO seen (sender, id, result, seen_ms) VALUES ('s', 'old', '"r"', 0);
INSERT INTO cursor (peer, seq) VALUES ('s', 9);
"#,
            )
            .unwrap();
        }
        let store = Store::open(&path).unwrap();
        let waiting: Vec<_> =
            store.pending("p", 0, 10).unwrap().into_iter().map(|e| e.id).collect();
        // Past the old 30-try limit too: only age gives an event up now.
        assert_eq!(waiting, ["w1", "w2"]);
        assert!(store.expire(1).unwrap().is_empty());
        // The old receiver count is gone, so the sender's stream starts from
        // its oldest kept event; what ran before is told apart by its record.
        assert_eq!(store.inbox("s").unwrap(), (String::new(), 0));
        assert_eq!(
            store.admit("s", "e1", 3, "old").unwrap(),
            Received::Duplicate(Some("\"r\"".into()))
        );
        assert_eq!(store.admit("s", "e1", 4, "new").unwrap(), Received::Run);
        drop(store);
        // Opening again changes nothing more.
        let store = Store::open(&path).unwrap();
        assert_eq!(store.pending("p", 0, 10).unwrap().len(), 2);
    }
}
