//! The notes folders' automatic commits and My Work's copy on a Git remote,
//! when this front owns them (`COC_STORE_OWNER_NOTES_SYNC=server`, which needs
//! the settings and the agent catalog). For `node` they are coc's
//! `server/notes/git/` and `server/sync/`.
//!
//! - **Automatic commits**: one timer per repo whose `notesGit.autoCommit`
//!   preference is on. It stops while the notes are synced with or reset from
//!   their origin ([`NotesSync::sync`], [`NotesSync::reset`]) and starts again
//!   after, also when that failed.
//! - **The mirror**: `coc_native_core::notes_sync` copies My Work's notes to and
//!   from the remote of its `sync` preference, at the start and then regularly,
//!   less often while it fails. A model combines notes that changed on both
//!   sides; when it can't be asked, the texts are combined line by line, which
//!   the report of the sync says.
//!
//! Both start once the repos can be listed ([`NotesSync::start`]). Node says
//! when a repo's preferences changed (`notes_sync/changed`), and passes on what
//! its own clients ask. Without Node, this process hears of its own changes
//! (`own_answers`).

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;

use coc_base::logging::hostname;
use coc_base::store_owner::StoreId;
use coc_native_core::dreams::now_millis;
use coc_native_core::forge_git::repo::RepoGit;
use coc_native_core::forge_git::safe_directory;
use coc_native_core::forge_utils::js_trim;
use coc_native_core::notes_git::{
    with_notes_git, NotesGit, NotesGitError, NotesGitResult, SyncResult,
};
use coc_native_core::notes_sync::git::MirrorRunner;
use coc_native_core::notes_sync::reconcile::{read_reconcile_marker, read_resolution_marker};
use coc_native_core::notes_sync::run::{
    run_sync, AiAnswer, LogLevel, SyncHost, SyncJob, EARLIER_GIT_WAIT,
};
use coc_native_core::preferences::{
    read_repo_preferences, update_repo_preferences, ToolPolicy, Val,
};
use coc_native_core::providers::util::iso_from_millis;
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::transcripts::json::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::runtime::Handle;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::internal::{argument, ChannelError, ErrorCode, Registry};
use crate::rpc::{self, Upstream};
use crate::services::work_item_service::MY_WORK;
use crate::startup_retry;
use crate::transforms::Transforms;

/// `DEFAULT_AUTOCOMMIT_INTERVAL_MS`.
const COMMIT_EVERY_MS: f64 = 30.0 * 60.0 * 1000.0;
/// `DEFAULT_SYNC_INTERVAL_MINUTES`.
const SYNC_EVERY_MINUTES: f64 = 30.0;
/// `MAX_SYNC_BACKOFF_MINUTES`.
const SYNC_AT_LEAST_EVERY: Duration = Duration::from_secs(30 * 60);
/// How long a model may take to combine the two texts of a note.
const COMBINE_LIMIT: Duration = Duration::from_secs(10 * 60);
const START_WAIT: Duration = Duration::from_secs(2);

#[derive(Clone)]
pub struct NotesSync(Arc<Shared>);

struct Shared {
    models: Transforms,
    /// Set by the start; nothing runs before.
    place: OnceLock<Place>,
    started: OnceLock<()>,
    startup: watch::Sender<Startup>,
    starting: tokio::sync::Mutex<()>,
    /// Held while a sync of My Work's copy runs: one at a time.
    syncing: tokio::sync::Mutex<()>,
    commits: Mutex<Commits>,
    mirror: Mutex<Mirror>,
}

struct Place {
    node: Upstream,
    data_dir: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Startup {
    Starting,
    Ready,
    Stopped,
}

#[derive(Default)]
struct Commits {
    by_repo: HashMap<String, Timer>,
    armed: u64,
}

/// A repo's timer. Its task stops when it no longer finds its own `number`.
struct Timer {
    number: u64,
    interval_ms: f64,
    last: LastCommit,
}

/// What the last automatic commit did.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastCommit {
    pub committed_at: Option<String>,
    pub error: Option<String>,
}

