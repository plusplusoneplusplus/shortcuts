//! The chat database on a Postgres server.
//!
//! Same shape as the SQLite one: one writer connection that a transaction
//! holds until it ends, and a few connections for reads. Callers are
//! synchronous and may be on a tokio thread, so the connections live on a
//! thread of their own and callers wait for its answer, as they wait for the
//! disk with SQLite.
//!
//! One CoC server uses a database at a time: what it keeps in memory would
//! miss another server's writes. The writer connection holds a lock for it.

mod dialect;
pub(crate) mod schema;
pub(crate) mod snippet;
mod values;

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, OnceLock, PoisonError};
use std::task::{Context, Poll, Waker};
use std::time::Duration;

use futures_util::future::{join, join_all};
use futures_util::TryStreamExt;
use parking_lot::ReentrantMutex;
use percent_encoding::percent_decode_str;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::CertificateDer;
use tokio::runtime::Handle;
use tokio_postgres::config::SslMode;
use tokio_postgres::{Client, Config, NoTls};

use crate::sqlite::{Error, Parameters, Result, Row, Value};

pub(crate) use dialect::table_definition;
use dialect::translate;
use values::Bound;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// How long the server may leave what we sent unacknowledged before the
/// connection counts as lost.
const SILENCE_TIMEOUT: Duration = Duration::from_secs(30);
/// Connections for reads, as many as SQLite's pool has.
const READERS: usize = 6;
/// Statements a connection keeps prepared. Lists of ids make endless
/// different ones, so all are dropped when there are this many.
const PREPARED_MAX: usize = 300;
/// `IS JSON`, which the schema's functions use, came with 16.
const OLDEST_SERVER: i64 = 160_000;

/// Set on every connection. The server notices a client that vanished within
/// a minute, so that the lock below is free again soon.
const SESSION: &str = "SET client_min_messages = warning; SET jit = off; \
     SET tcp_keepalives_idle = 30; SET tcp_keepalives_interval = 10; SET tcp_keepalives_count = 3";
const READ_ONLY_SESSION: &str = "SET default_transaction_read_only = on";

const BEGIN_SNAPSHOT: &str = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";

/// The thread every connection runs on.
fn runtime() -> &'static Handle {
    static RUNTIME: OnceLock<Handle> = OnceLock::new();
    RUNTIME.get_or_init(|| {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("a tokio runtime starts");
        let handle = runtime.handle().clone();
        std::thread::Builder::new()
            .name("coc-postgres".into())
            .spawn(move || runtime.block_on(std::future::pending::<()>()))
            .expect("a thread starts");
        handle
    })
}

/// Wait for work on the connections' thread. Safe on any thread, unlike
/// `block_on`, which panics on a tokio one.
fn wait<T: Send + 'static>(work: impl Future<Output = T> + Send + 'static) -> T {
    let (done, answer) = mpsc::sync_channel(1);
    runtime().spawn(async move {
        let _ = done.send(work.await);
    });
    answer.recv().expect("the Postgres thread runs as long as CoC does")
}

fn failed(error: tokio_postgres::Error) -> Error {
    if let Some(found) = error.as_db_error() {
        return Error::Postgres {
            code: Some(found.code().code().to_owned()),
            message: found.message().to_owned(),
        };
    }
    let cause = std::error::Error::source(&error).map(|cause| format!(": {cause}"));
    let message = format!("{error}{}", cause.unwrap_or_default());
    if error.is_closed() || message.contains("communicating with the server") {
        return Error::Unreachable(message);
    }
    Error::Postgres { code: None, message }
}

struct Prepared {
    statement: tokio_postgres::Statement,
    names: Vec<String>,
    columns: Arc<[String]>,
}

/// The rows of a query, and how many a write changed.
pub struct Answer {
    pub columns: Arc<[String]>,
    pub rows: Vec<tokio_postgres::Row>,
    pub changes: u64,
}

impl Answer {
    pub fn values(&self, row: usize) -> Result<Vec<Value>> {
        values::read_row(&self.rows[row])
    }

    pub fn into_rows(self) -> Result<Vec<Row>> {
        self.rows
            .iter()
            .map(|row| Ok(self.columns.iter().cloned().zip(values::read_row(row)?).collect()))
            .collect()
    }
}

type Sent<T> = std::result::Result<T, tokio_postgres::Error>;
type Unanswered = Pin<Box<dyn Future<Output = Sent<()>> + Send>>;

