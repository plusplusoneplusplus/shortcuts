//! The database behind the typed stores: a SQLite file or, through
//! [`Database::connect`], a Postgres server ([`crate::postgres`]). Everything
//! from here to the pools below is SQLite's.
//!
//! The Node-facing wrapper keeps this module's synchronous shape: a database
//! owns one re-entrant writer connection, prepared statements retain the
//! database rather than borrowing a connection, and a transaction holds the
//! writer lock while its callback invokes statements recursively. Typed async
//! store operations can use the bounded read pool without sharing a rusqlite
//! connection across threads.

use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use parking_lot::ReentrantMutex;
use rusqlite::{Connection, OpenFlags, Row as SqliteRow, Statement as SqliteStatement, ToSql};

use crate::postgres::{self, Answer, Server, Session};

/// A wait for another process's write that is worth a line in the log.
const SLOW_LOCK: Duration = Duration::from_millis(100);

const BUSY_TIMEOUT: Duration = Duration::from_secs(5);
/// How often a held lock is asked for again.
const LOCK_RETRY: Duration = Duration::from_millis(1);
/// libuv runs at most four async reads at once; the extra connections keep
/// one free for the main thread's synchronous reads (see [`Statement::get`]).
const DEFAULT_READ_POOL_SIZE: usize = 6;
const READ_MMAP_SIZE: i64 = 64 * 1024 * 1024;

/// A SQLite value at the language-neutral core boundary.
#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Null,
    Integer(i64),
    Real(f64),
    Text(String),
    Blob(Vec<u8>),
}

impl ToSql for Value {
    fn to_sql(&self) -> rusqlite::Result<rusqlite::types::ToSqlOutput<'_>> {
        match self {
            Self::Null => Ok(rusqlite::types::ToSqlOutput::Owned(rusqlite::types::Value::Null)),
            Self::Integer(value) => value.to_sql(),
            Self::Real(value) => value.to_sql(),
            Self::Text(value) => value.to_sql(),
            Self::Blob(value) => value.to_sql(),
        }
    }
}

impl From<rusqlite::types::Value> for Value {
    fn from(value: rusqlite::types::Value) -> Self {
        match value {
            rusqlite::types::Value::Null => Self::Null,
            rusqlite::types::Value::Integer(value) => Self::Integer(value),
            rusqlite::types::Value::Real(value) => Self::Real(value),
            rusqlite::types::Value::Text(value) => Self::Text(value),
            rusqlite::types::Value::Blob(value) => Self::Blob(value),
        }
    }
}

/// The two parameter styles accepted by SQLite callers.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Parameters {
    #[default]
    None,
    Positional(Vec<Value>),
    Named(Vec<(String, Value)>),
}

/// A result row keyed by the exact SQLite column name.
pub type Row = BTreeMap<String, Value>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RunResult {
    pub changes: u64,
    pub last_insert_rowid: i64,
}

#[derive(Debug)]
pub enum Error {
    Sqlite(rusqlite::Error),
    /// The Postgres server refused a statement, with its error code.
    Postgres {
        code: Option<String>,
        message: String,
    },
    /// No connection to the Postgres server, or it was lost: what was being
    /// written may not have been saved.
    Unreachable(String),
    Closed,
    UnsupportedVersion(i64),
    /// The database's schema version when the process that upgrades it has not.
    NotUpgraded(i64),
    /// The database predates [`crate::store::schema::MIN_SUPPORTED_SCHEMA_VERSION`].
    SchemaTooOld(i64),
    /// An upgrade changed how many rows this table has; it was rolled back.
    RowsChanged(&'static str),
    /// A read met no such column, or another kind of value in it.
    InvalidColumn(String),
    /// A caller passed a column or value the typed store does not accept.
    InvalidArgument(String),
}

impl Error {
    /// The extended SQLite result code, when SQLite produced the failure.
    pub fn extended_code(&self) -> Option<i32> {
        match self {
            Self::Sqlite(rusqlite::Error::SqliteFailure(error, _)) => Some(error.extended_code),
            _ => None,
        }
    }
}

impl std::fmt::Display for Error {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Sqlite(error) => error.fmt(formatter),
            Self::Postgres { message, .. } => formatter.write_str(message),
            Self::Unreachable(reason) => {
                write!(formatter, "CoC can't reach its Postgres database: {reason}")
            }
            Self::Closed => formatter.write_str("database connection is closed"),
            Self::UnsupportedVersion(version) => {
                write!(formatter, "unsupported process database user_version: {version}")
            }
            Self::NotUpgraded(version) => write!(
                formatter,
                "the chat database has schema v{version}, not v{}; coc-server upgrades it, so start CoC through coc-server",
                crate::store::schema::SCHEMA_VERSION
            ),
            Self::SchemaTooOld(version) => write!(
                formatter,
                "process database schema v{version} is older than the oldest supported schema"
            ),
            Self::RowsChanged(table) => {
                write!(formatter, "the upgrade changed the number of rows in {table}")
            }
            Self::InvalidColumn(column) => write!(formatter, "Invalid column name: {column}"),
            Self::InvalidArgument(message) => formatter.write_str(message),
        }
    }
}