struct Mirror {
    /// coc's `SyncStatus`.
    status: Map<String, Value>,
    remote: String,
    interval_minutes: f64,
    /// Of the timer that runs: an older one stops.
    timer: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Repos {
    data_dir: String,
    repos: Vec<Repo>,
}

#[derive(Deserialize)]
struct Repo {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Changed {
    repo_id: String,
    /// The `sync` preference was saved: sync again now.
    #[serde(default)]
    sync: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Run {
    repo_id: String,
    op: String,
}

impl Default for Mirror {
    fn default() -> Self {
        let status = json!({
            "enabled": false,
            "inProgress": false,
            "lastSyncTime": null,
            "lastError": null,
            "reconcileInProgress": false,
            "reconcileReport": null,
            "pushPending": false,
            "lastPushError": null,
            "lastResolution": null,
        });
        let Value::Object(status) = status else { unreachable!("an object") };
        Self { status, remote: String::new(), interval_minutes: 0.0, timer: 0 }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The preference `name` of a repo.
fn preference(data_dir: &str, repo: &str, name: &str) -> Value {
    let file = repo_data_path(data_dir, repo, "preferences.json");
    let preferences = read_repo_preferences(&file, &ToolPolicy::current());
    let text = preferences.get(name).and_then(Val::stringify);
    text.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
}

/// Whether the notes of `repo` are committed automatically, and how often.
pub fn commit_settings(data_dir: &str, repo: &str) -> (bool, f64) {
    let auto = &preference(data_dir, repo, "notesGit")["autoCommit"];
    (auto["enabled"] == true, auto["intervalMs"].as_f64().unwrap_or(COMMIT_EVERY_MS))
}

/// The folder of a repo's notes.
pub fn notes_dir(data_dir: &str, repo: &str) -> String {
    repo_data_path(data_dir, repo, "notes")
}

fn refused(message: &str) -> NotesGitError {
    NotesGitError { status: Some(400), message: message.to_owned() }
}

/// Run `job` on the notes repository of `repo`.
pub async fn on_notes<T: Send + 'static>(
    data_dir: &str,
    repo: &str,
    job: impl FnOnce(&mut NotesGit) -> NotesGitResult<T> + Send + 'static,
) -> NotesGitResult<T> {
    let done = with_notes_git(notes_dir(data_dir, repo), job).await;
    done.unwrap_or_else(|message| Err(NotesGitError { status: None, message }))
}

impl NotesSync {
    pub(crate) fn new(models: Transforms) -> Self {
        Self(Arc::new(Shared {
            models,
            place: OnceLock::new(),
            started: OnceLock::new(),
            startup: watch::channel(Startup::Starting).0,
            starting: tokio::sync::Mutex::new(()),
            syncing: tokio::sync::Mutex::new(()),
            commits: Mutex::default(),
            mirror: Mutex::default(),
        }))
    }

    /// The calls Node makes.
    pub fn register(&self, registry: &mut Registry) {
        let store = StoreId::NotesSync.as_str();
        let notes = self.clone();
        registry.register(store, "changed", move |body| {
            let (notes, changed) = (notes.clone(), argument::<Changed>(body));
            async move {
                let Changed { repo_id, sync } = changed?;
                notes.changed(&repo_id, sync).await;
                Ok(Value::Null)
            }
        });
        let notes = self.clone();
        registry.register(store, "last_commit", move |body| {
            let changed = argument::<Changed>(body);
            let last = changed.map(|changed| json!(notes.last_commit(&changed.repo_id)));
            async move { last }
        });
        let notes = self.clone();
        registry.register(store, "run", move |body| {
            let (notes, run) = (notes.clone(), argument::<Run>(body));
            async move {
                let Run { repo_id, op } = run?;
                let done = match op.as_str() {
                    "deinit" => notes.deinit(&repo_id).await.map(|()| Value::Null),
                    "sync" => notes.sync(&repo_id).await.map(|done| {
                        json!({
                            "branch": done.branch,
                            "committed": done.committed,
                            "pulled": done.pulled,
                            "pushed": done.pushed,
                        })
                    }),
                    "resetFromOrigin" => {
                        notes.reset(&repo_id).await.map(|branch| json!({ "branch": branch }))
                    }
                    _ => {
                        let message = format!("unknown notes operation: {op}");
                        return Err(ChannelError::new(ErrorCode::InvalidArgument, message));
                    }
                };
                Ok(match done {
                    Ok(done) => json!({ "done": done }),
                    Err(NotesGitError { status, message }) => {
                        json!({ "refused": { "status": status, "message": message } })
                    }
                })
            }
        });
        let notes = self.clone();
        registry.register(store, "mirror", move |_| {
            let status = notes.mirror();
            async move { Ok(status) }
        });
        let notes = self.clone();
        registry.register(store, "sync_mirror", move |_| {
            let notes = notes.clone();
            async move {
                let synced = notes.sync_mirror().await;
                synced.map_err(|error| ChannelError::new(ErrorCode::InvalidArgument, error))
            }
        });
    }

