//! Moves the sandbox of a project's thread to another server, with its chats
//! (core's `thread_moves`), behind the switch `features.moveThreads`.
//!
//! The project's server runs each move ([`Home`]). Both ends, also when one of
//! them is this server, only do what they are asked ([`Ask`]): this server
//! directly, another one with the peer request [`THREAD_MOVE`]. An ask that
//! takes long goes on by itself and is asked again until it is done, and every
//! ask can be repeated, so a lost answer or a restart of any server only means
//! that it is asked once more. The parcel travels as shared data
//! ([`THREAD_MOVE_PARCEL`]), by way of the project's server.
//!
//! A server does as asked only with sandboxes made for the one that asks.
//!
//! Chats in the middle of a turn are stopped, and told to continue once they
//! are on the target, or on the source when the move is given up (core's
//! `halts`). Messages that wait move too, and those that still reach the source
//! meanwhile are handed over before it closes.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use coc_api::v1::{
    CreateThreadMoveRequest, CreateThreadMoveResponse, DeleteThreadMoveRequest,
    DeleteThreadMoveResponse, ListThreadLocalFilesRequest, ListThreadLocalFilesResponse,
    ListThreadMovesRequest, ListThreadMovesResponse, ThreadLocalFile, ThreadMove, ThreadMoveState,
};
use coc_api_core::thread_move::{Event, Source, SourceCommand, Target, TargetCommand};
use coc_native_core::cli_sessions::default_session_state_dir;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use coc_native_core::sandboxes::engine::MovingRepo;
use coc_native_core::sandboxes::local_files::{fits, LocalFile};
use coc_native_core::processes::waiting_message::{waiting, Kind, Note};
use coc_native_core::sqlite::{Database, Error as SqliteError};
use coc_native_core::store::chat_move::chats_of;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::{edit_pending_messages, PendingMessageEdit};
use coc_native_core::thread_moves::halts::{self, Halts, Late};
use coc_native_core::thread_moves::parcel::{Homes, Side};
use coc_native_core::thread_moves::records::{Move, Moves, Phase, Place};
use coc_native_core::thread_moves::runner::{advance, Failed, Host};
use coc_native_core::thread_moves::sides::Sides;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{watch, Notify};
use uuid::Uuid;

use super::sandbox_first_chats::reason;
use super::sandbox_messages::text;
use super::sandbox_reads::Reads;
use super::sandbox_results::THREADS;
use super::sandbox_service::blocking;
use super::sandbox_thread_asks::{asked, ThreadStarts};
use super::sandbox_threads::{parse_link, LOCAL};
use super::sandbox_writes::{status_is, NotMade};
use super::{Answer, Code, ConnectError, Registry};
use crate::chat_database::ChatDatabase;
use crate::chat_delivery::ChatDelivery;
use crate::chat_timers::ChatTimers;
use crate::live_config::LiveConfig;
use crate::peer_links::PeerLinks;
use crate::remote_servers::RemoteServers;
use crate::rpc::{query_and_wait, send_event, Upstream};
use crate::running_work::{update, RunningWork};
use crate::sandboxes::{EngineHost, Sandboxes};

/// What one server asks another for a move: `{ move, ask }`; the answer is a [`Reply`].
pub const THREAD_MOVE: &str = "thread.move";
/// The parcel of a move, with `{ move, name }`.
pub const THREAD_MOVE_PARCEL: &str = "thread.move.parcel";
const SWITCH: &str = "moveThreads";
const LIST_LOCAL_FILES: &str = "coc.v1.SandboxService/ListThreadLocalFiles";
const CREATE: &str = "coc.v1.SandboxService/CreateThreadMove";
const LIST: &str = "coc.v1.SandboxService/ListThreadMoves";
const DELETE: &str = "coc.v1.SandboxService/DeleteThreadMove";
/// How long between two looks at the moves.
pub const EVERY: Duration = Duration::from_secs(2);
/// How long an ask is waited for before it is asked again.
const PATIENCE: Duration = Duration::from_secs(20);
const ASK_TIMEOUT: Duration = Duration::from_secs(60);
const AGAIN: Duration = Duration::from_millis(500);
/// How long a parcel may be on its way.
const ON_ITS_WAY: Duration = Duration::from_secs(30 * 60);
const NOT_OPEN: &str = "the chat database is not open yet";
const TURNED_OFF: &str = "Moving threads is turned off there";
const WORKING: &str = "Its chats are still working";
/// What a reply that was cut off shows.
const STOPPED: &str = "Stopped to move to another computer";
const OLDER: &str = "That computer runs an older CoC. Update it first";

type Done<T> = Result<T, Failed>;

fn for_now(error: impl std::fmt::Display) -> Failed {
    Failed::ForNow(error.to_string())
}

fn for_good(error: impl std::fmt::Display) -> Failed {
    Failed::ForGood(error.to_string())
}

