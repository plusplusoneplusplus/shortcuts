//! The chat database (`processes.db`) when this front owns it
//! (`COC_STORE_OWNER_SQLITE=server`).
//!
//! The front opens it, upgrades its schema and does its WAL checkpoints. Node
//! calls `sqlite/open` on the internal channel with its data directory before
//! it opens the file itself: as a second writer that never migrates or
//! checkpoints (`store::schema::join`). The first time, the database moves
//! here from Node; that and every later upgrade makes a checked backup first
//! (`taking_over`).
//!
//! The chats can also be on a Postgres server (`hosted`). Node can't open them
//! there, so CoC has to run without it.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::time::Duration;

use coc_base::store_owner::StoreId;
use coc_native_core::sqlite::{Database, Error, Value as SqlValue};
use coc_native_core::store::schema;
use serde_json::Value;
use tokio::sync::broadcast;

use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::turn_writes::LiveTurns;
use crate::warmth::Warmth;

pub(crate) mod hosted;
mod taking_over;
pub(crate) use taking_over::{moved, open as open_backed_up};

const FILE: &str = "processes.db";
const NODE_CANNOT: &str =
    "the chats are in a Postgres database, which only a CoC that runs without \
     Node can open. Set COC_SERVER_WITHOUT_NODE=1, or run `coc admin move-db --back`";
const WATCH: Duration = Duration::from_secs(5 * 60);

/// The open database and its path, once Node has asked for it.
#[derive(Clone, Default)]
pub struct ChatDatabase {
    open: Arc<Mutex<Option<(PathBuf, Database)>>>,
    opening: Arc<Opening>,
    /// The turns this process writes to it as they stream (`turn_writes`).
    live: LiveTurns,
    warmth: Warmth,
    server_messages: ServerMessages,
}

/// Says the id of each chat that a message of the server's own now waits in
/// (`chat_delivery`), for the turn that runs in it (`codex_provider`).
#[derive(Clone)]
struct ServerMessages(broadcast::Sender<String>);

impl Default for ServerMessages {
    fn default() -> Self {
        Self(broadcast::Sender::new(64))
    }
}

#[derive(Default)]
struct Opening {
    busy: AtomicBool,
    /// Why it could not be opened, as the user reads it.
    failure: Mutex<Option<String>>,
}

impl ChatDatabase {
    /// Whether it is being opened, which takes minutes for a large one that has
    /// to be backed up or upgraded.
    pub fn is_opening(&self) -> bool {
        self.opening.busy.load(Ordering::SeqCst)
    }