    /// Start the timers of the repos that want one, and the mirror.
    pub async fn start(self, node: Upstream, stop: CancellationToken) {
        if self.0.started.set(()).is_err() {
            return;
        }
        let Some(Repos { data_dir, repos }) =
            startup_retry::until_ready(&stop, "[notes] listing repos", || async {
                rpc::query_as(&node, "auto-pull-repos", &json!({})).await
            })
            .await
        else {
            self.0.startup.send_replace(Startup::Stopped);
            return;
        };
        let _starting = self.0.starting.lock().await;
        if stop.is_cancelled() {
            self.0.startup.send_replace(Startup::Stopped);
            return;
        }
        if self.0.place.set(Place { node, data_dir }).is_err() {
            return;
        }
        for repo in repos {
            self.arm(&repo.id);
        }
        self.start_mirror().await;
        self.0.startup.send_replace(Startup::Ready);
    }

    /// Go by a repo's preferences as they are now. `sync`: also its mirror's.
    pub async fn changed(&self, repo: &str, sync: bool) {
        if self.0.place.get().is_none() {
            return;
        }
        let during_start = *self.0.startup.borrow() != Startup::Ready;
        let _starting = self.0.starting.lock().await;
        self.arm(repo);
        if sync && repo == MY_WORK {
            let current = self.0.place.get().map(|place| mirror_settings(&place.data_dir));
            let already_started = {
                let mirror = lock(&self.0.mirror);
                current.is_some_and(|(remote, minutes)| {
                    mirror.remote == remote && mirror.interval_minutes == minutes
                })
            };
            if !during_start || !already_started {
                self.start_mirror().await;
            }
        }
    }

    async fn wait_until_ready(&self) -> Result<(), String> {
        let mut startup = self.0.startup.subscribe();
        let wait = async {
            loop {
                match *startup.borrow_and_update() {
                    Startup::Ready => return Ok(()),
                    Startup::Stopped => return Err("Notes sync stopped".to_owned()),
                    Startup::Starting => {}
                }
                startup.changed().await.map_err(|_| "Notes sync stopped".to_owned())?;
            }
        };
        tokio::time::timeout(START_WAIT, wait)
            .await
            .unwrap_or_else(|_| Err("Notes sync is still starting; try again shortly".to_owned()))
    }

    fn place(&self) -> NotesGitResult<&Place> {
        self.0.place.get().ok_or_else(|| NotesGitError {
            status: None,
            message: "the notes are not open yet".into(),
        })
    }

    // ── Automatic commits ───────────────────────────────────────────────────

    /// Set, keep or clear a repo's timer. An unchanged interval keeps it.
    fn arm(&self, repo: &str) {
        let Some(Place { data_dir, .. }) = self.0.place.get() else { return };
        let (on, interval_ms) = commit_settings(data_dir, repo);
        let mut commits = lock(&self.0.commits);
        if !on {
            commits.by_repo.remove(repo);
            return;
        }
        if commits.by_repo.get(repo).is_some_and(|timer| timer.interval_ms == interval_ms) {
            return;
        }
        commits.armed += 1;
        let number = commits.armed;
        let timer = Timer { number, interval_ms, last: LastCommit::default() };
        commits.by_repo.insert(repo.to_owned(), timer);
        tokio::spawn(self.clone().commit_regularly(repo.to_owned(), number, interval_ms));
    }