mod backup;
pub mod process_reads;
pub mod process_search;
pub mod process_writes;
mod reader;

pub use reader::{Reader, RowRef, ValueRef};

fn check_process_schema(version: i64) -> Result<()> {
    // Additive queue provenance, relay indexes and turn-source JSON preserve
    // the typed process layout; generic turn reads include added columns.
    // v44 to v48 changed only what the search index holds for user turns.
    if !matches!(version, 38..=48) {
        return Err(Error::UnsupportedVersion(version));
    }
    Ok(())
}

impl std::error::Error for Error {}

impl From<rusqlite::Error> for Error {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sqlite(error)
    }
}

pub type Result<T> = std::result::Result<T, Error>;

struct ReadPoolState {
    available: Vec<Connection>,
    open: usize,
    closed: bool,
}

struct ReadPool {
    path: PathBuf,
    flags: OpenFlags,
    max_size: usize,
    state: Mutex<ReadPoolState>,
    available: Condvar,
}

impl ReadPool {
    fn new(path: PathBuf, readonly: bool) -> Self {
        let flags = if readonly {
            OpenFlags::SQLITE_OPEN_READ_ONLY
        } else {
            OpenFlags::SQLITE_OPEN_READ_WRITE
        } | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        Self {
            path,
            flags,
            max_size: DEFAULT_READ_POOL_SIZE,
            state: Mutex::new(ReadPoolState { available: Vec::new(), open: 0, closed: false }),
            available: Condvar::new(),
        }
    }

    fn with_connection<T>(&self, operation: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let mut state = self.state.lock().expect("SQLite read pool mutex poisoned");
        let connection = loop {
            if state.closed {
                return Err(Error::Closed);
            }
            if let Some(connection) = state.available.pop() {
                break connection;
            }
            if state.open < self.max_size {
                state.open += 1;
                match open_connection(&self.path, self.flags).and_then(|connection| {
                    connection.pragma_update(None, "mmap_size", READ_MMAP_SIZE)?;
                    Ok(connection)
                }) {
                    Ok(connection) => break connection,
                    Err(error) => {
                        state.open -= 1;
                        self.available.notify_one();
                        return Err(error);
                    }
                }
            }
            state =
                self.available.wait(state).expect("SQLite read pool mutex poisoned while waiting");
        };

        drop(state);
        let result = operation(&connection);
        let mut state = self.state.lock().expect("SQLite read pool mutex poisoned");
        if state.closed {
            // Closed before `close` counts it gone: `close` returns once the
            // count is 0, and Windows can't delete a file still open.
            drop(connection);
            state.open -= 1;
        } else {
            state.available.push(connection);
        }
        self.available.notify_one();
        result
    }

    fn close(&self) {
        let mut state = self.state.lock().expect("SQLite read pool mutex poisoned");
        state.closed = true;
        let idle_connections = state.available.len();
        state.available.clear();
        state.open = state.open.saturating_sub(idle_connections);
        self.available.notify_all();
        while state.open != 0 {
            state =
                self.available.wait(state).expect("SQLite read pool mutex poisoned while closing");
        }
    }
}

struct DatabaseInner {
    readonly: bool,
    /// Another process writes the file too.
    shared: AtomicBool,
    writer: ReentrantMutex<RefCell<Option<Connection>>>,
    readers: Option<ReadPool>,
    next_savepoint: AtomicU64,
    checkpointer: Mutex<Option<Checkpointer>>,
}