    /// Why it could not be opened, as the user reads it.
    pub fn failure(&self) -> Option<String> {
        self.opening.failure.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// `None` until the Node server called `open`.
    pub fn get(&self) -> Option<Database> {
        self.lock().as_ref().map(|(_, database)| database.clone())
    }

    /// The chats whose turns this process writes now.
    pub fn live_turns(&self) -> &LiveTurns {
        &self.live
    }

    /// Which chats' agents wait for the next message.
    pub fn warmth(&self) -> &Warmth {
        &self.warmth
    }

    /// A message of the server's own now waits in `chat`.
    pub fn tell_server_message(&self, chat: &str) {
        // An error means that nobody listens.
        let _ = self.server_messages.0.send(chat.to_owned());
    }

    /// The chats that a message of the server's own waits in, from now on.
    pub fn server_messages(&self) -> broadcast::Receiver<String> {
        self.server_messages.0.subscribe()
    }

    /// The data directory the open database is in.
    pub fn data_dir(&self) -> Option<PathBuf> {
        self.lock().as_ref().and_then(|(path, _)| path.parent().map(Path::to_owned))
    }

    /// Open and upgrade `<data_dir>/processes.db`, after a backup when there is
    /// something to upgrade. Again for the same directory does nothing.
    pub fn open(&self, data_dir: &str) -> Result<(), ChannelError> {
        let path = Path::new(data_dir).join(FILE);
        let mut open = self.lock();
        if let Some((current, _)) = open.as_ref() {
            return match *current == path {
                true => Ok(()),
                false => Err(ChannelError::new(
                    ErrorCode::InvalidArgument,
                    "the chat database is open in another data directory",
                )),
            };
        }
        self.opening.busy.store(true, Ordering::SeqCst);
        let opened = match hosted::address(Path::new(data_dir)) {
            Ok(Some(address)) => hosted::open(&address),
            Ok(None) => taking_over::open(&path),
            Err(reason) => Err(reason),
        };
        self.opening.busy.store(false, Ordering::SeqCst);
        let database = opened.map_err(|reason| {
            let mut failure = self.opening.failure.lock().unwrap_or_else(PoisonError::into_inner);
            *failure = Some(reason.clone());
            ChannelError::new(ErrorCode::Internal, reason)
        })?;
        if !database.is_postgres() {
            watch(Arc::downgrade(&self.open));
        }
        *open = Some((path, database));
        Ok(())
    }

    /// `work` in one transaction, which Node's writes can't come between.
    pub async fn transaction<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Database) -> Result<T, Error> + Send + 'static,
    ) -> Result<T, String> {
        let database = self.get().ok_or("the chat database is not open")?;
        tokio::task::spawn_blocking(move || database.transaction(|| work(&database)))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())
    }

    /// Serve `open` on the internal channel.
    pub fn register(&self, registry: &mut Registry) {
        let store = self.clone();
        registry.register(StoreId::Sqlite.as_str(), "open", move |body| {
            let store = store.clone();
            async move {
                let data_dir = body["dataDir"].as_str().filter(|dir| !dir.is_empty());
                let data_dir = data_dir.map(str::to_owned).ok_or_else(|| {
                    ChannelError::new(ErrorCode::InvalidArgument, "dataDir is required")
                })?;
                if hosted::address(Path::new(&data_dir)).map_or(true, |found| found.is_some()) {
                    return Err(ChannelError::new(ErrorCode::Internal, NODE_CANNOT));
                }
                // An upgrade can take minutes.
                match tokio::task::spawn_blocking(move || store.open(&data_dir)).await {
                    Ok(opened) => opened.map(|()| Value::Null),
                    Err(_) => Err(ChannelError::new(ErrorCode::Internal, "open failed")),
                }
            }
        });
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<(PathBuf, Database)>> {
        self.open.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

pub(crate) fn open_and_upgrade(path: &Path) -> Result<Database, Error> {
    let database = Database::open(path, false)?;
    schema::initialize(&database)?;
    share(&database);
    Ok(database)
}

/// Let Node join the upgraded database.
fn share(database: &Database) {
    database.share();
    // A WAL left large by the last run makes every read slower.
    if let Some(left) = behind(database, "TRUNCATE") {
        eprintln!("[coc-server] chat database: {left} at start");
    }
}

/// The words coc uses for a database this release cannot upgrade.
pub(crate) fn too_old(version: i64) -> String {
    format!(
        "This CoC database uses schema v{version}, written by a CoC release older than October 2026. \
         Start CoC v3.5.59 once to upgrade it, then start this version again."
    )
}

fn describe(error: &Error) -> String {
    match error {
        Error::SchemaTooOld(version) => too_old(*version),
        other => format!("cannot open the chat database: {other}"),
    }
}

/// Copy the WAL back; what kept it from finishing, if anything did.
fn behind(database: &Database, mode: &str) -> Option<String> {
    let rows = match database.pragma(&format!("wal_checkpoint({mode})")) {
        Ok(rows) => rows,
        Err(error) => return Some(format!("the WAL checkpoint failed: {error}")),
    };
    let number = |name: &str| match rows.first().and_then(|row| row.get(name)) {
        Some(SqlValue::Integer(number)) => *number,
        _ => 0,
    };
    let (busy, log, copied) = (number("busy"), number("log"), number("checkpointed"));
    (busy != 0 || copied < log)
        .then(|| format!("{copied} of {log} WAL frames copied back, an old read is still open"))
}

/// Say when checkpoints stop keeping up, and when they do again. Delete an old
/// backup.
fn watch(open: Weak<Mutex<Option<(PathBuf, Database)>>>) {
    let _ = std::thread::Builder::new().name("coc-chat-database-watch".into()).spawn(move || {
        let mut stuck = false;
        let mut tried = false;
        loop {
            std::thread::sleep(WATCH);
            let Some(open) = open.upgrade() else { return };
            let open = ChatDatabase { open, ..Default::default() }.lock().clone();
            let Some((path, database)) = open else { continue };
            // Once: the check reads the whole database.
            if !tried && taking_over::backup_is_old(&path) {
                tried = true;
                match taking_over::delete_backup(&path) {
                    Ok(()) => eprintln!("[coc-server] chat database: deleted its old backup"),
                    Err(error) => eprintln!("[coc-server] chat database: kept its backup: {error}"),
                }
            }
            let left = behind(&database, "PASSIVE");
            match (&left, stuck) {
                (Some(left), false) => eprintln!("[coc-server] chat database: {left}"),
                (None, true) => eprintln!("[coc-server] chat database: checkpoints caught up"),
                _ => {}
            }
            stuck = left.is_some();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_and_upgrades_once_per_data_directory() {
        let directory = tempfile::tempdir().unwrap();
        let data_dir = directory.path().to_str().unwrap();
        let store = ChatDatabase::default();
        assert!(store.get().is_none());
        store.open(data_dir).unwrap();
        store.open(data_dir).unwrap();
        // What Node does next.
        let node = Database::open(directory.path().join(FILE), false).unwrap();
        schema::join(&node).unwrap();
        assert_eq!(store.open("/other").unwrap_err().code, ErrorCode::InvalidArgument);
    }

    #[test]
    fn refuses_a_database_too_old_to_upgrade_with_what_to_do() {
        let directory = tempfile::tempdir().unwrap();
        let old = Database::open(directory.path().join(FILE), false).unwrap();
        old.exec("PRAGMA user_version = 12").unwrap();
        let store = ChatDatabase::default();
        let error = store.open(directory.path().to_str().unwrap()).unwrap_err();
        assert!(error.message.contains("Start CoC v3.5.59 once"), "{}", error.message);
        assert!(store.get().is_none());
        assert_eq!(old.schema_version().unwrap(), 12);
    }
}