    async fn commit_regularly(self, repo: String, number: u64, interval_ms: f64) {
        let Some(Place { data_dir, .. }) = self.0.place.get() else { return };
        let pause = Duration::from_millis(interval_ms as u64);
        let is_mine = |timer: &&mut Timer| timer.number == number;
        loop {
            tokio::time::sleep(pause).await;
            if lock(&self.0.commits).by_repo.get_mut(&repo).filter(is_mine).is_none() {
                return;
            }
            let at = iso_from_millis(now_millis());
            let message = format!("auto: {at}");
            let done = on_notes(data_dir, &repo, move |git| git.commit(Some(&message), None)).await;
            let mut commits = lock(&self.0.commits);
            let Some(timer) = commits.by_repo.get_mut(&repo).filter(is_mine) else { return };
            timer.last.error = match done {
                Ok(done) => {
                    if done.committed {
                        timer.last.committed_at = Some(at);
                    }
                    None
                }
                Err(error) => Some(error.message),
            };
        }
    }

    pub fn last_commit(&self, repo: &str) -> LastCommit {
        let commits = lock(&self.0.commits);
        commits.by_repo.get(repo).map(|timer| timer.last.clone()).unwrap_or_default()
    }

    /// Stop tracking a repo's notes: no more commits, and no history.
    pub async fn deinit(&self, repo: &str) -> NotesGitResult<()> {
        let Place { data_dir, .. } = self.place()?;
        lock(&self.0.commits).by_repo.remove(repo);
        if commit_settings(data_dir, repo).0 {
            self.change_settings(repo, |notes| {
                notes.entry("enabled").or_insert(json!(false));
                notes.insert("autoCommit".into(), json!({ "enabled": false }));
            })
            .await?;
        }
        on_notes(data_dir, repo, |git| git.deinit()).await
    }

    /// Commit, take over what the origin has and push.
    pub async fn sync(&self, repo: &str) -> NotesGitResult<SyncResult> {
        self.wait_until_ready().await.map_err(|message| NotesGitError { status: None, message })?;
        let (data_dir, remote, branch) = self.origin(repo)?;
        self.paused(repo, on_notes(data_dir, repo, move |git| git.sync(&remote, Some(&branch))))
            .await
    }

    /// Replace the notes with a fresh clone of the origin; answers the branch.
    pub async fn reset(&self, repo: &str) -> NotesGitResult<String> {
        let (data_dir, remote, branch) = self.origin(repo)?;
        let reset = async {
            let job = move |git: &mut NotesGit| git.reset_from_origin(&remote, Some(&branch));
            let branch = on_notes(data_dir, repo, job).await?;
            // The notes folder is a clone with an origin now: keep tracking on.
            self.change_settings(repo, |notes| {
                notes.insert("enabled".into(), json!(true));
            })
            .await?;
            Ok(branch)
        };
        self.paused(repo, reset).await
    }

    /// The data directory, and the remote and branch of a repo's notes.
    fn origin(&self, repo: &str) -> NotesGitResult<(&str, String, String)> {
        let Place { data_dir, .. } = self.place()?;
        let settings = preference(data_dir, repo, "notesGit");
        let text = |key: &str| js_trim(settings[key].as_str().unwrap_or_default()).to_owned();
        let (remote, branch) = (text("remoteUrl"), text("branch"));
        if remote.is_empty() {
            return Err(refused("No notes origin remote URL is configured"));
        }
        Ok((data_dir, remote, if branch.is_empty() { "main".into() } else { branch }))
    }

    /// Do `work` with the repo's timer stopped.
    async fn paused<T>(&self, repo: &str, work: impl Future<Output = T>) -> T {
        lock(&self.0.commits).by_repo.remove(repo);
        let done = work.await;
        self.arm(repo);
        done
    }