/// One connection with the statements prepared on it.
pub struct Session {
    client: Arc<Client>,
    /// What was sent without waiting for its answer (see [`Self::send`]).
    ahead: RefCell<Vec<Unanswered>>,
    /// How often a caller waited for the server.
    trips: Arc<AtomicU64>,
    prepared: RefCell<HashMap<String, Arc<Prepared>>>,
    /// The tables' version its statements were prepared for.
    tables: u64,
}

impl Session {
    fn open(server: &Server, read_only: bool) -> Result<Self> {
        let (config, roots) = (server.config.clone(), server.roots.clone());
        let client = wait(async move {
            let client = if config.get_ssl_mode() == SslMode::Disable {
                let (client, connection) = config.connect(NoTls).await?;
                tokio::spawn(connection);
                client
            } else {
                let (client, connection) = config.connect(tls(&roots)).await?;
                tokio::spawn(connection);
                client
            };
            client.batch_execute(SESSION).await?;
            if read_only {
                client.batch_execute(READ_ONLY_SESSION).await?;
            }
            Ok(client)
        })
        .map_err(|error| match failed(error) {
            Error::Postgres { code: None, message } => Error::Unreachable(message),
            error => error,
        })?;
        Ok(Self {
            client: Arc::new(client),
            ahead: RefCell::default(),
            trips: server.trips.clone(),
            prepared: RefCell::default(),
            tables: 0,
        })
    }

    /// Wait for `work`, and for what was sent before it. The first failure of
    /// those is the answer.
    fn ask<T: Send + 'static>(
        &self,
        work: impl Future<Output = Sent<T>> + Send + 'static,
    ) -> Result<T> {
        self.trips.fetch_add(1, Ordering::Relaxed);
        let ahead = self.ahead.take();
        wait(async move {
            let (ahead, answer) = join(join_all(ahead), work).await;
            ahead.into_iter().collect::<Sent<()>>()?;
            answer
        })
        .map_err(failed)
    }

    /// Send a statement without waiting for the server: the next one that
    /// waits tells whether it failed. For statements that answer nothing, such
    /// as `BEGIN`, on a database that is some milliseconds away.
    fn send(&self, sql: &str) -> Result<()> {
        let (client, sql) = (self.client.clone(), sql.to_owned());
        let mut sent: Unanswered = Box::pin(async move { client.batch_execute(&sql).await });
        // The first poll puts it on the connection, so in this order.
        match sent.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(done) => done.map_err(failed),
            Poll::Pending => {
                self.ahead.borrow_mut().push(sent);
                Ok(())
            }
        }
    }

    fn batch(&self, sql: &str) -> Result<()> {
        let (client, sql) = (self.client.clone(), sql.to_owned());
        self.ask(async move { client.batch_execute(&sql).await })
    }

    fn prepare(&self, sql: &str) -> Result<Arc<Prepared>> {
        if let Some(prepared) = self.prepared.borrow().get(sql) {
            return Ok(prepared.clone());
        }
        let translated = translate(sql);
        let client = self.client.clone();
        let statement = self.ask(async move { client.prepare(&translated.sql).await })?;
        let columns = statement.columns().iter().map(|column| column.name().to_owned()).collect();
        let prepared = Arc::new(Prepared { statement, names: translated.names, columns });
        let mut kept = self.prepared.borrow_mut();
        if kept.len() >= PREPARED_MAX {
            kept.clear();
        }
        kept.insert(sql.to_owned(), prepared.clone());
        Ok(prepared)
    }

    pub fn query(&self, sql: &str, parameters: &Parameters) -> Result<Answer> {
        let prepared = self.prepare(sql)?;
        let count = prepared.statement.params().len();
        let mut bound: Vec<Bound> = match parameters {
            Parameters::None => Vec::new(),
            Parameters::Positional(values) => values.iter().cloned().map(Bound).collect(),
            Parameters::Named(values) => {
                let value = |name: &String| {
                    let mut given = values.iter();
                    given.find(|(key, _)| key.trim_start_matches(['@', ':', '$']) == name)
                };
                let named = prepared.names.iter().map(value);
                named.map(|found| Bound(found.map_or(Value::Null, |(_, v)| v.clone()))).collect()
            }
        };
        if bound.len() > count {
            return Err(Error::InvalidArgument(format!(
                "{} values for a statement with {count}",
                bound.len()
            )));
        }
        // What isn't given is NULL, as in SQLite.
        bound.resize_with(count, || Bound(Value::Null));
        let (client, statement) = (self.client.clone(), prepared.statement.clone());
        let (rows, changes) = self.ask(async move {
            let stream = client.query_raw(&statement, &bound).await?;
            let mut stream = std::pin::pin!(stream);
            let mut rows = Vec::new();
            while let Some(row) = stream.try_next().await? {
                rows.push(row);
            }
            Ok((rows, stream.rows_affected().unwrap_or(0)))
        })?;
        Ok(Answer { columns: prepared.columns.clone(), rows, changes })
    }

    /// The first column of the first row, a whole number.
    pub fn integer(&self, sql: &str, parameters: &Parameters) -> Result<Option<i64>> {
        let answer = self.query(sql, parameters)?;
        if answer.rows.is_empty() {
            return Ok(None);
        }
        Ok(match answer.values(0)?.first() {
            Some(Value::Integer(number)) => Some(*number),
            _ => None,
        })
    }

    /// Run reads that must all see the database at one moment.
    pub fn snapshot<T>(&self, reads: impl FnOnce() -> Result<T>) -> Result<T> {
        self.send(BEGIN_SNAPSHOT)?;
        let value = reads();
        self.send(if value.is_ok() { "COMMIT" } else { "ROLLBACK" })?;
        value
    }
}