/// What an end of a move is asked. Of the source, by its sandbox; the target
/// knows the one it made.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "do", rename_all = "kebab-case", rename_all_fields = "camelCase")]
enum Ask {
    /// The source's sandbox as it is stored.
    Look { sandbox: String },
    /// Its ignored files.
    LocalFiles { sandbox: String },
    /// Makes the sandbox of `body` (`CreateSandboxRequest` as JSON); its id.
    Make { body: String },
    /// Whether the sandbox is ready.
    Ready,
    /// Lets no chat start any more, and stops those that work.
    Hold { sandbox: String },
    Record { sandbox: String },
    Known { repos: Vec<MovingRepo> },
    /// Writes the parcel `name` and shares it with the server that asks.
    Pack {
        sandbox: String,
        name: String,
        repos: Vec<MovingRepo>,
        known: Vec<Vec<String>>,
        leave_out: Vec<String>,
    },
    /// Whether the parcel `name` is here.
    Arrived { name: String },
    Unpack { name: String },
    /// Has the chats go on here.
    Continue,
    /// The messages that came in after the parcel was made.
    Late { sandbox: String },
    /// Gives them to the chats here.
    Give { late: Vec<Late> },
    /// `given` are the messages that were given, by id.
    Close { sandbox: String, given: Vec<String> },
    Release { sandbox: String },
    Discard,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Reply {
    Done(Value),
    /// It is still at it.
    Working,
    /// Not now.
    Later(String),
    Refused(String),
}

/// `thread.move` and the meta of its parcel.
#[derive(Serialize, Deserialize)]
struct Request {
    r#move: String,
    ask: Ask,
}

#[derive(Serialize, Deserialize)]
struct Meta {
    r#move: String,
    name: String,
}

/// What this work needs of the process.
#[derive(Clone)]
pub struct Parts {
    pub chats: ChatDatabase,
    pub sandboxes: Sandboxes,
    pub starts: ThreadStarts,
    pub timers: ChatTimers,
    pub delivery: ChatDelivery,
    pub running_work: RunningWork,
    pub servers: RemoteServers,
    pub links: PeerLinks,
    pub settings: LiveConfig,
    pub homes: Homes,
    /// [`EVERY`], but in tests.
    pub every: Duration,
}

struct Inner {
    parts: Parts,
    reads: OnceLock<Reads>,
    /// The asks being done, by move and ask.
    jobs: Mutex<HashMap<String, watch::Receiver<Option<Reply>>>>,
    /// One ask of a move at a time.
    lanes: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// The moves being carried forward.
    carried: Mutex<HashSet<String>>,
    changed: Notify,
}

#[derive(Clone)]
pub struct ThreadMoves(Arc<Inner>);

/// What the dashboard shows and does, of `SandboxService`.
pub(super) fn register(registry: &mut Registry, moves: &ThreadMoves) {
    let of = moves.clone();
    registry.register_unary(LIST_LOCAL_FILES, move |request: ListThreadLocalFilesRequest| {
        let of = of.clone();
        async move {
            let files = of.local_files(&request.project_id, &request.thread_id).await;
            let (_, files) = files.map_err(refused)?;
            let file = |file: LocalFile| ThreadLocalFile {
                too_big: file.too_big(),
                size_bytes: file.size as i64,
                path: file.path,
            };
            Ok(ListThreadLocalFilesResponse { files: files.into_iter().map(file).collect() })
        }
    });
    let of = moves.clone();
    registry.register_unary(CREATE, move |request: CreateThreadMoveRequest| {
        let of = of.clone();
        async move {
            let CreateThreadMoveRequest { project_id, thread_id, server_id, leave_out } = request;
            let begun = of.begin(&project_id, &thread_id, &server_id, leave_out).await;
            Ok(CreateThreadMoveResponse { r#move: message(begun.map_err(refused)?) })
        }
    });
    let of = moves.clone();
    registry.register_unary(LIST, move |request: ListThreadMovesRequest| {
        let of = of.clone();
        async move {
            let known = of.list(&request.project_id).await.map_err(refused)?;
            let moves = known.into_iter().filter_map(message).collect();
            Ok(ListThreadMovesResponse { moves, enabled: of.0.parts.settings.feature(SWITCH) })
        }
    });
    let of = moves.clone();
    registry.register_unary(DELETE, move |request: DeleteThreadMoveRequest| {
        let of = of.clone();
        async move {
            let DeleteThreadMoveRequest { project_id, id } = request;
            let gone = of.forget_finished(&project_id, &id).await.map_err(refused)?;
            if !gone && !of.cancel(&project_id, &id).await.map_err(refused)? {
                return Err(refused("The thread runs on the other computer already".into()));
            }
            Ok(DeleteThreadMoveResponse {})
        }
    });
}

fn refused(error: String) -> Answer {
    ConnectError::new(Code::FailedPrecondition, error).into()
}

/// A move under way or given up; those that are done, or that the user
/// cancelled, need nobody.
fn message(known: Move) -> Option<ThreadMove> {
    let state = match known.phase {
        Phase::Preparing => ThreadMoveState::Preparing,
        Phase::Pausing | Phase::Copying => ThreadMoveState::Copying,
        Phase::Continuing | Phase::Closing => ThreadMoveState::Finishing,
        Phase::GoingBack => ThreadMoveState::Cancelling,
        Phase::Cancelled if known.gave_up.is_some() => ThreadMoveState::Failed,
        Phase::Cancelled | Phase::Moved => return None,
    };
    Some(ThreadMove {
        sandbox_id: known.at().sandbox.clone(),
        server_id: known.to.server.unwrap_or_else(|| LOCAL.to_owned()),
        error: known.gave_up.or(known.failing.map(|failing| failing.error)).unwrap_or_default(),
        id: known.id,
        state: state.into(),
    })
}

/// The providers' session folders of this process's user.
pub fn homes() -> Homes {
    let var = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
    let home = std::env::home_dir().unwrap_or_default();
    let claude = var("CLAUDE_CONFIG_DIR").map_or_else(|| home.join(".claude"), PathBuf::from);
    let codex = var("COC_CODEX_SESSIONS_DIR")
        .map_or_else(|| home.join(".codex").join("sessions"), PathBuf::from);
    let copilot =
        default_session_state_dir(var("COPILOT_HOME").as_deref(), &home.to_string_lossy());
    Homes { claude: claude.join("projects"), codex, copilot: copilot.into() }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn why(failed: Failed) -> String {
    match failed {
        Failed::ForNow(error) | Failed::ForGood(error) => error,
    }
}

/// Whether `name` can't lead out of the folder it is used in.
fn plain(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn read<T: DeserializeOwned>(answer: Value) -> Done<T> {
    serde_json::from_value(answer).map_err(for_good)
}

fn written(value: impl Serialize) -> Done<Value> {
    serde_json::to_value(value).map_err(for_good)
}

impl ThreadMoves {
    pub fn new(parts: Parts) -> Self {
        Self(Arc::new(Inner {
            parts,
            reads: OnceLock::new(),
            jobs: Mutex::default(),
            lanes: Mutex::default(),
            carried: Mutex::default(),
            changed: Notify::new(),
        }))
    }

    /// Carries the moves of this server's projects forward, also those left by
    /// a stop. Those that began go on when the switch is turned off.
    pub async fn start(self, node: Upstream) {
        let parts = &self.0.parts;
        let reads = Reads::new(parts.chats.clone(), node, Some(parts.sandboxes.clone()));
        let _ = self.0.reads.set(reads);
        let mut known = Vec::new();
        loop {
            if parts.sandboxes.opened().is_some() {
                let errors = self.look().await.err().into_iter().collect::<Vec<_>>();
                for error in errors.iter().filter(|error| !known.contains(*error)) {
                    eprintln!("[coc-server] moving threads: {error}");
                }
                known = errors;
            }
            let _ = tokio::time::timeout(parts.every, self.0.changed.notified()).await;
        }
    }

    async fn look(&self) -> Result<(), String> {
        let moves = self.moves()?;
        let open = blocking(move || {
            let mut open = Vec::new();
            for project in moves.projects()? {
                let of = moves.list(&project)?.into_iter();
                let of = of.filter(|known| !known.phase.finished());
                open.extend(of.map(|known| (project.clone(), known)));
            }
            Ok(open)
        });
        for (project, what) in open.await? {
            if !lock(&self.0.carried).insert(what.id.clone()) {
                continue;
            }
            let moves = self.clone();
            tokio::spawn(async move {
                let id = what.id.clone();
                let home = Home { moves: moves.clone(), project };
                if let Err(error) = advance(what, &home).await {
                    eprintln!("[coc-server] the move {id} was not carried on: {error}");
                }
                lock(&moves.0.carried).remove(&id);
            });
        }
        Ok(())
    }

    // ------------------------------------------------------------------
    // What the user does
    // ------------------------------------------------------------------

    /// Begins to move the thread's sandbox to `server`, with all its chats.
    /// `leave_out` names the ignored files that stay.
    pub async fn begin(
        &self,
        project: &str,
        thread: &str,
        server: &str,
        leave_out: Vec<String>,
    ) -> Result<Move, String> {
        let (from, files) = self.local_files(project, thread).await?;
        if !fits(files.iter().filter(|file| !leave_out.contains(&file.path))) {
            return Err("The local files are too big to move. Leave some out".into());
        }
        let to = self.place(server, String::new())?;
        let (moves, project) = (self.moves()?, project.to_owned());
        let id = format!("mv{}", Uuid::new_v4().simple());
        let begun = blocking(move || {
            moves.start(&project, &id, from, to, leave_out, now_millis())
        });
        let begun = begun.await?;
        self.0.changed.notify_one();
        Ok(begun)
    }

    /// Where the thread is, and the ignored files there.
    pub async fn local_files(
        &self,
        project: &str,
        thread: &str,
    ) -> Result<(Place, Vec<LocalFile>), String> {
        if !self.0.parts.settings.feature(SWITCH) {
            return Err("Moving threads is turned off on this server".into());
        }
        let link = self.reads()?.named_thread(project, thread).await.map_err(reason)?;
        if link == Js::Undef {
            return Err(format!("This project has no thread {thread} in a sandbox"));
        }
        let sandbox = text(&link.prop("sandboxId"));
        if link.prop("state") != Js::str("started") || sandbox.is_empty() {
            return Err("The thread has not started yet".into());
        }
        let place = self.place(&text(&link.prop("serverId")), sandbox)?;
        let id = Uuid::new_v4().simple().to_string();
        let ask = Ask::LocalFiles { sandbox: place.sandbox.clone() };
        let (request, since) = (Request { r#move: id, ask }, Instant::now());
        loop {
            let error = match self.ask(&place, &request).await {
                Ok(Reply::Done(files)) => return Ok((place, read(files).map_err(why)?)),
                Ok(Reply::Working) => "That computer takes too long to answer".to_owned(),
                Ok(Reply::Later(error)) | Err(Failed::ForNow(error)) => error,
                Ok(Reply::Refused(error)) | Err(Failed::ForGood(error)) => return Err(error),
            };
            if since.elapsed() > PATIENCE {
                return Err(error);
            }
            tokio::time::sleep(AGAIN).await;
        }
    }

    /// Forgets a finished move.
    pub async fn forget_finished(&self, project: &str, id: &str) -> Result<bool, String> {
        let (moves, project, id) = (self.moves()?, project.to_owned(), id.to_owned());
        blocking(move || moves.forget(&project, &id)).await
    }

    /// Gives the move up; false when its chats run on the other server by now.
    pub async fn cancel(&self, project: &str, id: &str) -> Result<bool, String> {
        let (moves, project, id) = (self.moves()?, project.to_owned(), id.to_owned());
        let given_up = blocking(move || moves.cancel(&project, &id, now_millis())).await?;
        self.0.changed.notify_one();
        Ok(given_up.is_some())
    }

    pub async fn list(&self, project: &str) -> Result<Vec<Move>, String> {
        let (moves, project) = (self.moves()?, project.to_owned());
        blocking(move || moves.list(&project)).await
    }

    fn place(&self, server: &str, sandbox: String) -> Result<Place, String> {
        if server == LOCAL {
            return Ok(Place { server: None, identity: String::new(), sandbox });
        }
        let known = self.0.parts.servers.with_connection(server);
        let known = known.ok_or("That server is not registered any more")?;
        let identity = text(&known.prop("serverIdentity"));
        if identity.is_empty() || !known.prop("effectiveUrl").truthy() {
            return Err(format!("{} is offline", text(&known.prop("label"))));
        }
        Ok(Place { server: Some(server.to_owned()), identity, sandbox })
    }

    // ------------------------------------------------------------------
    // What the ends are asked
    // ------------------------------------------------------------------

    /// [`THREAD_MOVE`] from the server `from`.
    pub async fn receive(&self, from: &str, payload: &str) -> Result<Option<String>, String> {
        let Request { r#move: of, ask } =
            serde_json::from_str(payload).map_err(|error| error.to_string())?;
        let reply = self.asked(Some(from), &of, ask).await;
        serde_json::to_string(&reply).map(Some).map_err(|error| error.to_string())
    }

    /// [`THREAD_MOVE_PARCEL`] from the server `from`; its file is let go after this.
    pub async fn receive_parcel(&self, from: &str, payload: &str) -> Result<(), String> {
        #[derive(Deserialize)]
        struct Shared {
            meta: Meta,
            path: PathBuf,
        }
        let Shared { meta, path } =
            serde_json::from_str(payload).map_err(|error| error.to_string())?;
        let to = self.parcel(&meta.r#move, &meta.name).map_err(why)?;
        let (sides, from) = (self.sides()?, from.to_owned());
        blocking(move || {
            if !sides.expects_parcel(&meta.r#move, &from)? {
                eprintln!("[coc-server] a parcel nobody asked for was dropped");
                return Ok(());
            }
            let folder = to.parent().ok_or("no folder")?;
            std::fs::create_dir_all(folder).map_err(|error| error.to_string())?;
            // Named only once it is whole.
            let part = to.with_extension("part");
            let moved = std::fs::rename(&path, &part);
            moved.or_else(|_| std::fs::copy(&path, &part).map(drop))
                .and_then(|()| std::fs::rename(&part, &to))
                .map_err(|error| error.to_string())
        })
        .await
    }

    /// Has the server of `place` do what `request` asks.
    async fn ask(&self, place: &Place, request: &Request) -> Done<Reply> {
        let payload = serde_json::to_string(request).map_err(for_good)?;
        if place.server.is_none() {
            let Request { r#move: of, ask } = serde_json::from_str(&payload).map_err(for_good)?;
            return Ok(self.asked(None, &of, ask).await);
        }
        let links = &self.0.parts.links;
        match links.request(&place.identity, THREAD_MOVE, &payload, ASK_TIMEOUT).await {
            Ok(Some(answer)) => serde_json::from_str(&answer).map_err(for_good),
            Ok(None) => Err(for_good(OLDER)),
            Err(error) if error.contains("no event channel") => Err(for_good(OLDER)),
            Err(error) => Err(Failed::ForNow(error)),
        }
    }

    /// Does `ask`, or says that it is still at it. It goes on when whoever
    /// asked has gone.
    async fn asked(&self, from: Option<&str>, of: &str, ask: Ask) -> Reply {
        let Ok(key) = serde_json::to_string(&(of, &ask)) else {
            return Reply::Refused("the ask is not JSON".into());
        };
        let mut job = {
            let mut jobs = lock(&self.0.jobs);
            jobs.entry(key.clone())
                .or_insert_with(|| {
                    let (done, job) = watch::channel(None);
                    let (moves, of) = (self.clone(), of.to_owned());
                    let from = from.map(str::to_owned);
                    tokio::spawn(async move {
                        let lane = Arc::clone(lock(&moves.0.lanes).entry(of.clone()).or_default());
                        let _lane = lane.lock().await;
                        let reply = match moves.carry_out(from.as_deref(), &of, ask).await {
                            Ok(done) => Reply::Done(done),
                            Err(Failed::ForNow(error)) => Reply::Later(error),
                            Err(Failed::ForGood(error)) => Reply::Refused(error),
                        };
                        let _ = done.send(Some(reply));
                    });
                    job
                })
                .clone()
        };
        let reply = match tokio::time::timeout(PATIENCE, job.wait_for(Option::is_some)).await {
            Err(_) => return Reply::Working,
            Ok(Ok(reply)) => reply.clone(),
            Ok(Err(_)) => None,
        };
        lock(&self.0.jobs).remove(&key);
        reply.unwrap_or_else(|| Reply::Later("it was interrupted".into()))
    }

    async fn carry_out(&self, from: Option<&str>, of: &str, ask: Ask) -> Done<Value> {
        if !plain(of) {
            return Err(for_good("a move needs an id"));
        }
        let on = self.0.parts.settings.feature(SWITCH);
        match ask {
            Ask::Make { .. } | Ask::Hold { .. } if !on => Err(for_good(TURNED_OFF)),
            Ask::Look { sandbox } => {
                let record = self.record(from, &sandbox).await?;
                Ok(json!({ "record": record.stringify() }))
            }
            Ask::LocalFiles { sandbox } => {
                self.record(from, &sandbox).await?;
                let files = self.side()?.engine.local_files(&sandbox).await;
                written(files.map_err(|error| for_now(error.message))?)
            }
            Ask::Make { body } => self.make(from, of, &body).await,
            Ask::Ready => {
                let record = self.record(from, &self.target(of).await?).await?;
                if status_is(&record, "failed") {
                    let why = text(&record.prop("error"));
                    return Err(for_good(format!("Its sandbox could not be made there: {why}")));
                }
                Ok(json!(status_is(&record, "ready")))
            }
            Ask::Hold { sandbox } => self.hold(from, of, &sandbox).await,
            Ask::Record { sandbox } => {
                self.held(from, of, &sandbox).await?;
                written(self.side()?.record(&sandbox, of).await.map_err(for_now)?)
            }
            Ask::Known { repos } => {
                let sandbox = self.target(of).await?;
                self.record(from, &sandbox).await?;
                let engine = self.side()?.engine;
                let known = engine.known_commits(&sandbox, &repos).await;
                written(known.map_err(|error| for_now(error.message))?)
            }
            Ask::Pack { sandbox, name, repos, known, leave_out } => {
                let file = self.parcel(of, &name)?;
                self.held(from, of, &sandbox).await?;
                if !file.exists() {
                    let folder = file.parent().unwrap_or(&file).to_owned();
                    std::fs::create_dir_all(folder).map_err(for_now)?;
                    let part = file.with_extension("part");
                    let side = self.side()?;
                    let packed = side.pack(&sandbox, of, repos, &known, &leave_out, &part).await;
                    packed.map_err(for_now)?;
                    // Nothing ran meanwhile.
                    self.held(from, of, &sandbox).await?;
                    std::fs::rename(part, &file).map_err(for_now)?;
                }
                if let Some(from) = from {
                    self.share(from, of, name, &file).await?;
                }
                Ok(Value::Null)
            }
            Ask::Arrived { name } => Ok(json!(self.parcel(of, &name)?.exists())),
            Ask::Unpack { name } => {
                let (file, sandbox) = (self.parcel(of, &name)?, self.target(of).await?);
                self.record(from, &sandbox).await?;
                self.side()?.unpack(&sandbox, of, &file).await.map_err(for_now)?;
                match self.target_does(of, TargetCommand::Take).await? {
                    Target::Ready | Target::Running => Ok(Value::Null),
                    _ => Err(for_good("The move was given up")),
                }
            }
            Ask::Continue => self.go_on(from, of).await,
            Ask::Late { sandbox } => {
                self.record(from, &sandbox).await?;
                let state = self.sides().and_then(|sides| sides.source_state(of));
                match state.map_err(for_now)? {
                    Source::Closed => written(Vec::<Late>::new()),
                    _ => written(self.late(of, &sandbox).await?),
                }
            }
            Ask::Give { late } => {
                self.record(from, &self.target(of).await?).await?;
                let node = &self.reads().map_err(for_now)?.node;
                for Late { chat, messages } in late {
                    let messages = messages.iter().filter_map(|text| Js::parse(&text.to_string()));
                    let messages = messages.collect();
                    let given = self.0.parts.delivery.take_over(node, &chat, messages).await;
                    given.map_err(for_now)?;
                }
                Ok(Value::Null)
            }
            Ask::Close { sandbox, given } => self.close(from, of, &sandbox, &given).await,
            Ask::Release { sandbox } => {
                self.record(from, &sandbox).await?;
                match self.source_does(of, &sandbox, SourceCommand::Release).await? {
                    Source::Closed => return Err(for_good("The thread has moved")),
                    _ => self.go_on_with(&sandbox, of, false).await?,
                }
                self.forget(&sandbox, of).await?;
                Ok(Value::Null)
            }
            Ask::Discard => self.discard(from, of).await,
        }
    }

    /// The sandbox's record; a server hears only of those made for it.
    async fn record(&self, from: Option<&str>, sandbox: &str) -> Done<Js> {
        let record = self.reads().map_err(for_now)?.record(sandbox).await;
        let record = record.map_err(|answer| for_now(reason(answer)))?;
        let theirs = |from: &str| record.prop("origin").prop("server") == Js::str(from);
        match record != Js::Undef && from.is_none_or(theirs) {
            true => Ok(record),
            false => Err(for_good("The sandbox is gone")),
        }
    }

    async fn make(&self, from: Option<&str>, of: &str, body: &str) -> Done<Value> {
        let sides = self.sides().map_err(for_now)?;
        match sides.target(of).map_err(for_now)? {
            Some(known) if matches!(known.state, Target::Dropped) => {
                return Err(for_good("The move was given up"))
            }
            Some(known) => return Ok(json!(known.sandbox)),
            None => {}
        }
        let mut body = Js::parse(body).ok_or_else(|| for_good("malformed ask"))?;
        body.set("requestId", Js::str(of));
        // Made for the server that asks, whatever it says; its own project
        // brings its own files.
        let copy = match from {
            Some(from) => {
                let mut origin = body.prop("origin");
                origin.set("server", Js::str(from));
                body.set("origin", origin);
                None
            }
            None => Some(Js::Arr(vec![])),
        };
        let asked = asked(&body, copy).map_err(|answer| for_good(reason(answer)))?;
        let made = self.reads().map_err(for_now)?.make(asked, None).await;
        let made = made.map_err(|NotMade { answer, status }| match status {
            Some(_) => for_good(reason(answer)),
            None => for_now(reason(answer)),
        })?;
        let sandbox = text(&made.prop("id"));
        sides.made(of, &sandbox).map_err(for_now)?;
        if let Some(from) = from {
            sides.expect_parcel(of, from).map_err(for_now)?;
        }
        Ok(json!(sandbox))
    }

    async fn hold(&self, from: Option<&str>, of: &str, sandbox: &str) -> Done<Value> {
        self.record(from, sandbox).await?;
        let sides = self.sides().map_err(for_now)?;
        if !matches!(sides.source_state(of).map_err(for_now)?, Source::Held) {
            self.unhindered(sandbox).await?;
            let held = self.source_does(of, sandbox, SourceCommand::Hold).await?;
            if !matches!(held, Source::Held) {
                return Err(for_good("The move was given up"));
            }
            // From here on nothing starts, but something may just have.
            if let Err(error) = self.unhindered(sandbox).await {
                sides.not_held(of).map_err(for_now)?;
                return Err(error);
            }
        }
        self.halt(of, sandbox).await?;
        Ok(Value::Null)
    }

    /// An error unless the sandbox is held; nothing works in it then.
    async fn held(&self, from: Option<&str>, of: &str, sandbox: &str) -> Done<()> {
        self.record(from, sandbox).await?;
        let state = self.sides().and_then(|sides| sides.source_state(of)).map_err(for_now)?;
        if !matches!(state, Source::Held) {
            return Err(for_good("The thread's chats are not held"));
        }
        self.halt(of, sandbox).await
    }

    /// An error while something in the sandbox can neither move nor be stopped.
    async fn unhindered(&self, sandbox: &str) -> Done<()> {
        let hinders =
            self.on_chats(sandbox, halts::hinders);
        hinders.await?.map_or(Ok(()), |why| Err(for_now(why)))
    }

    /// Stops what works in the held sandbox, once it is noted what that is, and
    /// lets go of its chats' AI sessions.
    async fn halt(&self, of: &str, sandbox: &str) -> Done<()> {
        let of = of.to_owned();
        let stop = self.on_chats(sandbox, move |database, workspace| {
            Halts::new(database.clone())?.note(workspace, &of)
        });
        for chat in stop.await? {
            self.0.parts.running_work.halt(&chat, STOPPED).await.map_err(for_now)?;
        }
        if self.on_chats(sandbox, halts::runs).await? {
            return Err(for_now(WORKING));
        }
        self.leave_sessions(sandbox).await
    }

    /// Ends the AI processes kept ready for the chats' next turns. They have
    /// the sessions in memory: one that is still up when the thread comes back
    /// would go on from there, without what was said elsewhere.
    async fn leave_sessions(&self, sandbox: &str) -> Done<()> {
        let chats = self.on_chats(sandbox, |database, workspace| {
            chats_of(database, workspace).map_err(|error| error.to_string())
        });
        let node = &self.reads().map_err(for_now)?.node;
        for chat in chats.await? {
            // Stopped, but its AI process has not ended yet.
            if self.0.parts.running_work.works_for(&chat) {
                return Err(for_now(WORKING));
            }
            let close = json!({ "chatId": chat, "action": "close" });
            let closed = query_and_wait(node, "project-chat", &close).await.map_err(for_now)?;
            if let Some(why) = closed["failed"].as_str() {
                return Err(for_now(why));
            }
        }
        Ok(())
    }

    async fn late(&self, of: &str, sandbox: &str) -> Done<Vec<Late>> {
        let of = of.to_owned();
        let late = self.on_chats(sandbox, move |database, workspace| {
            Halts::new(database.clone())?.late(workspace, &of)
        });
        late.await
    }

    /// Runs `work` with the chat database and the sandbox's workspace.
    async fn on_chats<T: Send + 'static>(
        &self,
        sandbox: &str,
        work: impl FnOnce(&Database, &str) -> Result<T, String> + Send + 'static,
    ) -> Done<T> {
        let database = self.0.parts.chats.get().ok_or_else(|| for_now(NOT_OPEN))?;
        let workspace = workspace_of(sandbox);
        blocking(move || work(&database, &workspace)).await.map_err(for_now)
    }

    /// Has the chats go on that the move cut off or that have messages waiting:
    /// here, where they moved to, or where they stayed.
    async fn go_on_with(&self, sandbox: &str, of: &str, moved: bool) -> Done<()> {
        let id = of.to_owned();
        let chats = self.on_chats(sandbox, move |database, workspace| {
            Halts::new(database.clone())?.chats(workspace, &id)
        });
        let node = &self.reads().map_err(for_now)?.node;
        for chat in chats.await? {
            let (workspace, of) = (workspace_of(sandbox), of.to_owned());
            let messages = move |database: &Database, chat: &Js| {
                to_go_on(database, chat, &workspace, &of, moved)
            };
            let put = self.0.parts.delivery.put_back(node, &chat, messages).await;
            put.map_err(for_now)?;
        }
        Ok(())
    }

    async fn go_on(&self, from: Option<&str>, of: &str) -> Done<Value> {
        let sandbox = self.target(of).await?;
        self.record(from, &sandbox).await?;
        if !matches!(self.target_does(of, TargetCommand::Continue).await?, Target::Running) {
            return Err(for_good("The thread is not here"));
        }
        let chats = self.side()?.adopt(&sandbox, of).await.map_err(for_now)?;
        self.go_on_with(&sandbox, of, true).await?;
        let workspace = workspace_of(&sandbox);
        self.0.parts.timers.arm_workspace(&workspace).await.map_err(for_now)?;
        let node = &self.reads().map_err(for_now)?.node;
        for chat in chats {
            let changed = json!({ "chatId": chat, "change": "updated" });
            send_event(node, "chat-changed", &changed).await;
        }
        self.forget(&sandbox, of).await?;
        Ok(Value::Null)
    }

    /// Puts the source away, with the files that were left out.
    async fn close(
        &self,
        from: Option<&str>,
        of: &str,
        sandbox: &str,
        given: &[String],
    ) -> Done<Value> {
        self.record(from, sandbox).await?;
        let state = self.sides().and_then(|sides| sides.source_state(of)).map_err(for_now)?;
        if !matches!(state, Source::Closed)
            && ids_of(&self.late(of, sandbox).await?).any(|id| !given.contains(&id))
        {
            return Err(for_now("A message just came in on the old computer"));
        }
        if !matches!(
            self.source_does(of, sandbox, SourceCommand::Close).await?,
            Source::Closed
        ) {
            return Err(for_good("The thread's chats are not held"));
        }
        // Its chats end: all that waits in them is on the target.
        let id = of.to_owned();
        let chats = self.on_chats(sandbox, move |database, workspace| {
            let halts = Halts::new(database.clone())?;
            halts.forget(workspace, &id)?;
            halts.end(workspace)
        });
        for chat in chats.await? {
            self.0.parts.running_work.drop_waiting(&chat).await.map_err(for_now)?;
        }
        let timers = &self.0.parts.timers;
        timers.cancel_workspace(&workspace_of(sandbox)).await.map_err(for_now)?;
        let closed = self.side()?.engine.close_moved(sandbox).await;
        let closed = closed.map_err(|error| for_now(error.message))?;
        let reads = self.reads().map_err(for_now)?;
        reads.resolve_chats(&closed).await.map_err(|answer| for_now(reason(answer)))?;
        self.forget(sandbox, of).await?;
        Ok(Value::Null)
    }

    async fn discard(&self, from: Option<&str>, of: &str) -> Done<Value> {
        let known = self.sides().and_then(|sides| sides.target(of)).map_err(for_now)?;
        if let Some(known) = known.filter(|known| !known.sandbox.is_empty()) {
            let record = self.record(from, &known.sandbox).await?;
            if matches!(self.target_does(of, TargetCommand::Drop).await?, Target::Running) {
                return Err(for_good("The thread has moved"));
            }
            if !status_is(&record, "removed") {
                let force = Js::obj(vec![("force", Js::Bool(true))]);
                let reads = self.reads().map_err(for_now)?;
                let gone = reads.change("release", &known.sandbox, vec![("options", force)]).await;
                gone.map_err(|answer| for_now(reason(answer)))?;
            }
            self.forget(&known.sandbox, of).await?;
        } else {
            self.target_does(of, TargetCommand::Drop).await?;
        }
        Ok(Value::Null)
    }

    /// Lets go of what the move kept here.
    async fn forget(&self, sandbox: &str, of: &str) -> Done<()> {
        self.side()?.forget(sandbox, of).await.map_err(for_now)?;
        let id = of.to_owned();
        let halts = self.on_chats(sandbox, move |database, workspace| {
            Halts::new(database.clone())?.forget(workspace, &id)
        });
        halts.await?;
        let folder = self.parcels(of).map_err(for_now)?;
        match std::fs::remove_dir_all(folder) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(for_now(error)),
            _ => Ok(()),
        }
    }

    async fn share(&self, to: &str, of: &str, name: String, file: &Path) -> Done<()> {
        let meta = serde_json::to_string(&Meta { r#move: of.to_owned(), name }).map_err(for_good)?;
        let file = file.to_string_lossy();
        let shared = self.0.parts.links.share(to, &file, THREAD_MOVE_PARCEL, &meta);
        shared.await.map(drop).map_err(for_now)
    }

    // ------------------------------------------------------------------
    // What is stored here
    // ------------------------------------------------------------------

    fn reads(&self) -> Result<&Reads, String> {
        self.0.reads.get().ok_or_else(|| "this server is still starting".to_owned())
    }

    fn moves(&self) -> Result<Moves, String> {
        Moves::new(self.0.parts.chats.get().ok_or(NOT_OPEN)?)
    }

    fn sides(&self) -> Result<Sides, String> {
        Sides::new(self.0.parts.chats.get().ok_or(NOT_OPEN)?)
    }

    fn side(&self) -> Done<Side<EngineHost>> {
        let opened = self.0.parts.sandboxes.opened();
        let (engine, _) = opened.ok_or_else(|| for_now("The sandboxes are still being opened"))?;
        let database = self.0.parts.chats.get().ok_or_else(|| for_now(NOT_OPEN))?;
        let work = self.work().map_err(for_now)?;
        Ok(Side { engine, database, homes: self.0.parts.homes.clone(), work })
    }

    fn work(&self) -> Result<PathBuf, String> {
        Ok(self.0.parts.chats.data_dir().ok_or(NOT_OPEN)?.join("thread-moves"))
    }

    /// Where the parcels of a move are, beside the folder [`Side`] works in.
    fn parcels(&self, of: &str) -> Result<PathBuf, String> {
        Ok(self.work()?.join("parcels").join(of))
    }

    fn parcel(&self, of: &str, name: &str) -> Done<PathBuf> {
        match plain(of) && plain(name) {
            true => Ok(self.parcels(of).map_err(for_now)?.join(format!("{name}.parcel"))),
            false => Err(for_good("a parcel needs a name")),
        }
    }

    /// The sandbox made here for the move.
    async fn target(&self, of: &str) -> Done<String> {
        let known = self.sides().and_then(|sides| sides.target(of)).map_err(for_now)?;
        let known = known.filter(|known| !matches!(known.state, Target::Dropped));
        known.map(|known| known.sandbox).ok_or_else(|| for_good("The move was given up"))
    }

    async fn target_does(&self, of: &str, command: TargetCommand) -> Done<Target> {
        let (sides, of) = (self.sides().map_err(for_now)?, of.to_owned());
        let after = blocking(move || sides.target_does(&of, &command)).await;
        after.map(|after| after.state).map_err(for_now)
    }

    async fn source_does(&self, of: &str, sandbox: &str, command: SourceCommand) -> Done<Source> {
        let (sides, of) = (self.sides().map_err(for_now)?, of.to_owned());
        let sandbox = sandbox.to_owned();
        blocking(move || sides.source(&of, &sandbox, &command)).await.map_err(for_now)
    }
}

fn workspace_of(sandbox: &str) -> String {
    format!("sandbox-{sandbox}")
}

fn ids_of(late: &[Late]) -> impl Iterator<Item = String> + '_ {
    let messages = late.iter().flat_map(|late| &late.messages);
    messages.filter_map(|message| message["id"].as_str().map(str::to_owned))
}

/// What `chat` has to hear now, once: that it was cut off, then what waited in
/// it, which nothing on this server has a task for when it `moved` here.
fn to_go_on(
    database: &Database,
    chat: &Js,
    workspace: &str,
    of: &str,
    moved: bool,
) -> Result<Vec<Js>, SqliteError> {
    let id = text(&chat.prop("id"));
    let halted = Halts::new(database.clone()).and_then(|halts| halts.take(workspace, of, &id));
    let Some(halted) = halted.map_err(SqliteError::InvalidArgument)? else { return Ok(vec![]) };
    let mut messages = Vec::new();
    if let Some(text) = halted.message(moved) {
        let kind = Kind::Chat { mode: None, effort: None };
        let receipt = format!("{of}-{id}");
        let note = Note { receipt: &receipt, text: &text, model: None, source: Js::Undef, kind };
        let mut message = waiting(chat, &note, &iso_from_millis(now_millis()));
        message.set("queuePriority", Js::str("high"));
        messages.push(message);
    }
    messages.extend(halted.queued.iter().filter_map(|message| Js::parse(&message.to_string())));
    if !messages.is_empty() {
        let fields =
            vec![("status", Js::str("queued")), ("endTime", Js::Undef), ("error", Js::Undef)];
        update(database, &id, fields)?;
    }
    if let (true, Js::Arr(pending)) = (moved, chat.prop("pendingMessages")) {
        // Behind the others.
        for message in pending {
            let gone = text(&message.prop("id"));
            edit_pending_messages(database, &id, PendingMessageEdit::Remove(&gone))?;
            messages.push(message);
        }
    }
    Ok(messages)
}

/// The project's server, which has both ends do their part.
struct Home {
    moves: ThreadMoves,
    project: String,
}

impl Home {
    /// Has the server of `place` do `ask`, however long it takes, unless the
    /// move goes another way meanwhile.
    async fn ask<T: DeserializeOwned>(&self, what: &Move, place: &Place, ask: Ask) -> Done<T> {
        let request = Request { r#move: what.id.clone(), ask };
        loop {
            match self.moves.ask(place, &request).await? {
                Reply::Done(done) => return read(done),
                Reply::Working => self.still(what).await?,
                Reply::Later(error) => return Err(Failed::ForNow(error)),
                Reply::Refused(error) => return Err(Failed::ForGood(error)),
            }
        }
    }

    /// An error when the move is not in the phase of `what` any more.
    async fn still(&self, what: &Move) -> Done<()> {
        let (moves, project) = (self.moves.moves().map_err(for_now)?, self.project.clone());
        let id = what.id.clone();
        let now = blocking(move || moves.get(&project, &id)).await.map_err(for_now)?;
        match now.is_some_and(|now| now.phase == what.phase) {
            true => Ok(()),
            false => Err(for_now("The move was given up")),
        }
    }

    /// Waits until the parcel is on the server of `place`.
    async fn arrived(&self, what: &Move, place: &Place, name: &str) -> Done<()> {
        let since = Instant::now();
        while since.elapsed() < ON_ITS_WAY {
            if self.ask(what, place, Ask::Arrived { name: name.to_owned() }).await? {
                return Ok(());
            }
            self.still(what).await?;
            tokio::time::sleep(AGAIN).await;
        }
        Err(for_now("The files did not arrive"))
    }

    /// What the target makes its sandbox of.
    async fn body(&self, what: &Move) -> Done<String> {
        let look = Ask::Look { sandbox: what.from.sandbox.clone() };
        let looked: Value = self.ask(what, &what.from, look).await?;
        let record = looked["record"].as_str().and_then(Js::parse);
        let record = record.ok_or_else(|| for_good("The sandbox can't be read"))?;
        if !status_is(&record, "ready") {
            return Err(for_good("The thread's sandbox is not open"));
        }
        let reads = self.moves.reads().map_err(for_now)?;
        let server = what.to.server.as_deref().unwrap_or(LOCAL);
        let body = reads.moved_body(&self.project, server, &record).await;
        let body = body.map_err(|answer| for_now(reason(answer)))?;
        body.stringify().ok_or_else(|| for_good("The ask is empty"))
    }

    /// The links of the threads in the source's sandbox point at the target's.
    async fn switch(&self, what: &Move) -> Result<Option<Move>, String> {
        let server = what.to.server.clone().unwrap_or_else(|| LOCAL.to_owned());
        let reads = self.moves.reads()?;
        let body = json!({ "serverId": server });
        let known = reads.ask_threads("sandbox-thread-host", body).await.map_err(reason)?;
        let host = known["host"].as_str().and_then(Js::parse).unwrap_or(Js::Undef);
        let database = self.moves.0.parts.chats.get().ok_or(NOT_OPEN)?;
        let (moves, project, id) = (self.moves.moves()?, self.project.clone(), what.id.clone());
        let switched = blocking(move || {
            let threads = Documents::new(database, THREADS).map_err(|error| error.to_string())?;
            let (mut moved, now) = (Vec::new(), now_millis());
            let stored = moves.store(&project, &id, Event::Copied, now, |stored| {
                let from = stored.from.server.as_deref().unwrap_or(LOCAL);
                let list = threads.list(&project).map_err(|error| error.to_string())?;
                for (thread, link) in list {
                    let link = parse_link(&thread, &link).map_err(|failure| failure.0)?;
                    if link.prop("serverId") != Js::str(from)
                        || link.prop("sandboxId") != Js::str(&*stored.from.sandbox)
                    {
                        continue;
                    }
                    let link = link.spread(vec![
                        ("serverId", Js::str(&*server)),
                        ("sandboxId", Js::str(&*stored.to.sandbox)),
                        ("workspaceId", Js::Str(workspace_of(&stored.to.sandbox))),
                        ("reports", host.prop("reports")),
                        ("firstChatOnHost", host.prop("firstChatOnHost")),
                        ("updatedAt", Js::Str(iso_from_millis(now))),
                    ]);
                    let link = link.stringify().unwrap_or_default();
                    let put = threads.put(&project, &thread, &link, now);
                    put.map_err(|error| error.to_string())?;
                    moved.push(thread);
                }
                // Forgotten meanwhile: there is nothing to go on with.
                match moved.is_empty() {
                    true => Err("The thread is gone".into()),
                    false => Ok(()),
                }
            })?;
            Ok((stored, moved))
        });
        let (stored, moved) = switched.await?;
        for thread in moved {
            self.moves.0.parts.starts.tell(&self.project, &thread).await?;
        }
        Ok(stored)
    }
}

impl Host for Home {
    async fn prepare(&self, what: &Move) -> Done<bool> {
        if what.to.sandbox.is_empty() {
            let body = self.body(what).await?;
            let sandbox: String = self.ask(what, &what.to, Ask::Make { body }).await?;
            let (moves, project) = (self.moves.moves().map_err(for_now)?, self.project.clone());
            let id = what.id.clone();
            let noted = blocking(move || moves.made(&project, &id, &sandbox, now_millis()));
            noted.await.map_err(for_now)?;
        }
        self.ask(what, &what.to, Ask::Ready).await
    }

    async fn pause(&self, what: &Move) -> Done<()> {
        self.ask(what, &what.from, Ask::Hold { sandbox: what.from.sandbox.clone() }).await
    }

    async fn copy(&self, what: &Move) -> Done<()> {
        let (sandbox, name) = (what.from.sandbox.clone(), Uuid::new_v4().simple().to_string());
        let record = Ask::Record { sandbox: sandbox.clone() };
        let repos: Vec<MovingRepo> = self.ask(what, &what.from, record).await?;
        let known = self.ask(what, &what.to, Ask::Known { repos: repos.clone() }).await?;
        if what.from.server.is_some() {
            let sides = self.moves.sides().map_err(for_now)?;
            sides.expect_parcel(&what.id, &what.from.identity).map_err(for_now)?;
        }
        let leave_out = what.leave_out.clone();
        let pack = Ask::Pack { sandbox, name: name.clone(), repos, known, leave_out };
        let _: Value = self.ask(what, &what.from, pack).await?;
        let here = Place { server: None, identity: String::new(), sandbox: String::new() };
        self.arrived(what, &here, &name).await?;
        if what.to.server.is_some() {
            let file = self.moves.parcel(&what.id, &name)?;
            self.moves.share(&what.to.identity, &what.id, name.clone(), &file).await?;
            self.arrived(what, &what.to, &name).await?;
        }
        self.ask(what, &what.to, Ask::Unpack { name }).await
    }

    async fn go_on(&self, what: &Move) -> Done<()> {
        self.ask(what, &what.to, Ask::Continue).await
    }

    async fn close(&self, what: &Move) -> Done<()> {
        let sandbox = what.from.sandbox.clone();
        let late = Ask::Late { sandbox: sandbox.clone() };
        let late: Vec<Late> = self.ask(what, &what.from, late).await?;
        let given = ids_of(&late).collect();
        if !late.is_empty() {
            let _: Value = self.ask(what, &what.to, Ask::Give { late }).await?;
        }
        self.ask(what, &what.from, Ask::Close { sandbox, given }).await
    }

    async fn release(&self, what: &Move) -> Done<()> {
        self.ask(what, &what.from, Ask::Release { sandbox: what.from.sandbox.clone() }).await
    }

    async fn discard(&self, what: &Move) -> Done<()> {
        self.ask(what, &what.to, Ask::Discard).await
    }

    fn now_ms(&self) -> i64 {
        now_millis()
    }

    async fn store(
        &self,
        what: &Move,
        event: Event,
        gave_up: Option<String>,
    ) -> Result<Option<Move>, String> {
        if matches!(event, Event::Copied) {
            return self.switch(what).await;
        }
        let (moves, project, id) = (self.moves.moves()?, self.project.clone(), what.id.clone());
        let stored = blocking(move || {
            moves.store(&project, &id, event, now_millis(), |stored| {
                stored.gave_up = gave_up.or(stored.gave_up.take());
                Ok(())
            })
        });
        let stored = stored.await?;
        if let Some(stored) = stored.as_ref().filter(|stored| stored.phase.finished()) {
            // What passed through here between two other servers.
            if let Ok(folder) = self.moves.parcels(&stored.id) {
                let _ = std::fs::remove_dir_all(folder);
            }
        }
        Ok(stored)
    }

    async fn failed(&self, what: &Move, error: &str) -> Result<(), String> {
        let (moves, project, id) = (self.moves.moves()?, self.project.clone(), what.id.clone());
        let (phase, error): (Phase, _) = (what.phase, error.to_owned());
        blocking(move || moves.failed(&project, &id, phase, &error, now_millis())).await
    }
}