    /// Change a repo's `notesGit` preference.
    async fn change_settings(
        &self,
        repo: &str,
        change: impl FnOnce(&mut Map<String, Value>),
    ) -> NotesGitResult<()> {
        let Place { node, data_dir } = self.place()?;
        let file = repo_data_path(data_dir, repo, "preferences.json");
        let saved = update_repo_preferences(&file, &ToolPolicy::current(), |preferences| {
            let text = preferences.get("notesGit").and_then(Val::stringify);
            let settings = text.and_then(|text| serde_json::from_str(&text).ok());
            let mut settings: Map<String, Value> = settings.unwrap_or_default();
            change(&mut settings);
            if let Some(settings) = Val::parse(&Value::Object(settings).to_string()) {
                preferences.set("notesGit", settings);
            }
        });
        saved.map_err(|message| NotesGitError { status: None, message })?;
        let event = json!({ "workspaceId": repo });
        rpc::send_event(node, "repo-preferences-changed", &event).await;
        Ok(())
    }

    // ── My Work's copy on a remote ──────────────────────────────────────────

    /// coc's `SyncStatus`.
    pub fn mirror(&self) -> Value {
        Value::Object(lock(&self.0.mirror).status.clone())
    }

    /// Sync now, and answer how it went. Refused without a remote.
    pub async fn sync_mirror(&self) -> Result<Value, String> {
        self.wait_until_ready().await?;
        let remote = self.0.place.get().map(|place| mirror_settings(&place.data_dir).0);
        let remote = remote.filter(|remote| !remote.is_empty());
        // One that already runs may have started before what is asked for
        // now: wait for it, then sync.
        let running = self.0.syncing.lock().await;
        self.sync_with(remote.ok_or("Sync is not configured")?, running).await;
        Ok(self.mirror())
    }

    /// Sync now and then regularly, or stop without a remote.
    async fn start_mirror(&self) {
        let Some(Place { data_dir, .. }) = self.0.place.get() else { return };
        let (remote, minutes) = mirror_settings(data_dir);
        let folder = mirror_dir(data_dir);
        let markers = tokio::task::spawn_blocking(move || {
            let merged = read_reconcile_marker(&folder).and_then(|marker| report_of(&marker));
            let resolved =
                read_resolution_marker(&folder).map(|report| value_of(&report.to_json()));
            (merged, resolved)
        });
        // What earlier syncs did: the only record of which notes they combined.
        let (merged, resolved) = markers.await.unwrap_or_default();
        let number = {
            let mut mirror = lock(&self.0.mirror);
            mirror.timer += 1;
            mirror.remote.clone_from(&remote);
            mirror.interval_minutes = minutes;
            mirror.status.insert("enabled".into(), json!(!remote.is_empty()));
            if remote.is_empty() {
                return;
            }
            mirror.status.insert("reconcileReport".into(), json!(merged));
            mirror.status.insert("lastResolution".into(), json!(resolved));
            mirror.timer
        };
        tokio::spawn(self.clone().sync_regularly(number, remote, minutes));
    }

    async fn sync_regularly(self, number: u64, remote: String, minutes: f64) {
        self.sync_unless_running(remote).await;
        let every = Duration::from_secs_f64((minutes * 60.0).max(1.0));
        let mut pause = every;
        loop {
            tokio::time::sleep(pause).await;
            let current = |mirror: &Mirror| mirror.timer == number;
            let remote = {
                let mirror = lock(&self.0.mirror);
                if !current(&mirror) {
                    return;
                }
                mirror.remote.clone()
            };
            self.sync_unless_running(remote).await;
            let mirror = lock(&self.0.mirror);
            if !current(&mirror) {
                return;
            }
            pause = next_pause(!mirror.status["lastError"].is_null(), pause, every);
        }
    }

    /// A regular sync: none when one already runs.
    async fn sync_unless_running(&self, remote: String) {
        let Ok(running) = self.0.syncing.try_lock() else {
            eprintln!("[sync] Sync already in progress, skipping");
            return;
        };
        self.sync_with(remote, running).await;
    }