/// The certificates to trust: the well-known ones, or those of a PEM file.
fn trusted(file: Option<&str>) -> Result<rustls::RootCertStore> {
    let Some(file) = file else {
        return Ok(rustls::RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() });
    };
    let failed = |reason: String| {
        Error::InvalidArgument(format!("can't use the certificate file {file}: {reason}"))
    };
    let mut roots = rustls::RootCertStore::empty();
    let certificates = CertificateDer::pem_file_iter(file).map_err(|e| failed(e.to_string()))?;
    for certificate in certificates {
        let certificate = certificate.map_err(|e| failed(e.to_string()))?;
        roots.add(certificate).map_err(|e| failed(e.to_string()))?;
    }
    if roots.is_empty() {
        return Err(failed("it holds no certificate".into()));
    }
    Ok(roots)
}

/// Take what the library doesn't know out of an address: `sslrootcert`, whose
/// file is the answer, and the stricter modes of `sslmode`. Every encrypted
/// connection is as strict as `verify-full`.
fn take_certificate(address: &str) -> (String, Option<String>) {
    let Some((server, options)) = address.split_once('?') else {
        return (address.to_owned(), None);
    };
    let mut file = None;
    let kept: Vec<&str> = options
        .split('&')
        .filter_map(|option| match option.split_once('=') {
            Some(("sslrootcert", path)) => {
                file = Some(percent_decode_str(path).decode_utf8_lossy().into_owned());
                None
            }
            Some(("sslmode", "verify-full" | "verify-ca")) => Some("sslmode=require"),
            _ => Some(option),
        })
        .collect();
    (format!("{server}?{}", kept.join("&")), file)
}

fn tls(roots: &rustls::RootCertStore) -> tokio_postgres_rustls::MakeRustlsConnect {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("aws-lc-rs supports TLS 1.2 and 1.3")
        .with_root_certificates(roots.clone())
        .with_no_client_auth();
    tokio_postgres_rustls::MakeRustlsConnect::new(config)
}

#[derive(Default)]
struct Writer {
    session: Option<Session>,
    in_transaction: bool,
    /// A statement failed: Postgres refuses every other one until the
    /// transaction, or the savepoint it failed after, is rolled back.
    broken: bool,
}

#[derive(Default)]
struct Readers {
    idle: Vec<Session>,
    open: usize,
}

/// A chat database on a Postgres server.
pub struct Server {
    config: Config,
    roots: Arc<rustls::RootCertStore>,
    writer: ReentrantMutex<RefCell<Writer>>,
    readers: Mutex<Readers>,
    reader_free: Condvar,
    closed: AtomicBool,
    next_savepoint: AtomicU64,
    /// The stamped schema version, read once: no other server changes it.
    version: AtomicI64,
    /// Counts changes of tables, after which statements are prepared anew.
    tables: AtomicU64,
    /// What [`Self::define`] ran since tables last changed in another way.
    defined: Mutex<HashSet<String>>,
    trips: Arc<AtomicU64>,
}