impl Drop for DatabaseInner {
    fn drop(&mut self) {
        // Join so the checkpoint connection is closed with the database (a
        // file still open on Windows cannot be deleted).
        let checkpointer = self.checkpointer.get_mut().ok().and_then(Option::take);
        if let Some(Checkpointer { stop, thread }) = checkpointer {
            drop(stop);
            let _ = thread.join();
        }
    }
}

/// The background WAL checkpoint thread: dropping `stop` wakes it to exit.
struct Checkpointer {
    stop: mpsc::Sender<()>,
    thread: std::thread::JoinHandle<()>,
}

/// Rolls back a transaction begun by [`Database::transaction_with`] unless it
/// is forgotten after a successful commit.
struct OpenTransaction<'a> {
    database: &'a Database,
    savepoint: Option<&'a str>,
}

impl Drop for OpenTransaction<'_> {
    fn drop(&mut self) {
        let savepoint = self.savepoint;
        let _ = self.database.with_writer(|connection| {
            if let Some(name) = savepoint {
                connection.execute_batch(&format!(
                    "ROLLBACK TO SAVEPOINT {name}; RELEASE SAVEPOINT {name}"
                ))?;
            } else if !connection.is_autocommit() {
                connection.execute_batch("ROLLBACK")?;
            }
            Ok(())
        });
    }
}

#[derive(Clone)]
enum Engine {
    /// An open file: a serialized writer plus a bounded pool for typed reads.
    Sqlite(Arc<DatabaseInner>),
    Postgres(Arc<Server>),
}

/// An open chat database.
#[derive(Clone)]
pub struct Database {
    engine: Engine,
}

impl Database {
    pub fn open(path: impl AsRef<Path>, readonly: bool) -> Result<Self> {
        let path = path.as_ref();
        let flags = if readonly {
            OpenFlags::SQLITE_OPEN_READ_ONLY
        } else {
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE
        } | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let writer = open_connection(path, flags)?;
        // Independent connections do not share SQLite's special in-memory database.
        let readers =
            (path != Path::new(":memory:")).then(|| ReadPool::new(path.to_path_buf(), readonly));
        Ok(Self {
            engine: Engine::Sqlite(Arc::new(DatabaseInner {
                readonly,
                shared: AtomicBool::new(false),
                writer: ReentrantMutex::new(RefCell::new(Some(writer))),
                readers,
                next_savepoint: AtomicU64::new(0),
                checkpointer: Mutex::new(None),
            })),
        })
    }

    /// Open the database on a Postgres server; see [`Server::open`].
    pub fn connect(address: &str) -> Result<Self> {
        Ok(Self { engine: Engine::Postgres(Arc::new(Server::open(address)?)) })
    }

    /// Whether this is a Postgres database, for the few queries that search
    /// and list with what each database has of its own.
    pub fn is_postgres(&self) -> bool {
        matches!(self.engine, Engine::Postgres(_))
    }

    /// The SQLite file, for what only a file needs.
    fn file(&self) -> Result<&DatabaseInner> {
        match &self.engine {
            Engine::Sqlite(inner) => Ok(inner),
            Engine::Postgres(_) => Err(Error::InvalidArgument(
                "this works on a SQLite database only, and CoC uses a Postgres one".into(),
            )),
        }
    }

    /// Say that another process writes this file too, so nothing read from it
    /// may be kept without asking [`Self::outside_version`].
    pub fn share(&self) {
        if let Engine::Sqlite(inner) = &self.engine {
            inner.shared.store(true, Ordering::SeqCst);
        }
    }

    /// A number that changes when another process has written the file; always
    /// 0 when none does. `None` while another thread is writing: ask again
    /// rather than wait for it.
    pub fn outside_version(&self) -> Result<Option<i64>> {
        // One CoC server uses a Postgres database at a time.
        let Engine::Sqlite(inner) = &self.engine else { return Ok(Some(0)) };
        if !inner.shared.load(Ordering::SeqCst) {
            return Ok(Some(0));
        }
        let Some(guard) = inner.writer.try_lock() else { return Ok(None) };
        let slot = guard.borrow();
        let connection = slot.as_ref().ok_or(Error::Closed)?;
        Ok(Some(connection.query_row("PRAGMA data_version", [], |row| row.get(0))?))
    }