    /// Run one sync, while `_running` keeps any other from starting. Its
    /// outcome is in the status.
    async fn sync_with(&self, remote: String, _running: tokio::sync::MutexGuard<'_, ()>) {
        let Some(Place { node, data_dir }) = self.0.place.get() else { return };
        let push_pending = lock(&self.0.mirror).status["pushPending"] == true;
        let folder = mirror_dir(data_dir);
        let root = folder.to_string_lossy().into_owned();
        let job = SyncJob {
            sync_repo_dir: folder.clone(),
            local_dir: notes_dir(data_dir, MY_WORK).into(),
            lock_path: folder.with_extension("lock"),
            git_remote: remote,
            hostname: hostname(),
            push_pending,
            earlier_git_wait: EARLIER_GIT_WAIT,
        };
        let safe = safe_directory::entry_for(&root).await;
        let mut host = Host { notes: self.clone(), node: node.clone(), runtime: Handle::current() };
        let done = tokio::task::spawn_blocking(move || {
            let repo = RepoGit::open(root, safe);
            run_sync(&mut MirrorRunner::new(&repo), &mut host, &job);
        });
        let done = done.await;
        let mut mirror = lock(&self.0.mirror);
        if let Err(error) = done {
            eprintln!("[sync] Sync failed: {error}");
            mirror.status.insert("lastError".into(), json!(error.to_string()));
            mirror.status.insert("inProgress".into(), json!(false));
            mirror.status.insert("reconcileInProgress".into(), json!(false));
        }
    }
}

/// The pause after a sync: the usual one, or twice the last one after a failure.
fn next_pause(failed: bool, last: Duration, every: Duration) -> Duration {
    if failed {
        (last.max(every) * 2).min(SYNC_AT_LEAST_EVERY)
    } else {
        every
    }
}

/// The remote of My Work's notes, empty without one, and the minutes between syncs.
fn mirror_settings(data_dir: &str) -> (String, f64) {
    let sync = preference(data_dir, MY_WORK, "sync");
    let remote = sync["gitRemote"].as_str().unwrap_or_default().to_owned();
    (remote, sync["intervalMinutes"].as_f64().unwrap_or(SYNC_EVERY_MINUTES))
}

fn mirror_dir(data_dir: &str) -> PathBuf {
    PathBuf::from(data_dir).join("sync").join(MY_WORK.replace('_', "-"))
}

fn value_of(json: &Json) -> Value {
    serde_json::from_str(&json.stringify()).unwrap_or_default()
}

/// The report of the first merge, with its commit and time, as the status has it.
fn report_of(marker: &Json) -> Option<Value> {
    let mut report = value_of(marker.get("report")?);
    for key in ["mergedCommit", "reconciledAt"] {
        report[key] = marker.get(key).map(value_of).unwrap_or_default();
    }
    Some(report)
}

/// This process's side of a sync, on its blocking worker.
struct Host {
    notes: NotesSync,
    node: Upstream,
    runtime: Handle,
}

impl SyncHost for Host {
    fn log(&mut self, _: LogLevel, message: String) {
        eprintln!("[sync] {message}");
    }

    fn status(&mut self, changes: Vec<(&'static str, Json)>) {
        let mut mirror = lock(&self.notes.0.mirror);
        for (key, value) in changes {
            mirror.status.insert(key.to_owned(), value_of(&value));
        }
    }

    fn ask_ai(&mut self, prompt: String) -> Option<Result<AiAnswer, String>> {
        let asked = self.notes.0.models.run_with_default_model(&self.node, prompt, COMBINE_LIMIT);
        Some(Ok(match self.runtime.block_on(asked) {
            Ok(answer) => AiAnswer { success: true, response: Some(answer.text), error: None },
            Err(error) => {
                AiAnswer { success: false, response: None, error: Some(error.to_string()) }
            }
        }))
    }

    fn now_ms(&mut self) -> i64 {
        now_millis()
    }
}

#[cfg(test)]
mod tests {
    use std::convert::Infallible;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use bytes::Bytes;
    use http_body_util::{BodyExt, Full};
    use hyper::body::Incoming;
    use hyper::header::HeaderValue;
    use hyper::{Request, Response, StatusCode};
    use hyper_util::rt::TokioIo;
    use tokio::net::TcpListener;
    use tokio::sync::{mpsc, Notify};