impl Server {
    /// Connect to the database that `address` names, such as
    /// `postgres://user:password@host/database`. The connection is encrypted
    /// and the server's certificate checked, unless it says `sslmode=disable`.
    /// `sslrootcert=<file>` names the certificates of a server that has its
    /// own, as the ones of some cloud providers do.
    pub fn open(address: &str) -> Result<Self> {
        let (address, certificate) = take_certificate(address);
        // The text of the error could hold the password.
        let mut config = Config::from_str(&address).map_err(|_| {
            Error::InvalidArgument("this isn't the address of a Postgres database".into())
        })?;
        // "Prefer" would quietly go on without encryption.
        if config.get_ssl_mode() != SslMode::Disable {
            config.ssl_mode(SslMode::Require);
        }
        config
            .application_name("CoC")
            .connect_timeout(CONNECT_TIMEOUT)
            .keepalives_idle(SILENCE_TIMEOUT)
            .tcp_user_timeout(SILENCE_TIMEOUT);
        let server = Self {
            config,
            roots: Arc::new(trusted(certificate.as_deref())?),
            writer: ReentrantMutex::default(),
            readers: Mutex::default(),
            reader_free: Condvar::new(),
            closed: AtomicBool::new(false),
            next_savepoint: AtomicU64::new(0),
            version: AtomicI64::new(0),
            tables: AtomicU64::new(0),
            defined: Mutex::default(),
            trips: Arc::default(),
        };
        server.write(|session| {
            let number = "SELECT current_setting('server_version_num')::int";
            let version = session.integer(number, &Parameters::None)?.unwrap_or(0);
            if version < OLDEST_SERVER {
                return Err(Error::InvalidArgument(format!(
                    "the server runs Postgres {}; CoC needs 16 or newer",
                    version / 10_000
                )));
            }
            let utf8 = "SELECT getdatabaseencoding() = 'UTF8'";
            if session.integer(utf8, &Parameters::None)? != Some(1) {
                return Err(Error::InvalidArgument(
                    "the Postgres database must have the encoding UTF8".into(),
                ));
            }
            Ok(())
        })?;
        Ok(server)
    }

    fn open_writer(&self) -> Result<Session> {
        let session = Session::open(self, false)?;
        let lock = "SELECT pg_try_advisory_lock(hashtext('coc'), hashtext(current_schema()))";
        match session.integer(lock, &Parameters::None)? {
            Some(1) => Ok(session),
            Some(_) => Err(Error::InvalidArgument(
                "another CoC server uses this Postgres database; stop it first".into(),
            )),
            None => Err(Error::InvalidArgument(
                "the Postgres database has no schema that CoC may use".into(),
            )),
        }
    }

    /// Use the writer connection, opened again when it was lost, except in a
    /// transaction: what it did is lost with it.
    pub fn write<T>(&self, operation: impl FnOnce(&Session) -> Result<T>) -> Result<T> {
        let guard = self.writer.lock();
        if self.closed.load(Ordering::SeqCst) {
            return Err(Error::Closed);
        }
        let mut writer = guard.borrow_mut();
        let lost = writer.session.as_ref().is_none_or(|session| session.client.is_closed());
        if lost {
            if writer.in_transaction {
                return Err(Error::Unreachable("the connection was lost".into()));
            }
            writer.session = None;
            writer.session = Some(self.open_writer()?);
        }
        let session = writer.session.as_mut().expect("opened above");
        self.refresh(session);
        let result = operation(session);
        if result.is_err() && writer.in_transaction {
            writer.broken = true;
        }
        result
    }

    /// Forget what was prepared before a table changed.
    fn refresh(&self, session: &mut Session) {
        let tables = self.tables.load(Ordering::SeqCst);
        if session.tables != tables {
            session.prepared.get_mut().clear();
            session.tables = tables;
        }
    }