    /// Whether a process has the database at `path` open, this one included.
    /// Asks for the file alone, which fails while any connection is open.
    pub fn in_use(path: impl AsRef<Path>) -> Result<bool> {
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let connection = Connection::open_with_flags(path, flags)?;
        connection.busy_timeout(Duration::ZERO)?;
        connection.query_row("PRAGMA locking_mode = EXCLUSIVE", [], |_| Ok(()))?;
        match connection.execute_batch("BEGIN EXCLUSIVE; COMMIT") {
            Ok(()) => Ok(false),
            Err(error)
                if matches!(
                    error.sqlite_error_code(),
                    Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
                ) =>
            {
                Ok(true)
            }
            Err(error) => Err(error.into()),
        }
    }

    pub fn exec(&self, sql: &str) -> Result<()> {
        if let Engine::Postgres(server) = &self.engine {
            return server.define(&postgres::table_definition(sql));
        }
        self.with_writer(|connection| {
            connection.execute_batch(sql)?;
            Ok(())
        })
    }

    /// How often callers waited for a Postgres server so far; 0 with SQLite.
    /// On a server some milliseconds away this is what makes an operation slow.
    pub fn round_trips(&self) -> u64 {
        match &self.engine {
            Engine::Sqlite(_) => 0,
            Engine::Postgres(server) => server.trips(),
        }
    }

    /// Run statements written for Postgres as they are.
    pub(crate) fn define(&self, sql: &str) -> Result<()> {
        match &self.engine {
            Engine::Sqlite(_) => self.exec(sql),
            Engine::Postgres(server) => server.define(sql),
        }
    }

    pub fn pragma(&self, sql: &str) -> Result<Vec<Row>> {
        self.with_writer(|connection| {
            query(connection, &format!("PRAGMA {sql}"), &Parameters::None)
        })
    }

    pub fn prepare(&self, sql: impl Into<String>) -> Statement {
        Statement { database: self.clone(), sql: sql.into() }
    }

    /// Run a fully synchronous callback inside a transaction that may write.
    ///
    /// It takes SQLite's write lock at its start (`BEGIN IMMEDIATE`), waiting
    /// for another process that holds it. A plain `BEGIN` takes the lock at
    /// the first write, and fails at once, without waiting, when another
    /// process has written since the transaction's first read. So a change
    /// that depends on what it read belongs in here, read included.
    ///
    /// The re-entrant lock is intentional: statements invoked by the callback
    /// acquire the same writer on the same thread. Other threads remain blocked
    /// until commit or rollback.
    pub fn transaction<T>(&self, callback: impl FnOnce() -> Result<T>) -> Result<T> {
        self.transaction_with(callback)?
    }

    /// Run reads that want one snapshot without waiting behind another
    /// thread's writer. With the writer free (or held by this thread) the
    /// callback runs in a transaction on it. While another thread holds it
    /// (a streaming upsert, say) the callback runs without a transaction and
    /// each read goes to the read pool on its own snapshot: a few rows may be
    /// a moment apart, rather than the Node main thread blocking until that
    /// writer commits.
    pub fn read_transaction<T>(&self, callback: impl FnOnce() -> Result<T>) -> Result<T> {
        let inner = match &self.engine {
            Engine::Sqlite(inner) => inner,
            Engine::Postgres(server) => {
                return match server.writer_is_free() {
                    Some(_guard) => server.snapshot_with(callback)?,
                    None => callback(),
                }
            }
        };
        if inner.readers.is_none() {
            return self.transaction(callback);
        }
        match inner.writer.try_lock() {
            // Re-entrant: the transaction takes the guard this thread holds.
            Some(_guard) => self.run_transaction("BEGIN", callback)?,
            None => callback(),
        }
    }

    /// Run a callback whose own error type must cross a language boundary.
    ///
    /// SQLite failures remain the outer result; a callback failure is returned
    /// unchanged in the inner result after the transaction has rolled back.
    pub fn transaction_with<T, E>(
        &self,
        callback: impl FnOnce() -> std::result::Result<T, E>,
    ) -> Result<std::result::Result<T, E>> {
        match &self.engine {
            // A read-only connection cannot take the write lock.
            Engine::Sqlite(inner) => self.run_transaction(
                if inner.readonly { "BEGIN" } else { "BEGIN IMMEDIATE" },
                callback,
            ),
            Engine::Postgres(server) => server.transaction_with(callback),
        }
    }