    use super::*;

    async fn node(data_dir: PathBuf) -> (Upstream, mpsc::UnboundedReceiver<usize>, Arc<Notify>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (asked, received) = mpsc::unbounded_channel();
        let release = Arc::new(Notify::new());
        let gate = Arc::clone(&release);
        let attempts = Arc::new(AtomicUsize::new(0));
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let (asked, gate, attempts, data_dir) =
                    (asked.clone(), Arc::clone(&gate), Arc::clone(&attempts), data_dir.clone());
                let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                    let (asked, gate, attempts, data_dir) =
                        (asked.clone(), Arc::clone(&gate), Arc::clone(&attempts), data_dir.clone());
                    async move {
                        let path = req.uri().path().to_owned();
                        let _ = req.into_body().collect().await;
                        if path != "/__coc_internal/v1/query/auto-pull-repos" {
                            return Ok::<_, Infallible>(
                                Response::builder()
                                    .status(StatusCode::NOT_FOUND)
                                    .body(Full::default())
                                    .unwrap(),
                            );
                        }
                        let attempt = attempts.fetch_add(1, Ordering::SeqCst) + 1;
                        let _ = asked.send(attempt);
                        if attempt < 3 {
                            return Ok::<_, Infallible>(
                                Response::builder()
                                    .status(StatusCode::SERVICE_UNAVAILABLE)
                                    .body(Full::default())
                                    .unwrap(),
                            );
                        }
                        gate.notified().await;
                        let result = json!({
                            "result": {
                                "dataDir": data_dir,
                                "repos": [{"id": "one"}, {"id": MY_WORK}],
                            }
                        });
                        Ok(Response::new(Full::new(Bytes::from(result.to_string()))))
                    }
                });
                tokio::spawn(
                    hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service),
                );
            }
        });
        (Upstream { addr, secret: HeaderValue::from_static("s") }, received, release)
    }

    fn write_preferences(data: &std::path::Path, repo: &str, preferences: Value) {
        let folder = data.join("repos").join(repo);
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("preferences.json"), preferences.to_string()).unwrap();
    }

    #[tokio::test]
    async fn startup_retries_then_starts_commits_and_mirror_once() {
        let data = tempfile::tempdir().unwrap();
        let auto = json!({"enabled": true, "autoCommit": {"enabled": true, "intervalMs": 300_000}});
        write_preferences(data.path(), "one", json!({"notesGit": auto.clone()}));
        write_preferences(
            data.path(),
            MY_WORK,
            json!({
                "notesGit": auto,
                "sync": {"gitRemote": data.path().join("remote.git"), "intervalMinutes": 60}
            }),
        );
        let (node, mut attempts, release) = node(data.path().to_owned()).await;
        let node_again = node.clone();
        let notes = NotesSync::new(Transforms::default());
        let starting = notes.clone();
        let task = tokio::spawn(starting.start(node, CancellationToken::new()));
        assert_eq!(attempts.recv().await, Some(1));
        notes.changed(MY_WORK, true).await;
        let early = notes.sync("one").await;
        assert!(matches!(early, Err(error) if error.message.contains("still starting")));
        assert_eq!(attempts.recv().await, Some(2));
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(20), attempts.recv()).await.unwrap(),
            Some(3)
        );

        let waiting = notes.clone();
        let manual = tokio::spawn(async move { waiting.sync("one").await });
        tokio::task::yield_now().await;
        assert!(!manual.is_finished());
        release.notify_one();
        tokio::time::timeout(Duration::from_secs(5), task).await.unwrap().unwrap();
        let result = manual.await.unwrap();
        assert!(matches!(result, Err(error) if error.message.contains("No notes origin")));
        notes.clone().start(node_again, CancellationToken::new()).await;
        assert!(attempts.try_recv().is_err());
        assert!(notes.0.place.get().is_some());
        let commits = lock(&notes.0.commits);
        assert_eq!(commits.by_repo.len(), 2);
        assert_eq!(commits.armed, 2);
        drop(commits);
        let mirror = lock(&notes.0.mirror);
        assert_eq!(mirror.timer, 1);
        assert_eq!(mirror.status["enabled"], true);
    }

    #[tokio::test]
    async fn changed_during_start_does_not_restart_the_same_mirror() {
        let data = tempfile::tempdir().unwrap();
        write_preferences(data.path(), MY_WORK, json!({"sync": {"gitRemote": ""}}));
        let notes = NotesSync::new(Transforms::default());
        let (node, _, _) = node(data.path().to_owned()).await;
        let starting = notes.0.starting.lock().await;
        assert!(notes
            .0
            .place
            .set(Place { node, data_dir: data.path().to_string_lossy().into_owned() })
            .is_ok());
        notes.start_mirror().await;
        let change = notes.changed(MY_WORK, true);
        tokio::pin!(change);
        tokio::select! {
            biased;
            () = &mut change => panic!("change must wait for startup"),
            () = tokio::task::yield_now() => {}
        }
        notes.0.startup.send_replace(Startup::Ready);
        drop(starting);
        change.await;
        assert_eq!(lock(&notes.0.mirror).timer, 1);

        let starting = notes.0.starting.lock().await;
        notes.0.startup.send_replace(Startup::Starting);
        write_preferences(
            data.path(),
            MY_WORK,
            json!({"sync": {"gitRemote": "", "intervalMinutes": 45}}),
        );
        let change = notes.changed(MY_WORK, true);
        tokio::pin!(change);
        tokio::select! {
            biased;
            () = &mut change => panic!("change must wait for startup"),
            () = tokio::task::yield_now() => {}
        }
        notes.0.startup.send_replace(Startup::Ready);
        drop(starting);
        change.await;
        let mirror = lock(&notes.0.mirror);
        assert_eq!((mirror.timer, mirror.interval_minutes), (2, 45.0));
    }

    #[tokio::test]
    async fn manual_sync_stops_waiting_when_startup_stops() {
        let notes = NotesSync::new(Transforms::default());
        let waiting = notes.clone();
        let manual = tokio::spawn(async move { waiting.sync_mirror().await });
        tokio::task::yield_now().await;
        notes.0.startup.send_replace(Startup::Stopped);
        assert_eq!(manual.await.unwrap().unwrap_err(), "Notes sync stopped");
    }

    #[tokio::test]
    async fn sync_now_waits_for_a_running_sync_then_runs_its_own() {
        let data = tempfile::tempdir().unwrap();
        // A remote that isn't there: the sync fails, and says so in the status.
        let remote = data.path().join("missing.git");
        write_preferences(data.path(), MY_WORK, json!({"sync": {"gitRemote": remote}}));
        let notes = NotesSync::new(Transforms::default());
        let (node, _, _) = node(data.path().to_owned()).await;
        let data_dir = data.path().to_string_lossy().into_owned();
        assert!(notes.0.place.set(Place { node, data_dir }).is_ok());
        notes.0.startup.send_replace(Startup::Ready);
        // The sync at the start runs.
        let running = notes.0.syncing.lock().await;
        let waiting = notes.clone();
        let manual = tokio::spawn(async move { waiting.sync_mirror().await });
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(!manual.is_finished(), "sync now answered while another sync ran");
        drop(running);
        let status =
            tokio::time::timeout(Duration::from_secs(30), manual).await.unwrap().unwrap().unwrap();
        assert_eq!(status["inProgress"], false);
        assert!(!status["lastError"].is_null(), "sync now ran no sync of its own: {status}");
    }

    #[test]
    fn syncs_less_often_while_it_fails() {
        let minutes = |minutes: u64| Duration::from_secs(minutes * 60);
        assert_eq!(next_pause(false, minutes(20), minutes(5)), minutes(5));
        assert_eq!(next_pause(true, minutes(5), minutes(5)), minutes(10));
        assert_eq!(next_pause(true, minutes(20), minutes(5)), minutes(30));
    }
}