    /// Whether this thread can use the writer without waiting for another.
    pub fn writer_is_free(&self) -> Option<impl Drop + '_> {
        self.writer.try_lock()
    }

    /// Use one of the connections for reads.
    pub fn read<T>(&self, operation: impl FnOnce(&Session) -> Result<T>) -> Result<T> {
        let lock = || self.readers.lock().unwrap_or_else(PoisonError::into_inner);
        let mut readers = lock();
        let idle = loop {
            if self.closed.load(Ordering::SeqCst) {
                return Err(Error::Closed);
            }
            if let Some(session) = readers.idle.pop() {
                break Some(session);
            }
            if readers.open < READERS {
                readers.open += 1;
                break None;
            }
            readers = self.reader_free.wait(readers).unwrap_or_else(PoisonError::into_inner);
        };
        drop(readers);
        // Gives the place back on every way out, a panic included.
        let mut place = Place { server: self, session: idle };
        if place.session.as_ref().is_none_or(|session| session.client.is_closed()) {
            place.session = None;
            place.session = Some(Session::open(self, true)?);
        }
        let session = place.session.as_mut().expect("opened above");
        self.refresh(session);
        operation(session)
    }

    /// Run statements that define tables. The stores ask for the tables they
    /// need each time they open, so what only creates missing ones runs once.
    pub fn define(&self, sql: &str) -> Result<()> {
        let guard = self.writer.lock();
        let defined = || self.defined.lock().unwrap_or_else(PoisonError::into_inner);
        let only_creates = sql.split(';').map(str::trim).all(|statement| {
            statement.is_empty()
                || (statement.starts_with("CREATE ") && statement.contains(" IF NOT EXISTS "))
        });
        if only_creates && defined().contains(sql) {
            return Ok(());
        }
        let done = self.write(|session| session.batch(sql));
        self.tables.fetch_add(1, Ordering::SeqCst);
        if !only_creates {
            defined().clear();
        } else if done.is_ok() && !guard.borrow().in_transaction {
            // In one, it could still be rolled back.
            defined().insert(sql.to_owned());
        }
        done
    }

    pub fn transaction_with<T, E>(
        &self,
        callback: impl FnOnce() -> std::result::Result<T, E>,
    ) -> Result<std::result::Result<T, E>> {
        self.run_transaction(false, callback)
    }

    /// Run a callback that only reads, all of it at one moment.
    pub fn snapshot_with<T, E>(
        &self,
        callback: impl FnOnce() -> std::result::Result<T, E>,
    ) -> Result<std::result::Result<T, E>> {
        self.run_transaction(true, callback)
    }

    /// How often a caller waited for the server so far.
    pub fn trips(&self) -> u64 {
        self.trips.load(Ordering::Relaxed)
    }

    fn run_transaction<T, E>(
        &self,
        only_reads: bool,
        callback: impl FnOnce() -> std::result::Result<T, E>,
    ) -> Result<std::result::Result<T, E>> {
        let guard = self.writer.lock();
        let savepoint = guard
            .borrow()
            .in_transaction
            .then(|| format!("coc_native_{}", self.next_savepoint.fetch_add(1, Ordering::Relaxed)));
        match &savepoint {
            Some(name) => self.write(|session| session.send(&format!("SAVEPOINT {name}")))?,
            None => {
                let begin = if only_reads { BEGIN_SNAPSHOT } else { "BEGIN" };
                self.write(|session| session.send(begin))?;
                let mut writer = guard.borrow_mut();
                writer.in_transaction = true;
                writer.broken = false;
            }
        }
        let mut open = OpenTransaction { server: self, savepoint, done: false };
        match callback() {
            Ok(value) => {
                // Postgres answers COMMIT with success after a failed
                // statement, having rolled everything back.
                if guard.borrow().broken {
                    return Err(Error::InvalidArgument(
                        "a statement of this transaction failed, so nothing of it was saved".into(),
                    ));
                }
                match &open.savepoint {
                    Some(name) => {
                        let release = format!("RELEASE SAVEPOINT {name}");
                        self.write(|session| session.send(&release))?
                    }
                    None if only_reads => self.write(|session| session.send("COMMIT"))?,
                    // Only its answer says that the changes are saved.
                    None => self.write(|session| session.batch("COMMIT"))?,
                };
                open.done = true;
                Ok(Ok(value))
            }
            Err(error) => Ok(Err(error)),
        }
    }

    pub fn schema_version(&self) -> Result<i64> {
        let known = self.version.load(Ordering::SeqCst);
        if known != 0 {
            return Ok(known);
        }
        if !self.has_table("coc_schema")? {
            return Ok(0);
        }
        let read = |session: &Session| {
            session.integer("SELECT version FROM coc_schema", &Parameters::None)
        };
        let version = self.write(read)?.unwrap_or(0);
        // Not from inside a transaction, which could still be rolled back.
        if !self.writer.lock().borrow().in_transaction {
            self.version.store(version, Ordering::SeqCst);
        }
        Ok(version)
    }

    pub fn set_schema_version(&self, version: i64) -> Result<()> {
        self.version.store(0, Ordering::SeqCst);
        self.define(&format!(
            "CREATE TABLE IF NOT EXISTS coc_schema (version BIGINT NOT NULL); \
             DELETE FROM coc_schema; INSERT INTO coc_schema VALUES ({version})"
        ))
    }

    pub fn has_table(&self, table: &str) -> Result<bool> {
        let sql = "SELECT 1 FROM pg_tables WHERE schemaname = current_schema() AND tablename = ?";
        let table = Parameters::Positional(vec![Value::Text(table.to_owned())]);
        Ok(self.write(|session| session.integer(sql, &table))?.is_some())
    }

    pub fn columns(&self, table: &str) -> Result<Vec<String>> {
        let sql = "SELECT column_name::text AS name FROM information_schema.columns \
             WHERE table_schema = current_schema() AND table_name = ? ORDER BY ordinal_position";
        let table = Parameters::Positional(vec![Value::Text(table.to_owned())]);
        let rows = self.write(|session| session.query(sql, &table))?.into_rows()?;
        Ok(rows
            .into_iter()
            .filter_map(|mut row| match row.remove("name") {
                Some(Value::Text(name)) => Some(name),
                _ => None,
            })
            .collect())
    }

    pub fn close(&self) -> Result<()> {
        let guard = self.writer.lock();
        if self.closed.swap(true, Ordering::SeqCst) {
            return Err(Error::Closed);
        }
        guard.borrow_mut().session = None;
        self.readers.lock().unwrap_or_else(PoisonError::into_inner).idle.clear();
        self.reader_free.notify_all();
        Ok(())
    }
}