    fn run_transaction<T, E>(
        &self,
        begin: &str,
        callback: impl FnOnce() -> std::result::Result<T, E>,
    ) -> Result<std::result::Result<T, E>> {
        let inner = self.file()?;
        let _guard = inner.writer.lock();
        let savepoint = self.with_writer(|connection| {
            if connection.is_autocommit() {
                let asked = Instant::now();
                let begun = connection.execute_batch(begin);
                let waited = asked.elapsed();
                if waited >= SLOW_LOCK {
                    eprintln!(
                        "Waited {} ms for another process to finish writing the database",
                        waited.as_millis()
                    );
                }
                begun?;
                Ok(None)
            } else {
                let name =
                    format!("coc_native_{}", inner.next_savepoint.fetch_add(1, Ordering::Relaxed));
                connection.execute_batch(&format!("SAVEPOINT {name}"))?;
                Ok(Some(name))
            }
        })?;
        // Until it commits, the transaction is rolled back on every way out,
        // including a panic: a writer left inside a transaction turns every
        // later transaction into a savepoint that never commits, so other
        // connections stop seeing writes and the WAL is never checkpointed.
        let mut open = OpenTransaction { database: self, savepoint: savepoint.as_deref() };
        match callback() {
            Ok(value) => {
                let committed = self.with_writer(|connection| {
                    if let Some(name) = &savepoint {
                        connection.execute_batch(&format!("RELEASE SAVEPOINT {name}"))?;
                    } else {
                        connection.execute_batch("COMMIT")?;
                    }
                    Ok(())
                });
                match committed {
                    Ok(()) => {
                        open.savepoint = None;
                        std::mem::forget(open);
                        Ok(Ok(value))
                    }
                    // A failed COMMIT (deferred constraint, I/O error, full
                    // disk) leaves the transaction open: `open` rolls it back.
                    Err(error) => Err(error),
                }
            }
            Err(error) => Ok(Err(error)),
        }
    }

    /// Use a pooled read connection, or the writer for `:memory:`.
    fn with_read_connection<T>(
        &self,
        operation: impl FnOnce(&Connection) -> Result<T>,
    ) -> Result<T> {
        if let Some(readers) = &self.file()?.readers {
            readers.with_connection(operation)
        } else {
            self.with_writer(operation)
        }
    }

    pub fn close(&self) -> Result<()> {
        let inner = match &self.engine {
            Engine::Sqlite(inner) => inner,
            Engine::Postgres(server) => return server.close(),
        };
        let checkpointer = inner.checkpointer.lock().expect("checkpointer mutex poisoned").take();
        if let Some(Checkpointer { stop, thread }) = checkpointer {
            drop(stop);
            let _ = thread.join();
        }
        let guard = inner.writer.lock();
        let mut slot = guard.borrow_mut();
        if slot.take().is_none() {
            return Err(Error::Closed);
        }
        if let Some(readers) = &inner.readers {
            readers.close();
        }
        Ok(())
    }

    /// Checkpoint the WAL from a thread of its own instead of on commit.
    ///
    /// SQLite's auto-checkpoint runs inside whichever commit crosses 1000 WAL
    /// pages, while that commit still holds the writer: on a large database
    /// on a slow disk it took seconds, and every synchronous statement on the
    /// Node main thread (so the whole server) waited for it. A PASSIVE
    /// checkpoint on a separate connection runs alongside the writer and
    /// readers. Idempotent; a no-op for `:memory:` and read-only databases.
    pub fn checkpoint_in_background(&self, interval: Duration) -> Result<()> {
        let inner = self.file()?;
        let Some(readers) = &inner.readers else { return Ok(()) };
        if readers.flags.contains(OpenFlags::SQLITE_OPEN_READ_ONLY) {
            return Ok(());
        }
        let mut checkpointer = inner.checkpointer.lock().expect("checkpointer mutex poisoned");
        if checkpointer.is_some() {
            return Ok(());
        }
        let connection = open_connection(&readers.path, readers.flags)?;
        self.with_writer(|writer| {
            writer.pragma_update(None, "wal_autocheckpoint", 0)?;
            Ok(())
        })?;
        let (stop, stopped) = mpsc::channel::<()>();
        let spawned =
            std::thread::Builder::new().name("coc-sqlite-checkpoint".into()).spawn(move || {
                while let Err(mpsc::RecvTimeoutError::Timeout) = stopped.recv_timeout(interval) {
                    // PASSIVE never waits: it copies what no reader still needs.
                    let _ = connection.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()));
                }
            });
        match spawned {
            Ok(thread) => {
                *checkpointer = Some(Checkpointer { stop, thread });
                Ok(())
            }
            Err(_) => {
                // No thread: keep checkpointing on commit.
                self.with_writer(|writer| {
                    writer.pragma_update(None, "wal_autocheckpoint", 1000)?;
                    Ok(())
                })
            }
        }
    }

    fn with_writer<T>(&self, operation: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let guard = self.file()?.writer.lock();
        let slot = guard.borrow();
        let connection = slot.as_ref().ok_or(Error::Closed)?;
        operation(connection)
    }
}

/// A reusable SQL string bound to its owning database.
#[derive(Clone)]
pub struct Statement {
    database: Database,
    sql: String,
}

impl Statement {
    /// Execute a diagnostic read with per-execution SQLite workload counters.
    pub fn all_with_stats(&self, parameters: &Parameters) -> Result<(Vec<Row>, i32, i32)> {
        self.database.with_writer(|connection| {
            let mut statement = connection.prepare_cached(&self.sql)?;
            statement.reset_status(rusqlite::StatementStatus::VmStep);
            statement.reset_status(rusqlite::StatementStatus::FullscanStep);
            let rows = query_statement(&mut statement, parameters)?;
            Ok((
                rows,
                statement.get_status(rusqlite::StatementStatus::VmStep),
                statement.get_status(rusqlite::StatementStatus::FullscanStep),
            ))
        })
    }

    /// On Postgres, on the connection [`Self::with_reader`] would take.
    fn ask(&self, server: &Server, parameters: &Parameters) -> Result<Answer> {
        let ask = |session: &Session| session.query(&self.sql, parameters);
        if !is_plain_read(&self.sql) {
            return server.write(ask);
        }
        match server.writer_is_free() {
            Some(_guard) => server.write(ask),
            None => server.read(ask),
        }
    }

    pub fn run(&self, parameters: &Parameters) -> Result<RunResult> {
        if let Engine::Postgres(server) = &self.database.engine {
            let answer = server.write(|session| session.query(&self.sql, parameters))?;
            // Only Node's statements ask for the row id, on its own SQLite file.
            return Ok(RunResult { changes: answer.changes, last_insert_rowid: 0 });
        }
        self.database.with_writer(|connection| {
            let mut statement = connection.prepare_cached(&self.sql)?;
            bind(&mut statement, parameters)?;
            let changes = statement.raw_execute()? as u64;
            Ok(RunResult { changes, last_insert_rowid: connection.last_insert_rowid() })
        })
    }

    pub fn get(&self, parameters: &Parameters) -> Result<Option<Row>> {
        if let Engine::Postgres(server) = &self.database.engine {
            return Ok(self.ask(server, parameters)?.into_rows()?.into_iter().next());
        }
        self.with_reader(|connection| {
            let mut statement = connection.prepare_cached(&self.sql)?;
            let column_names: Vec<String> =
                statement.column_names().map(ToString::to_string).collect();
            bind(&mut statement, parameters)?;
            let mut cursor = statement.raw_query();
            cursor.next()?.map(|row| read_row(row, &column_names)).transpose()
        })
    }

    pub fn all(&self, parameters: &Parameters) -> Result<Vec<Row>> {
        if let Engine::Postgres(server) = &self.database.engine {
            return self.ask(server, parameters)?.into_rows();
        }
        self.with_reader(|connection| {
            let mut statement = connection.prepare_cached(&self.sql)?;
            query_statement(&mut statement, parameters)
        })
    }