/// A place among the readers, given back when dropped.
struct Place<'a> {
    server: &'a Server,
    session: Option<Session>,
}

impl Drop for Place<'_> {
    fn drop(&mut self) {
        let mut readers = self.server.readers.lock().unwrap_or_else(PoisonError::into_inner);
        let session = self.session.take().filter(|session| !session.client.is_closed());
        // After a panic a snapshot may still be open on it.
        match session
            .filter(|_| !std::thread::panicking() && !self.server.closed.load(Ordering::SeqCst))
        {
            Some(session) => readers.idle.push(session),
            None => readers.open -= 1,
        }
        self.server.reader_free.notify_one();
    }
}

/// Rolls back a transaction, or the part since its savepoint, unless it is done.
struct OpenTransaction<'a> {
    server: &'a Server,
    savepoint: Option<String>,
    done: bool,
}

impl Drop for OpenTransaction<'_> {
    fn drop(&mut self) {
        let guard = self.server.writer.lock();
        if !self.done {
            let sql = match &self.savepoint {
                Some(name) => format!("ROLLBACK TO SAVEPOINT {name}; RELEASE SAVEPOINT {name}"),
                None => "ROLLBACK".to_owned(),
            };
            let rolled_back = self.server.write(|session| session.batch(&sql));
            let mut writer = guard.borrow_mut();
            match rolled_back {
                Ok(()) => writer.broken = false,
                // A connection in an unknown state is not used again.
                Err(_) if self.savepoint.is_none() => writer.session = None,
                Err(_) => {}
            }
        }
        if self.savepoint.is_none() {
            guard.borrow_mut().in_transaction = false;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_can_name_a_certificate() {
        let taken = take_certificate(
            "postgres://u:p@h/d?sslmode=verify-full&sslrootcert=%2Fa%20b%2Fca.pem&connect_timeout=5",
        );
        let address = "postgres://u:p@h/d?sslmode=require&connect_timeout=5".to_owned();
        assert_eq!(taken, (address, Some("/a b/ca.pem".to_owned())));
        assert_eq!(take_certificate("postgres://h/d"), ("postgres://h/d".to_owned(), None));
    }

    #[test]
    fn says_which_certificate_file_it_can_not_use() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("ca.pem");
        let file = file.to_str().unwrap();
        for content in [None, Some("no certificate")] {
            if let Some(content) = content {
                std::fs::write(file, content).unwrap();
            }
            let error = trusted(Some(file)).unwrap_err().to_string();
            assert!(error.starts_with("can't use the certificate file "), "{error}");
        }
    }
}