    /// Run a read on the writer when this thread can take it at once (it is
    /// free, or this thread already holds it inside a transaction), else on
    /// a pooled read connection. Another thread holding the writer (a
    /// streaming-turn upsert, a WAL checkpoint) used to stall every
    /// synchronous read on the Node main thread, and with it the whole
    /// server, for as long as that write took. In WAL mode a read connection
    /// sees every committed write and never waits for the writer. Statements
    /// that might write, or that only the writer can prepare (temp tables),
    /// still wait for the writer.
    fn with_reader<T>(&self, operation: impl Fn(&Connection) -> Result<T>) -> Result<T> {
        let inner = self.database.file()?;
        if let Some(readers) = inner.readers.as_ref().filter(|_| is_plain_read(&self.sql)) {
            match inner.writer.try_lock() {
                Some(guard) => {
                    let slot = guard.borrow();
                    let connection = slot.as_ref().ok_or(Error::Closed)?;
                    return operation(connection);
                }
                None => {
                    let pooled = readers.with_connection(|connection| {
                        match connection.prepare_cached(&self.sql) {
                            Ok(statement) if statement.readonly() => {}
                            _ => return Ok(None),
                        }
                        operation(connection).map(Some)
                    });
                    if let Some(value) = pooled? {
                        return Ok(value);
                    }
                }
            }
        }
        self.database.with_writer(operation)
    }

    /// Materialize rows with stable indices for the N-API iterator wrapper.
    pub fn iterate(&self, parameters: &Parameters) -> Result<Vec<Row>> {
        self.all(parameters)
    }
}

/// `SELECT`/`WITH` statements only: `PRAGMA`s and transaction control can
/// report themselves read-only yet must run on the writer.
fn is_plain_read(sql: &str) -> bool {
    let head = sql.trim_start().get(..6).unwrap_or("");
    head.eq_ignore_ascii_case("select")
        || head.get(..4).is_some_and(|h| h.eq_ignore_ascii_case("with"))
}

fn open_connection(path: &Path, flags: OpenFlags) -> Result<Connection> {
    let mut connection = Connection::open_with_flags(path, flags)?;
    connection.busy_handler(Some(wait_for_lock))?;
    Ok(connection)
}

/// SQLite's busy handler: asks for a held lock again every [`LOCK_RETRY`] for
/// [`BUSY_TIMEOUT`]. The one SQLite has asks every 100 ms, so a process that
/// writes in a row, each time taking the lock again moments after it let go,
/// kept another process out until that one's write failed.
fn wait_for_lock(asked: i32) -> bool {
    thread_local!(static SINCE: Cell<Option<Instant>> = const { Cell::new(None) });
    let now = Instant::now();
    if asked == 0 {
        SINCE.set(Some(now));
    }
    if SINCE.get().is_some_and(|since| now - since >= BUSY_TIMEOUT) {
        return false;
    }
    std::thread::sleep(LOCK_RETRY);
    true
}

fn bind(statement: &mut SqliteStatement<'_>, parameters: &Parameters) -> Result<()> {
    match parameters {
        Parameters::None => {}
        Parameters::Positional(values) => {
            for (offset, value) in values.iter().enumerate() {
                statement.raw_bind_parameter(offset + 1, value)?;
            }
        }
        Parameters::Named(values) => {
            for (name, value) in values {
                if let Some(index) = named_parameter_index(statement, name)? {
                    statement.raw_bind_parameter(index, value)?;
                }
            }
        }
    }
    Ok(())
}

fn named_parameter_index(
    statement: &SqliteStatement<'_>,
    name: &str,
) -> rusqlite::Result<Option<usize>> {
    if matches!(name.as_bytes().first(), Some(b'@' | b':' | b'$')) {
        return statement.parameter_index(name);
    }
    for prefix in ['@', ':', '$'] {
        if let Some(index) = statement.parameter_index(&format!("{prefix}{name}"))? {
            return Ok(Some(index));
        }
    }
    Ok(None)
}

fn query(connection: &Connection, sql: &str, parameters: &Parameters) -> Result<Vec<Row>> {
    let mut statement = connection.prepare(sql)?;
    query_statement(&mut statement, parameters)
}

fn query_statement(
    statement: &mut SqliteStatement<'_>,
    parameters: &Parameters,
) -> Result<Vec<Row>> {
    let column_names: Vec<String> = statement.column_names().map(ToString::to_string).collect();
    bind(statement, parameters)?;
    let mut cursor = statement.raw_query();
    let mut result = Vec::new();
    while let Some(row) = cursor.next()? {
        result.push(read_row(row, &column_names)?);
    }
    Ok(result)
}

fn read_row(row: &SqliteRow<'_>, column_names: &[String]) -> Result<Row> {
    let mut result = Row::new();
    for (index, name) in column_names.iter().enumerate() {
        let value: rusqlite::types::Value = row.get(index)?;
        result.insert(name.clone(), value.into());
    }
    Ok(result)
}
