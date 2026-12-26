//! The sandbox manager: turns repo URLs into a folder of worktrees made from a
//! shared clone cache, and closes, restores and cleans them up (was coc's
//! `SandboxManager`, which Node keeps for when it owns the sandboxes).
//!
//! Under a location (`sandboxes.location`): `repos/` holds one bare clone per
//! URL, `<id>/<repo>/` one worktree per repo, `warm/` the state of spare
//! checkouts and `.trash/` removed folders waiting to be deleted. Which files,
//! limits and names those are is [`crate::sandbox_manager`]'s; this holds the
//! locks and the background work.
//!
//! One engine must own a location: its locks are in memory. It knows nothing
//! about chats; what it needs from the server goes through these [`Host`]
//! operations. An answer that is an error fails the call unless noted.
//! - `settings()`: `{ location?, maxSandboxes, maxPerRepo?, repoLimits?,
//!   minFreeBytes?, maxBusy?, minAvailableMemBytes?, prewarm?, maxPreparing?,
//!   parkDays?, cacheDays?, checksCredentials?, authHosts? }`, read anew each time.
//! - `prepareLocation()`: an error says why no sandbox can be made now (503).
//! - `now()`: ISO time.
//! - `record(id)`, `records()`, `putRecord(record)`: the record store.
//! - `isBusy(record)`, `isAutoBusy(record)`, `lastActivity(record)` (ms, null
//!   while busy), `isResolved(record)`: the chats.
//! - `git(args, cwd, { network?, timeout?, env? }?)`: git's output.
//! - `runSetup(command, cwd, record)`: `{ ok, output }`, with the variables of
//!   the sandbox's environment.
//! - `credentialHeader(host, url)`: the clone/fetch sign-in header, if any;
//!   `checkCredential(host)`: `{ host, ok, .. }`.
//! - `freeBytes(dir)`: null or an error when unknown; `machine()`.
//! - `branchMerged(repo, branch)`; `onPrepared(record)`, `onRemoved(record)`,
//!   `onDeleted(record)` (once a sandbox is deleted for good).
//! - `warn(step, message)`: write to the log.
//!
//! Work that changes a sandbox runs on its own task, so a caller that goes
//! away never leaves it half done.

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::future::Future;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use coc_api_core::sandbox_capacity::{release_slot, take_slot, try_take_slot, PrepareSlots};
use tokio::sync::{oneshot, watch, OwnedMutexGuard};
use tokio::task::{spawn_blocking, JoinSet};

use super::{local_files, network_options, worktrees, wsl};
use crate::canvas::location::follow_project;
use crate::forge_git::repo::{submodule_update_args, worktree_add_args};
use crate::forge_skills::node_fs::{exists, node_error};
use crate::forge_skills::node_path::{relative, resolve};
use crate::llm_tools::{is, items, Host, HostFuture, ToolError, ToolResult};
use crate::ralph::json::Js;
use crate::repo_groups::values::is_group_id;
use crate::sandbox_cache::list_clones;
use crate::sandbox_lifecycle::{lifecycle_route, release_action, LifecycleRoute, ReleaseAction};
use crate::sandbox_manager::{self as rules, dirname, join, SetupInfo, WarmSpare};
use crate::sandbox_names::build_worktree_branch;
use crate::sandbox_plan::{parse_request_id, plan_available, plan_repos, same_repo_url};
use crate::sandbox_repo_url::{parse, ParsedRepoUrl};
use crate::schedules::js_trim;

#[cfg(test)]
mod lock_race_tests;
pub(crate) mod moving;

pub use moving::MovingRepo;

const REQUEST_ID_WINDOW_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;
const DAY_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;
const HOUR_MS: f64 = 60.0 * 60.0 * 1000.0;
const WORKTREE_TIMEOUT_MS: f64 = 600_000.0;
const SUBMODULE_TIMEOUT_MS: f64 = 300_000.0;
/// Pauses before each new try of a Git write that failed only because another
/// git held or moved a ref or lock file of the shared clone: about 4 s in all.
/// Every sandbox of a repo is a worktree of that clone, so an agent's `git
/// fetch` or `git push` writes the same refs, and the clone's lock only covers
/// CoC's own Git.
const LOCK_RACE_PAUSES_MS: [u64; 4] = [250, 500, 1_000, 2_000];
/// Put before git's own message when the other git still held on after the last try.
const LOCK_RACE_LOST: &str = "Another git process is using this repo's shared copy.";
const POST_MOVE_ERROR: &str =
    "The sandbox folder was moved and its branches kept, but cleanup failed: ";

/// Why a call failed. A refusal the caller can show as is has an HTTP status.
#[derive(Clone, Debug, PartialEq)]
pub struct Refusal {
    pub status: Option<u16>,
    pub message: String,
}

impl Refusal {
    /// `{ message, status? }`.
    pub fn to_js(&self) -> Js {
        let mut error = Js::obj(vec![("message", Js::str(&self.message))]);
        if let Some(status) = self.status {
            error.set("status", Js::Num(f64::from(status)));
        }
        error
    }
}

type Done<T> = Result<T, Refusal>;

impl From<String> for Refusal {
    fn from(message: String) -> Self {
        Refusal { status: None, message }
    }
}

impl From<ToolError> for Refusal {
    fn from(error: ToolError) -> Self {
        error.message.into()
    }
}

fn refuse(status: u16, message: impl Into<String>) -> Refusal {
    Refusal { status: Some(status), message: message.into() }
}

fn local_file_message(error: &str) -> String {
    if error.starts_with("Sandbox kept: ") {
        error.to_owned()
    } else {
        "Sandbox kept: local files could not be saved. Check the server log, then close again."
            .to_owned()
    }
}

/// Whether git failed only because another git held or moved a ref or lock
/// file: `cannot lock ref '…': is at … but expected …` (newer git says
/// `fetching ref … failed: incorrect old value provided`), or `Unable to create
/// '….lock': File exists` (a ref's lock, or `packed-refs.lock`). Not a
/// `cannot lock ref` that stays, such as a branch name that clashes with another.
fn lost_lock_race(message: &str) -> bool {
    let moved = message.contains("cannot lock ref") && message.contains(" but expected ");
    moved
        || message.contains("incorrect old value provided")
        || message.contains(".lock': File exists")
}

/// `options` for the host's `git` with `LC_ALL=C` added to its `env`, so that
/// [`lost_lock_race`] reads git's English texts whatever the computer's language.
fn in_c_locale(options: Js) -> Js {
    let mut options = if let Js::Obj(_) = options { options } else { Js::obj(vec![]) };
    let mut env = match options.prop("env") {
        env @ Js::Obj(_) => env,
        _ => Js::obj(vec![]),
    };
    env.set("LC_ALL", Js::str("C"));
    options.set("env", env);
    options
}

fn not_found(id: &str) -> Refusal {
    refuse(404, format!("Sandbox \"{id}\" not found"))
}

// ---------------------------------------------------------------------------
// Locks and background work
// ---------------------------------------------------------------------------

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

type Gate = Arc<tokio::sync::Mutex<()>>;

/// One lock per key, handed over in the order it was asked for, and how many
/// hold or wait for it.
#[derive(Default)]
struct KeyedLocks(Mutex<HashMap<String, (Gate, usize)>>);

struct KeyGuard {
    locks: Arc<KeyedLocks>,
    key: String,
    held: Option<OwnedMutexGuard<()>>,
}

impl KeyedLocks {
    async fn lock(self: &Arc<Self>, key: &str) -> KeyGuard {
        let gate = {
            let mut keys = lock(&self.0);
            let entry = keys.entry(key.to_owned()).or_default();
            entry.1 += 1;
            entry.0.clone()
        };
        let mut guard = KeyGuard { locks: self.clone(), key: key.to_owned(), held: None };
        guard.held = Some(gate.lock_owned().await);
        guard
    }

    /// Keys held or waited for.
    fn busy(&self) -> Vec<String> {
        lock(&self.0).keys().cloned().collect()
    }
}

impl Drop for KeyGuard {
    fn drop(&mut self) {
        self.held = None;
        let mut keys = lock(&self.locks.0);
        if let Some(entry) = keys.get_mut(&self.key) {
            entry.1 -= 1;
            if entry.1 == 0 {
                keys.remove(&self.key);
            }
        }
    }
}

/// Named work in the background that others can wait for.
#[derive(Default)]
struct Running(Mutex<HashMap<String, watch::Receiver<()>>>);

struct RunningGuard {
    running: Arc<Running>,
    key: String,
    _done: watch::Sender<()>,
}

impl Running {
    /// Mark `key` as running until the guard goes; nothing when it is already.
    fn begin(self: &Arc<Self>, key: &str) -> Option<RunningGuard> {
        let mut running = lock(&self.0);
        if running.contains_key(key) {
            return None;
        }
        let (done, wait) = watch::channel(());
        running.insert(key.to_owned(), wait);
        Some(RunningGuard { running: self.clone(), key: key.to_owned(), _done: done })
    }

    fn has(&self, key: &str) -> bool {
        lock(&self.0).contains_key(key)
    }

    fn keys(&self) -> Vec<String> {
        lock(&self.0).keys().cloned().collect()
    }

    async fn wait(&self, key: &str) {
        let wait = lock(&self.0).get(key).cloned();
        if let Some(mut wait) = wait {
            // The sender only ever goes away, when the work ended.
            let _ = wait.changed().await;
        }
    }

    async fn wait_all(&self) {
        while let Some(key) = self.keys().first() {
            self.wait(key).await;
        }
    }
}

impl Drop for RunningGuard {
    fn drop(&mut self) {
        lock(&self.running.0).remove(&self.key);
    }
}

/// Preparations running now, and those waiting for a slot, oldest first.
struct Slots(Mutex<(PrepareSlots, VecDeque<oneshot::Sender<SlotGuard>>)>);

struct SlotGuard {
    slots: Arc<Slots>,
    max: u64,
}

impl Slots {
    async fn take(self: &Arc<Self>, max: u64) -> SlotGuard {
        let turn = {
            let mut state = lock(&self.0);
            let (slots, granted) = take_slot(counts(&state.0), max);
            state.0 = slots;
            if granted {
                return SlotGuard { slots: self.clone(), max };
            }
            let (give, turn) = oneshot::channel();
            state.1.push_back(give);
            turn
        };
        // The sender stays queued until it is used.
        turn.await.unwrap_or_else(|_| SlotGuard { slots: self.clone(), max })
    }

    fn try_take(self: &Arc<Self>, max: u64) -> Option<SlotGuard> {
        let mut state = lock(&self.0);
        let (slots, granted) = try_take_slot(counts(&state.0), max);
        state.0 = slots;
        granted.then(|| SlotGuard { slots: self.clone(), max })
    }
}

fn counts(slots: &PrepareSlots) -> PrepareSlots {
    PrepareSlots { running: slots.running, waiting: slots.waiting }
}

impl Drop for SlotGuard {
    fn drop(&mut self) {
        let next = {
            let mut state = lock(&self.slots.0);
            let (slots, handed) = release_slot(counts(&state.0), self.max);
            state.0 = slots;
            if handed {
                state.1.pop_front()
            } else {
                None
            }
        };
        if let Some(next) = next {
            // A waiter that is gone drops the guard it is sent, which passes the slot on.
            let _ = next.send(SlotGuard { slots: self.slots.clone(), max: self.max });
        }
    }
}

/// Bytes held for checkouts being written now.
struct Held {
    total: Arc<Mutex<f64>>,
    bytes: f64,
}

impl Drop for Held {
    fn drop(&mut self) {
        *lock(&self.total) -= self.bytes;
    }
}

/// An id among the parked sandboxes being restored, which take a slot.
struct Restoring {
    ids: Arc<Mutex<HashSet<String>>>,
    id: String,
}

impl Drop for Restoring {
    fn drop(&mut self) {
        lock(&self.ids).remove(&self.id);
    }
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

fn text(value: &Js, key: &str) -> String {
    match value.prop(key) {
        Js::Str(text) => text,
        _ => String::new(),
    }
}

fn opt_text(value: &Js, key: &str) -> Option<String> {
    Some(text(value, key)).filter(|text| !text.is_empty())
}

fn opt_num(value: &Js, key: &str) -> Option<f64> {
    match value.prop(key) {
        Js::Num(n) => Some(n),
        _ => None,
    }
}

fn status(record: &Js) -> String {
    text(record, "status")
}

fn repos(record: &Js) -> Vec<Js> {
    items(&record.prop("repos")).to_vec()
}

fn urls(record: &Js) -> Vec<String> {
    items(&record.prop("repos")).iter().map(|repo| text(repo, "url")).collect()
}

fn read_only(repo: &Js) -> bool {
    repo.prop("readOnly").truthy()
}

fn strings(values: impl IntoIterator<Item = String>) -> Js {
    Js::Arr(values.into_iter().map(Js::Str).collect())
}

fn string_list(value: &Js) -> Vec<String> {
    items(value).iter().map(Js::js_string).collect()
}

/// `value` without `keys`.
fn omit(value: &Js, keys: &[&str]) -> Js {
    let mut rest = value.clone();
    for key in keys {
        rest.remove(key);
    }
    rest
}

/// `[...new Set(values)]`.
fn unique(values: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    values.into_iter().filter(|value| seen.insert(value.clone())).collect()
}

fn to_value(value: &Js) -> Option<serde_json::Value> {
    serde_json::from_str(&value.stringify()?).ok()
}

fn setup_js(setup: &SetupInfo) -> Js {
    let mut out = Js::obj(vec![("command", Js::str(&setup.command)), ("ok", Js::Bool(setup.ok))]);
    if let Some(output) = &setup.output {
        out.set("output", Js::str(output));
    }
    out
}

fn clock() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0.0, |t| t.as_millis() as f64)
}

/// `sb` and 12 random hex digits.
fn new_id() -> String {
    let hex = uuid::Uuid::new_v4().simple().to_string();
    format!("sb{}", &hex[..12])
}

fn upkeep_record(record: &Js) -> rules::UpkeepRecord {
    rules::UpkeepRecord {
        root_path: text(record, "rootPath"),
        status: status(record),
        urls: urls(record),
        updated_at: text(record, "updatedAt"),
    }
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Done<T> {
    spawn_blocking(work).await.map_err(|error| Refusal::from(error.to_string()))
}

async fn remove_tree(path: &str) -> Done<()> {
    let path = path.to_owned();
    Ok(blocking(move || wsl::remove_tree(&path)).await??)
}

fn make_dirs(path: &str) -> Done<()> {
    Ok(fs::create_dir_all(path).map_err(|e| node_error(&e, "mkdir", Some(path), None))?)
}

struct Settings {
    location: String,
    max_sandboxes: f64,
    max_per_repo: f64,
    repo_limits: String,
    min_free_bytes: f64,
    max_busy: Option<f64>,
    min_available: Option<f64>,
    prewarm: bool,
    max_preparing: u64,
    park_days: Option<f64>,
    cache_days: Option<f64>,
    checks_credentials: bool,
    auth_hosts: Vec<String>,
}

/// Ignored files to copy into a checkout: from this folder, matching these patterns.
#[derive(Clone)]
struct CopySource {
    from: String,
    patterns: Vec<String>,
}

impl CopySource {
    fn read(value: &Js) -> Option<Self> {
        let patterns = string_list(&value.prop("patterns"));
        (!patterns.is_empty()).then(|| CopySource { from: text(value, "from"), patterns })
    }
}

#[derive(Clone)]
struct Planned {
    parsed: ParsedRepoUrl,
    name: String,
    base_ref: Option<String>,
    read_only: bool,
    setup_command: Option<String>,
    copy: Option<CopySource>,
}

impl Planned {
    fn new(repo: crate::sandbox_plan::PlannedRepo, copy: Option<CopySource>) -> Self {
        Planned {
            parsed: repo.parsed,
            name: repo.name,
            base_ref: repo.base_ref,
            read_only: repo.read_only,
            setup_command: repo.setup_command.filter(|command| !command.is_empty()),
            copy,
        }
    }

    /// `{ url, name, path?, readOnly, baseRef?, setupCommand? }`.
    fn to_js(&self, path: Option<String>, with_setup: bool) -> Js {
        let mut repo =
            Js::obj(vec![("url", Js::str(&self.parsed.url)), ("name", Js::str(&self.name))]);
        if let Some(path) = path {
            repo.set("path", Js::Str(path));
        }
        repo.set("readOnly", Js::Bool(self.read_only));
        if let Some(base) = self.base_ref.as_ref().filter(|base| !base.is_empty()) {
            repo.set("baseRef", Js::str(base));
        }
        if let Some(command) = self.setup_command.as_ref().filter(|_| with_setup) {
            repo.set("setupCommand", Js::str(command));
        }
        repo
    }
}

/// Each step's time, kept on the record so slow starts can be told apart.
#[derive(Default)]
struct Steps(Vec<Js>);

impl Steps {
    /// Run a step and record its time, and whether it failed.
    async fn time<T>(
        &mut self,
        step: &str,
        repo: Option<&str>,
        run: impl Future<Output = Done<T>>,
        failed: impl Fn(&T) -> bool,
    ) -> Done<T> {
        let started = clock();
        let result = run.await;
        let mut entry = Js::obj(vec![("step", Js::str(step))]);
        if let Some(repo) = repo.filter(|repo| !repo.is_empty()) {
            entry.set("repo", Js::str(repo));
        }
        entry.set("ms", Js::Num((clock() - started).max(0.0)));
        if result.as_ref().map_or(true, failed) {
            entry.set("failed", Js::Bool(true));
        }
        self.0.push(entry);
        result
    }

    fn startup(&self, started: f64) -> Js {
        Js::obj(vec![
            ("steps", Js::Arr(self.0.clone())),
            ("totalMs", Js::Num((clock() - started).max(0.0))),
        ])
    }
}

fn never<T>(_: &T) -> bool {
    false
}

struct ReleaseOptions {
    force: bool,
    /// `never`, `if-work` or `always`.
    park: &'static str,
    automatic: bool,
}

impl ReleaseOptions {
    fn read(options: &Js) -> Self {
        ReleaseOptions {
            force: options.prop("force").truthy(),
            park: match options.prop("park") {
                Js::Bool(true) => "if-work",
                Js::Str(park) if park == "always" => "always",
                _ => "never",
            },
            automatic: options.prop("automatic").truthy(),
        }
    }
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

struct Inner<H> {
    host: H,
    data_dir: String,
    /// Serializes every Git write per shared clone folder.
    clone_locks: Arc<KeyedLocks>,
    /// Serializes changes to one sandbox.
    sandbox_locks: Arc<KeyedLocks>,
    /// Held from the capacity check until what was admitted counts.
    admission: tokio::sync::Mutex<()>,
    pending: Arc<Running>,
    /// Spares being made, by state file.
    warming: Arc<Running>,
    trash: Arc<Running>,
    restoring: Arc<Mutex<HashSet<String>>>,
    /// Sandboxes whose local files could not be saved: when to look again, and
    /// the activity then.
    retry: Mutex<HashMap<String, (f64, f64)>>,
    reserved: Arc<Mutex<f64>>,
    slots: Arc<Slots>,
    /// `repo URL#branch` whose pull request merged, which never changes.
    merged: Mutex<HashSet<String>>,
}

/// The sandbox manager over a [`Host`]; cheap to clone.
pub struct Engine<H>(Arc<Inner<H>>);

impl<H> Clone for Engine<H> {
    fn clone(&self) -> Self {
        Engine(self.0.clone())
    }
}

/// What the rules about a sandbox's checkouts ask. Errors the host raised are
/// marked, so that the rules' own refusals can be told apart.
struct CheckoutHost<'a, H>(&'a Inner<H>);

impl<H: Host + Send + Sync> Host for CheckoutHost<'_, H> {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        Box::pin(async move {
            let result = if op == "branchMerged" {
                self.0.branch_merged(args).await
            } else {
                self.0.host.call(op, args).await
            };
            result.map_err(|error| ToolError { host_id: Some(0.0), ..error })
        })
    }
}

/// A refusal by the rules themselves is a conflict (409).
fn inspected<T>(result: Result<T, ToolError>) -> Done<T> {
    result.map_err(|error| match error.host_id {
        None => refuse(409, error.message),
        Some(_) => error.into(),
    })
}

impl<H: Host + Send + Sync + 'static> Engine<H> {
    pub fn data_dir(&self) -> &str {
        &self.0.data_dir
    }

    pub fn new(data_dir: String, host: H) -> Self {
        Engine(Arc::new(Inner {
            host,
            data_dir,
            clone_locks: Arc::default(),
            sandbox_locks: Arc::default(),
            admission: tokio::sync::Mutex::default(),
            pending: Arc::default(),
            warming: Arc::default(),
            trash: Arc::default(),
            restoring: Arc::default(),
            retry: Mutex::default(),
            reserved: Arc::default(),
            slots: Arc::new(Slots(Mutex::new((
                PrepareSlots { running: 0, waiting: 0 },
                VecDeque::new(),
            )))),
            merged: Mutex::default(),
        }))
    }

    /// Run the operation `op`. It ends even when the caller stops waiting.
    pub async fn call(&self, op: &str, args: Js) -> Result<Js, Refusal> {
        let (engine, op) = (self.clone(), op.to_owned());
        let work = tokio::spawn(async move { engine.run(&op, &args).await });
        work.await
            .unwrap_or_else(|error| Err(Refusal::from(format!("Sandbox call failed: {error}"))))
    }

    async fn run(&self, op: &str, args: &Js) -> Done<Js> {
        let inner = &self.0;
        let id = text(args, "id");
        match op {
            "sandboxesDir" => Ok(Js::Str(inner.settings().await?.location)),
            "capabilities" => inner.capabilities().await,
            "diskFreeBytes" => {
                let settings = inner.prepare_location().await?;
                Ok(Js::opt_num(inner.free_bytes(&settings.location).await))
            }
            "status" => self.status(args.prop("enabled").truthy()).await,
            "acquire" => self.acquire(&args.prop("request"), &args.prop("options")).await,
            "waitForPrepared" => {
                inner.pending.wait(&id).await;
                Ok(Js::Undef)
            }
            "addRepo" => inner.add_repo(&id, &args.prop("repo"), &args.prop("copy")).await,
            "release" => {
                let _lock = inner.sandbox_locks.lock(&id).await;
                self.release(&id, &ReleaseOptions::read(&args.prop("options"))).await
            }
            "ensureReady" | "restore" | "revive" => inner.make_ready(op, &id).await,
            "sweepIdle" => {
                let days = args.prop("idleDays").to_number();
                self.sweep_idle(days, args.prop("localOnly").truthy()).await
            }
            "recover" => self.recover().await,
            "prewarm" => self.prewarm().await,
            "waitForWarm" => {
                inner.warming.wait_all().await;
                Ok(Js::Undef)
            }
            "settleDeletes" => {
                inner.trash.wait_all().await;
                Ok(Js::Undef)
            }
            _ => Err(Refusal::from(format!("Unknown sandbox operation {op}"))),
        }
    }

    /// What a caller needs to pick this server for a sandbox: capacity,
    /// per-repo usage, disk, the clone cache, Git sign-ins and load.
    async fn status(&self, enabled: bool) -> Done<Js> {
        let inner = &self.0;
        let settings = inner.prepare_location().await?;
        let free = inner.free_bytes(&settings.location).await;
        let records = inner.existing().await?;
        let location = settings.location.clone();
        let (cached, cache_bytes) = blocking(move || rules::cached_repos(&location))
            .await?
            .map_err(|error| Refusal::from(error.to_string()))?;
        let summary = rules::status_summary(rules::StatusInput {
            enabled,
            free_bytes: free,
            min_free_bytes: settings.min_free_bytes,
            max_sandboxes: settings.max_sandboxes,
            max_per_repo: settings.max_per_repo,
            repo_limits: settings.repo_limits.clone(),
            records: records
                .iter()
                .map(|record| rules::StatusRecord { status: status(record), urls: urls(record) })
                .collect(),
            cached,
            auth_hosts: settings.auth_hosts.clone(),
        });
        let auth = if settings.checks_credentials {
            self.check_credentials(summary.hosts).await
        } else {
            Vec::new()
        };
        let usage = summary.usage.into_iter().map(|usage| {
            Js::obj(vec![
                ("repo", Js::Str(usage.repo)),
                ("active", Js::Num(usage.active)),
                ("limit", Js::Num(usage.limit)),
            ])
        });
        let cached = summary.cached.into_iter().map(|cached| {
            let mut entry = Js::obj(vec![("repo", Js::Str(cached.repo))]);
            if let Some(at) = cached.last_fetch_at {
                entry.set("lastFetchAt", Js::Str(at));
            }
            entry
        });
        let mut disk = Js::obj(vec![("location", Js::str(&settings.location))]);
        if let Some(free) = free {
            disk.set("freeBytes", Js::Num(free));
        }
        disk.set("minFreeBytes", Js::Num(settings.min_free_bytes));
        disk.set("cacheBytes", Js::Num(cache_bytes));
        Ok(Js::obj(vec![
            ("version", Js::Num(1.0)),
            ("state", Js::str(summary.state)),
            ("enabled", Js::Bool(enabled)),
            (
                "capacity",
                Js::obj(vec![
                    ("max", Js::Num(settings.max_sandboxes)),
                    ("active", Js::Num(summary.active)),
                    ("preparing", Js::Num(summary.preparing)),
                    ("parked", Js::Num(summary.parked)),
                ]),
            ),
            (
                "perRepo",
                Js::obj(vec![
                    ("default", Js::Num(settings.max_per_repo)),
                    ("usage", Js::Arr(usage.collect())),
                ]),
            ),
            ("disk", disk),
            ("cachedRepos", Js::Arr(cached.collect())),
            ("auth", Js::Arr(auth)),
            ("host", inner.host_load(&records, &settings).await?),
        ]))
    }

    /// Whether this machine can clone from each host, asked at the same time.
    async fn check_credentials(&self, hosts: Vec<String>) -> Vec<Js> {
        let mut answers: Vec<Js> = hosts
            .iter()
            .map(|host| Js::obj(vec![("host", Js::str(host)), ("ok", Js::Bool(false))]))
            .collect();
        let mut checks = JoinSet::new();
        for (index, host) in hosts.into_iter().enumerate() {
            let inner = self.0.clone();
            checks.spawn(async move {
                (index, inner.host.call("checkCredential", vec![Js::Str(host)]).await)
            });
        }
        while let Some(check) = checks.join_next().await {
            if let Ok((index, Ok(answer))) = check {
                answers[index] = answer;
            }
        }
        answers
    }

    /// Validate, record and start preparing a sandbox. Answers its record at
    /// once, with status `preparing`.
    async fn acquire(&self, request: &Js, options: &Js) -> Done<Js> {
        let inner = &self.0;
        let settings = inner.prepare_location().await?;
        let request_id = parse_request_id(to_value(&request.prop("requestId")).as_ref())
            .map_err(|error| refuse(400, error))?;
        let admission = inner.admission.lock().await;
        let records = inner.records().await?;
        let now = inner.now().await?;
        if let Some(request_id) = &request_id {
            let since = rules::date_parse(&now) - REQUEST_ID_WINDOW_MS;
            // A removed one too: asking again must not bring its work back in a second sandbox.
            let earlier = records.iter().find(|record| {
                is(&record.prop("requestId"), request_id)
                    && rules::date_parse(&text(record, "createdAt")) >= since
            });
            if let Some(earlier) = earlier {
                return Ok(earlier.clone());
            }
        }
        let bad = |error| refuse(400, error);
        let plan = plan_repos(to_value(&request.prop("repos")).as_ref()).map_err(bad)?;
        let available =
            plan_available(to_value(&request.prop("available")).as_ref(), &plan).map_err(bad)?;
        let available: Vec<Js> =
            available.into_iter().map(|repo| Planned::new(repo, None).to_js(None, true)).collect();
        let copies = options.prop("copy");
        let planned: Vec<Planned> = plan
            .into_iter()
            .enumerate()
            .map(|(index, repo)| {
                Planned::new(repo, items(&copies).get(index).and_then(CopySource::read))
            })
            .collect();
        let wanted: Vec<String> = planned.iter().map(|repo| repo.parsed.url.clone()).collect();
        inner.assert_capacity(&settings, &records, &wanted)?;

        // A spare checkout of one of the repos lends the sandbox its id and folder.
        let warm = inner.take_spare(&settings, &planned).await?;
        let id = warm.as_ref().map_or_else(new_id, |(_, spare)| spare.id.clone());
        let title = request.prop("title");
        let title = if let Js::Str(title) = &title { Some(title.as_str()) } else { None };
        let title = rules::record_title(title, &planned[0].parsed.name);
        let root = join(&settings.location, &[&id]);
        let mut sandbox = Js::obj(vec![
            ("id", Js::str(&id)),
            ("title", Js::str(&title)),
            ("status", Js::str("preparing")),
            ("workspaceId", Js::Str(format!("sandbox-{id}"))),
            ("rootPath", Js::str(&root)),
            ("branch", Js::Str(build_worktree_branch(&title, &id))),
            (
                "repos",
                Js::Arr(
                    planned
                        .iter()
                        .map(|repo| repo.to_js(Some(join(&root, &[&repo.name])), false))
                        .collect(),
                ),
            ),
        ]);
        if !available.is_empty() {
            sandbox.set("available", Js::Arr(available));
        }
        let origin = options.prop("origin");
        if origin.truthy() {
            sandbox.set("origin", origin);
        }
        if options.prop("local").truthy() {
            sandbox.set("local", Js::Bool(true));
        }
        if let Some(request_id) = request_id {
            sandbox.set("requestId", Js::Str(request_id));
        }
        let environment = text(request, "environmentId");
        if !js_trim(&environment).is_empty() {
            sandbox.set("environmentId", Js::str(js_trim(&environment)));
        }
        sandbox.set("createdAt", Js::str(&now));
        sandbox.set("updatedAt", Js::Str(now));
        // A local thread saves its artifacts where its project does.
        if let (Js::Str(project), true) =
            (options.prop("origin").prop("project"), options.prop("local").truthy())
        {
            if is_group_id(&project) {
                follow_project(&inner.data_dir, &text(&sandbox, "workspaceId"), &project)
                    .map_err(|error| ToolError::new(error.message))?;
            }
        }
        let pending = inner.pending.begin(&id);
        inner.save(&sandbox).await?;
        drop(admission);

        let (engine, started, record) = (self.clone(), clock(), sandbox.clone());
        tokio::spawn(async move {
            engine.prepare(record, planned, started, warm, settings.max_preparing).await;
            drop(pending);
        });
        Ok(sandbox)
    }

    /// Clone or fetch, check out and set up; ends in `ready` or `failed`.
    async fn prepare(
        &self,
        mut sandbox: Js,
        planned: Vec<Planned>,
        started: f64,
        warm: Option<(usize, WarmSpare)>,
        max_preparing: u64,
    ) {
        let inner = &self.0;
        let mut steps = Steps::default();
        let slot = async { Ok(inner.slots.take(max_preparing).await) };
        let Ok(slot) = steps.time("slot", None, slot, never).await else { return };
        let prepared = inner.check_out(&mut sandbox, &planned, &mut steps, warm).await;
        let now = match inner.now().await {
            Ok(now) => Js::Str(now),
            Err(_) => sandbox.prop("updatedAt"),
        };
        let patch = match &prepared {
            Ok(repos) => {
                vec![("repos", Js::Arr(repos.clone())), ("status", Js::str("ready"))]
            }
            Err(error) => vec![
                ("status", Js::str("failed")),
                ("error", Js::Str(rules::js_slice_head(&error.message, 2000))),
            ],
        };
        let ended = sandbox
            .spread(patch)
            .spread(vec![("startup", steps.startup(started)), ("updatedAt", now)]);
        if let Err(error) = inner.save(&ended).await {
            inner.warn("save-prepared", &error.message).await;
        }
        drop(slot);
        // Ready the next sandbox for these repos (their spares were just used, or never made).
        if prepared.is_ok() {
            for repo in repos(&ended) {
                self.warm_later(&ended, &repo).await;
            }
        }
    }

    /// Close a sandbox: see `release` in coc's docs. Its lock is held.
    ///
    /// With `park`, a ready sandbox that holds work keeps it: uncommitted
    /// changes become a snapshot commit, the folder goes and the branches stay
    /// in the shared clone. Anything else is removed for good, branch
    /// included; without `force`, uncommitted changes and commits that were
    /// never pushed refuse that.
    async fn release(&self, id: &str, options: &ReleaseOptions) -> Done<Js> {
        let inner = &self.0;
        let record = inner.record(id).await?.filter(|record| status(record) != "removed");
        let record = record.ok_or_else(|| not_found(id))?;
        let (was, root) = (status(&record), text(&record, "rootPath"));
        if inner.pending.has(id) {
            return Err(refuse(409, "The sandbox is still being prepared"));
        }
        let retry = lock(&inner.retry).get(id).copied();
        if let Some((until, before)) = retry.filter(|_| options.automatic) {
            if rules::date_parse(&inner.now().await?) < until {
                let activity = inner.last_activity(&record, before).await;
                let resumed =
                    activity > before || (before == f64::INFINITY && activity.is_finite());
                if !resumed {
                    return Err(refuse(409, "Sandbox local files will be checked again later"));
                }
            }
        }
        if was != "parked" {
            inner.assert_not_busy(&record, options.automatic).await?;
        }
        if options.automatic && was != "ready" && was != "parked" && exists(&root) {
            let message =
                "Sandbox kept: its checkout is not ready, so local files cannot be safely saved.";
            return Err(inner.keep(&record, message).await?);
        }

        let location = dirname(&root);
        let host = CheckoutHost(&**inner);
        let with_record = Js::obj(vec![("record", record.clone())]);
        if was == "parked" && options.park == "never" && !options.force {
            self.refuse_unpushed(&record).await?;
        }
        let saves_files = was == "ready" && options.park != "never";
        let mut unsaved = was == "ready"
            && options.park == "if-work"
            && worktrees::has_unsaved_work(&with_record, &host).await.truthy();
        let mut trees = Vec::new();
        let mut saved = false;
        if saves_files {
            for repo in repos(&record) {
                let args = with_record.spread(vec![("repo", repo.clone())]);
                for tree in items(&inspected(worktrees::list(&args, &host).await)?) {
                    trees.push((text(tree, "dir"), !read_only(&repo)));
                }
            }
            match self.save_local_files(&record, &trees, false).await {
                Ok(count) => {
                    saved = count > 0;
                    unsaved |= saved || local_files::has_conflicts(&inner.data_dir, id)?;
                }
                Err(error) => {
                    let message = local_file_message(&error.message);
                    inner
                        .warn(
                            "save-local-files",
                            if error.message.starts_with("Sandbox kept: ") {
                                &message
                            } else {
                                &error.message
                            },
                        )
                        .await;
                    return Err(inner.keep_for_later(&record, options, &message).await?);
                }
            }
        }
        let park = release_action(&was, options.park, unsaved, options.force, false)
            == ReleaseAction::Park;
        let mut kept_branches = Vec::new();
        if was != "parked" {
            let closed = self.close_folder(&record, options, park, unsaved, &trees).await;
            match closed {
                Ok(branches) => kept_branches = branches,
                Err(error) => {
                    if saved {
                        local_files::remove(&inner.data_dir, id)?;
                    }
                    return Err(error);
                }
            }
            // Once the folder moves, even a failed housekeeping step must not
            // leave a ready record pointing at a checkout that no longer exists.
            let now = inner.now().await?;
            let mut branches = string_list(&record.prop("keptBranches"));
            branches.extend(kept_branches.iter().cloned());
            let checkpoint = omit(&record, &["sizeBytes", "error"]).spread(vec![
                ("status", Js::str("parked")),
                ("parkedAt", Js::str(&now)),
                ("updatedAt", Js::Str(now)),
                ("keptBranches", strings(unique(branches))),
            ]);
            inner.save(&checkpoint).await?;
            lock(&inner.retry).remove(id);
            if let Err(error) = inner.after_move(&record, &checkpoint, &location).await {
                let message = format!(
                    "{POST_MOVE_ERROR}{}. Restore the sandbox before continuing work.",
                    error.message
                );
                inner.save(&checkpoint.spread(vec![("error", Js::str(&message))])).await?;
                return Err(refuse(500, message));
            }
        }
        // Its checkout is gone, so it holds no disk space any more.
        let kept = omit(&record, &["sizeBytes", "error"]);
        let now = Js::Str(inner.now().await?);
        if park {
            let mut parked = omit(&kept, &["keptBranches"]).spread(vec![
                ("status", Js::str("parked")),
                ("parkedAt", now.clone()),
                ("updatedAt", now),
            ]);
            if !kept_branches.is_empty() {
                parked.set("keptBranches", strings(unique(kept_branches)));
            }
            inner.save(&parked).await?;
            return Ok(parked);
        }
        let branch = text(&record, "branch");
        for repo in repos(&record).iter().filter(|repo| !read_only(repo)) {
            let clone = rules::clone_path(&location, &text(repo, "url"))?;
            if exists(&clone) {
                let _lock = inner.clone_locks.lock(&clone).await;
                // Deleting takes `packed-refs.lock`, which an agent's git may hold.
                let delete = ["branch", "-D", branch.as_str()];
                let _ = inner.git_racing(&delete, &clone, Js::Undef).await;
            }
        }
        local_files::remove_all(&inner.data_dir, id)?;
        let removed = kept.spread(vec![("status", Js::str("removed")), ("updatedAt", now)]);
        inner.save(&removed).await?;
        // Best effort: the sandbox is deleted either way.
        let _ = inner.ask_host("onDeleted", vec![removed.clone()]).await;
        Ok(removed)
    }

    /// Keep what the checkouts hold (or refuse), then take the folder away.
    /// Answers the branches that hold work.
    async fn close_folder(
        &self,
        record: &Js,
        options: &ReleaseOptions,
        park: bool,
        unsaved: bool,
        trees: &[(String, bool)],
    ) -> Done<Vec<String>> {
        let inner = &self.0;
        let host = CheckoutHost(&**inner);
        let location = dirname(&text(record, "rootPath"));
        let mut kept = Vec::new();
        for repo in repos(record) {
            if read_only(&repo) || !exists(&text(&repo, "path")) {
                continue;
            }
            if park {
                let args = Js::obj(vec![("record", record.clone()), ("repo", repo.clone())]);
                let clone = rules::clone_path(&location, &text(&repo, "url"))?;
                let clone_lock = inner.clone_locks.lock(&clone).await;
                kept.extend(string_list(&inspected(worktrees::snapshot(&args, &host).await)?));
                drop(clone_lock);
                kept.extend(string_list(&inspected(worktrees::held_branches(&args, &host).await)?));
                continue;
            }
            let uncommitted = !options.force
                && inspected(worktrees::work(record, &repo, true, &host).await)?
                    .iter()
                    .any(|work| work.uncommitted);
            let action =
                release_action(&status(record), options.park, unsaved, options.force, uncommitted);
            if action == ReleaseAction::RefuseUncommittedWork {
                return Err(refuse(
                    409,
                    format!(
                        "{} has uncommitted changes; discard with force to remove anyway",
                        text(&repo, "name")
                    ),
                ));
            }
        }
        if status(record) == "ready" && options.park != "never" {
            if let Err(error) = self.save_local_files(record, trees, true).await {
                let message = local_file_message(&error.message);
                inner
                    .warn(
                        "verify-local-files",
                        if error.message.starts_with("Sandbox kept: ") {
                            &message
                        } else {
                            &error.message
                        },
                    )
                    .await;
                return Err(inner.keep_for_later(record, options, &message).await?);
            }
        }
        if status(record) == "ready" && options.park == "never" && !options.force {
            self.refuse_unpushed(record).await?;
        }
        self.discard_folder(record, options.automatic).await?;
        Ok(kept)
    }

    /// Refuse to remove a sandbox with commits that no remote branch has, or
    /// where Git can't tell.
    async fn refuse_unpushed(&self, record: &Js) -> Done<()> {
        let args = Js::obj(vec![("record", record.clone())]);
        let count = worktrees::unpushed_count(&args, &CheckoutHost(&*self.0)).await;
        let holds = match count.map(|count| count.to_number()) {
            Ok(0.0) => return Ok(()),
            Ok(1.0) => "The sandbox has 1 commit that was never pushed".to_owned(),
            Ok(count) => format!("The sandbox has {count} commits that were never pushed"),
            Err(error) => {
                format!("Git can't tell whether every commit was pushed ({})", error.message)
            }
        };
        Err(refuse(409, format!("{holds}; discard with force to remove anyway")))
    }

    /// Save the sandbox's ignored files, or check that the last save still
    /// holds them. Reads files on a worker; git still goes through the host.
    async fn save_local_files(
        &self,
        record: &Js,
        trees: &[(String, bool)],
        verify: bool,
    ) -> Done<usize> {
        let inner = self.0.clone();
        let (id, root) = (text(record, "id"), text(record, "rootPath"));
        let trees: Vec<local_files::Tree> = trees
            .iter()
            .map(|(dir, snapshot)| local_files::Tree { dir: dir.clone(), snapshot: *snapshot })
            .collect();
        let runtime = tokio::runtime::Handle::current();
        let save = move || {
            let git = |args: &[&str], cwd: &str| {
                runtime.block_on(inner.git(args, cwd)).map_err(|error| error.message)
            };
            local_files::save(&inner.data_dir, &id, &root, &trees, &git, verify)
        };
        Ok(blocking(save).await??)
    }

    /// Move the folder into the trash (one rename) and delete it in the
    /// background. A failed move never becomes a delete in place: Windows can
    /// delete the contents while a process still has the folder open.
    async fn discard_folder(&self, record: &Js, automatic: bool) -> Done<()> {
        let (id, root) = (text(record, "id"), text(record, "rootPath"));
        let trash_dir = join(&dirname(&root), &[rules::TRASH_DIR]);
        let trash = join(&trash_dir, &[&format!("{id}-{}", clock())]);
        if !exists(&root) {
            return Ok(());
        }
        let stuck = |error: String| {
            refuse(409, format!("Cannot move sandbox \"{id}\" for cleanup: {error}. The checkout and branches have been kept. Close terminals or tools using this sandbox (including processes with its current directory), then retry; no processes were stopped."))
        };
        make_dirs(&trash_dir).map_err(|error| stuck(error.message))?;
        self.0.assert_not_busy(record, automatic).await?;
        fs::rename(&root, &trash)
            .map_err(|e| stuck(node_error(&e, "rename", Some(&root), Some(&trash))))?;
        self.delete_trash(&id, &trash);
        Ok(())
    }

    /// Delete a folder in the trash in the background; a failure shows on the
    /// sandbox's record until a later try succeeds.
    fn delete_trash(&self, id: &str, trash: &str) {
        let Some(running) = self.0.trash.begin(trash) else { return };
        let (inner, id, trash) = (self.0.clone(), id.to_owned(), trash.to_owned());
        tokio::spawn(async move {
            let prefix = format!("Sandbox trash cleanup failed at \"{trash}\": ");
            let deleted = remove_tree(&trash).await;
            let sandbox_lock = inner.sandbox_locks.lock(&id).await;
            if let Ok(Some(latest)) = inner.record(&id).await {
                let changed = match deleted {
                    Ok(()) if text(&latest, "error").starts_with(&prefix) => {
                        Some(omit(&latest, &["error"]))
                    }
                    Ok(()) => None,
                    Err(error) => Some(latest.spread(vec![(
                        "error",
                        Js::Str(format!("{prefix}{}. Release the file lock; cleanup retries during scheduled upkeep or server recovery.", error.message)),
                    )])),
                };
                if let Some(changed) = changed {
                    if let Err(error) = inner.save(&changed).await {
                        inner.warn("save-trash", &error.message).await;
                    }
                }
            }
            drop(sandbox_lock);
            drop(running);
        });
    }

    /// Hourly upkeep: release what is idle for `idle_days` or finished, remove
    /// what was parked for too long, and drop unused shared clones. With
    /// `local_only`, only this server's own sandboxes. Answers the ids released.
    async fn sweep_idle(&self, idle_days: f64, local_only: bool) -> Done<Js> {
        let inner = &self.0;
        let now = inner.now().await?;
        let park_days = inner.settings().await?.park_days;
        let mut released = Vec::new();
        for record in inner.existing().await? {
            let (id, was) = (text(&record, "id"), status(&record));
            let left_out = local_only && record.prop("local") != Js::Bool(true);
            if left_out || inner.pending.has(&id) || was == "preparing" {
                continue;
            }
            let updated = text(&record, "updatedAt");
            let options = if was == "parked" {
                let parked = opt_text(&record, "parkedAt");
                if !rules::parked_expired(parked.as_deref(), &updated, &now, park_days) {
                    continue;
                }
                ReleaseOptions { force: true, park: "never", automatic: false }
            } else {
                let activity = inner.last_activity(&record, 0.0).await;
                if !rules::sandbox_idle(&updated, activity, &now, idle_days)
                    && !inner.ask("isResolved", &record).await.unwrap_or(false)
                {
                    continue;
                }
                ReleaseOptions { force: true, park: "if-work", automatic: true }
            };
            let _lock = inner.sandbox_locks.lock(&id).await;
            // A chat started meanwhile, or Git refused: try again next sweep.
            if self.release(&id, &options).await.is_ok() {
                released.push(id);
            }
        }
        let _ = inner.prepare_location().await;
        for location in inner.locations().await? {
            if let Err(error) = inner.collect_cache(&location).await {
                inner.warn("collect-cache", &error.message).await;
            }
            self.collect_trash(&location)?;
        }
        Ok(strings(released))
    }

    /// After a restart: a sandbox left `preparing` can't finish, so it fails
    /// and its half-made folder goes; shared clones forget missing worktrees.
    async fn recover(&self) -> Done<Js> {
        let inner = &self.0;
        for record in inner.existing().await? {
            if status(&record) != "preparing" || inner.pending.has(&text(&record, "id")) {
                continue;
            }
            let _ = remove_tree(&text(&record, "rootPath")).await;
            let failed = record.spread(vec![
                ("status", Js::str("failed")),
                ("error", Js::str("Preparing was interrupted by a server restart")),
                ("updatedAt", Js::Str(inner.now().await?)),
            ]);
            inner.save(&failed).await?;
        }
        let _ = inner.prepare_location().await;
        for location in inner.locations().await? {
            let clones = join(&location, &["repos"]);
            let clones = blocking(move || list_clones(Path::new(&clones)))
                .await?
                .map_err(|error| Refusal::from(error.to_string()))?;
            for clone in clones {
                let _ = inner.prune(&clone.to_string_lossy(), &[]).await;
            }
            self.collect_trash(&location)?;
        }
        Ok(Js::Undef)
    }

    /// Delete what earlier runs left in the trash: named sandbox folders only.
    fn collect_trash(&self, location: &str) -> Done<()> {
        let entries = rules::trash_entries(location).map_err(|e| Refusal::from(e.to_string()))?;
        for (id, path) in entries {
            self.delete_trash(&id, &path);
        }
        Ok(())
    }

    /// Keep one spare checkout per repo used lately: make the missing ones in
    /// the background and delete those no longer wanted or left half-made.
    async fn prewarm(&self) -> Done<Js> {
        let inner = &self.0;
        let _ = inner.prepare_location().await;
        let settings = inner.settings().await?;
        // New sandboxes only go to the current location, so spares elsewhere go.
        for location in inner.locations().await? {
            let enabled = settings.prewarm && location == settings.location;
            let records = inner.records().await?;
            let upkeep: Vec<_> = records.iter().map(upkeep_record).collect();
            let (now, at) = (inner.now().await?, location.clone());
            let (warming, days) = (inner.warming.keys(), settings.cache_days);
            let plan =
                blocking(move || rules::prewarm_plan(&at, enabled, &upkeep, &warming, &now, days))
                    .await?
                    .map_err(|error| Refusal::from(error.to_string()))?;
            for (file, spare) in plan.drop {
                if !inner.warming.has(&file) {
                    let _ = inner.drop_spare(&location, &file, &spare).await;
                }
            }
            for (record, repo) in plan.warm {
                let record = &records[record];
                self.warm_later(record, &repos(record)[repo]).await;
            }
        }
        Ok(Js::Undef)
    }

    /// Start making a spare for `repo` (as `record` set it up), unless one
    /// exists, is being made, or every slot is taken by someone waiting.
    async fn warm_later(&self, record: &Js, repo: &Js) {
        let inner = &self.0;
        let Ok(settings) = inner.settings().await else { return };
        let location = settings.location.clone();
        if !settings.prewarm || dirname(&text(record, "rootPath")) != location {
            return;
        }
        let Ok(clone) = rules::clone_path(&location, &text(repo, "url")) else { return };
        let file = rules::warm_state_path(&location, &clone);
        let Some(warming) = inner.warming.begin(&file) else { return };
        if exists(&file) {
            return;
        }
        let Some(slot) = inner.slots.try_take(settings.max_preparing) else { return };
        let (inner, record, repo) = (inner.clone(), record.clone(), repo.clone());
        tokio::spawn(async move {
            if let Err(error) = inner.warm(&settings, &clone, &file, &record, &repo).await {
                inner.warn("prewarm", &error.message).await;
            }
            drop(slot);
            drop(warming);
        });
    }
}

impl<H: Host + Send + Sync> Inner<H> {
    async fn ask_host(&self, op: &str, args: Vec<Js>) -> Done<Js> {
        Ok(self.host.call(op, args).await?)
    }

    /// A yes or no about a sandbox.
    async fn ask(&self, op: &str, record: &Js) -> Done<bool> {
        Ok(self.ask_host(op, vec![record.clone()]).await?.truthy())
    }

    async fn warn(&self, step: &str, message: &str) {
        let _ = self.host.call("warn", vec![Js::str(step), Js::str(message)]).await;
    }

    async fn now(&self) -> Done<String> {
        Ok(self.ask_host("now", vec![]).await?.js_string())
    }

    async fn settings(&self) -> Done<Settings> {
        let raw = self.ask_host("settings", vec![]).await?;
        let home = coc_base::paths::home_dir().unwrap_or_default();
        let cwd = std::env::current_dir().unwrap_or_default();
        let location = opt_text(&raw, "location");
        Ok(Settings {
            location: rules::resolve_location(&self.data_dir, location.as_deref(), &home, &cwd),
            max_sandboxes: raw.prop("maxSandboxes").to_number(),
            max_per_repo: opt_num(&raw, "maxPerRepo").unwrap_or(5.0),
            repo_limits: text(&raw, "repoLimits"),
            min_free_bytes: opt_num(&raw, "minFreeBytes").unwrap_or(0.0).max(0.0),
            max_busy: opt_num(&raw, "maxBusy"),
            min_available: opt_num(&raw, "minAvailableMemBytes"),
            prewarm: raw.prop("prewarm") == Js::Bool(true),
            max_preparing: opt_num(&raw, "maxPreparing").unwrap_or(2.0).max(1.0) as u64,
            park_days: opt_num(&raw, "parkDays"),
            cache_days: opt_num(&raw, "cacheDays"),
            checks_credentials: raw.prop("checksCredentials").truthy(),
            auth_hosts: string_list(&raw.prop("authHosts")),
        })
    }

    /// Find out the location, or refuse with the reason there is none.
    async fn prepare_location(&self) -> Done<Settings> {
        self.ask_host("prepareLocation", vec![])
            .await
            .map_err(|error| refuse(503, error.message))?;
        let settings = self.settings().await?;
        Ok(settings)
    }

    /// Every location that may hold sandboxes, clones or trash: the current
    /// one and those of sandboxes used not long ago, since the setting can change.
    async fn locations(&self) -> Done<Vec<String>> {
        let settings = self.settings().await?;
        let keep = 2.0 * settings.cache_days.unwrap_or(30.0) * DAY_MS;
        let since = rules::date_parse(&self.now().await?) - keep;
        let mut locations = vec![settings.location];
        for record in self.records().await? {
            let updated = rules::date_parse(&text(&record, "updatedAt"));
            if status(&record) != "removed" || updated >= since {
                locations.push(dirname(&text(&record, "rootPath")));
            }
        }
        Ok(unique(locations))
    }

    async fn records(&self) -> Done<Vec<Js>> {
        Ok(items(&self.ask_host("records", vec![]).await?).to_vec())
    }

    /// Sandboxes that still exist, parked ones included.
    async fn existing(&self) -> Done<Vec<Js>> {
        let mut records = self.records().await?;
        records.retain(|record| status(record) != "removed");
        Ok(records)
    }

    async fn record(&self, id: &str) -> Done<Option<Js>> {
        Ok(Some(self.ask_host("record", vec![Js::str(id)]).await?).filter(Js::truthy))
    }

    async fn save(&self, record: &Js) -> Done<()> {
        self.ask_host("putRecord", vec![record.clone()]).await.map(drop)
    }

    /// Note on the record why it was kept; answers the refusal.
    async fn keep(&self, record: &Js, message: &str) -> Done<Refusal> {
        self.save(&record.spread(vec![("error", Js::str(message))])).await?;
        Ok(refuse(409, message))
    }

    /// [`Self::keep`], and leave it alone for an hour when nobody asked for it.
    async fn keep_for_later(
        &self,
        record: &Js,
        options: &ReleaseOptions,
        message: &str,
    ) -> Done<Refusal> {
        if options.automatic {
            let activity = self.last_activity(record, f64::INFINITY).await;
            let until = rules::date_parse(&self.now().await?) + HOUR_MS;
            lock(&self.retry).insert(text(record, "id"), (until, activity));
        }
        self.keep(record, message).await
    }

    /// Latest activity in the sandbox: infinite while busy, `unknown` when the
    /// host cannot say.
    async fn last_activity(&self, record: &Js, unknown: f64) -> f64 {
        match self.ask_host("lastActivity", vec![record.clone()]).await {
            Ok(Js::Num(at)) => at,
            Ok(_) => f64::INFINITY,
            Err(_) => unknown,
        }
    }

    async fn assert_not_busy(&self, record: &Js, automatic: bool) -> Done<()> {
        if self.ask("isBusy", record).await? {
            return Err(refuse(409, "A chat in this sandbox is still running"));
        }
        if automatic && self.ask("isAutoBusy", record).await? {
            return Err(refuse(
                409,
                "A background command or terminal in this sandbox is still open",
            ));
        }
        Ok(())
    }

    async fn branch_merged(&self, args: Vec<Js>) -> ToolResult {
        let key = match args.as_slice() {
            [repo, branch] => format!("{}#{}", text(repo, "url"), branch.js_string()),
            _ => return Err(ToolError::new("branchMerged takes a repo and a branch")),
        };
        if lock(&self.merged).contains(&key) {
            return Ok(Js::Bool(true));
        }
        let merged = self.host.call("branchMerged", args).await? == Js::Bool(true);
        if merged {
            lock(&self.merged).insert(key);
        }
        Ok(Js::Bool(merged))
    }

    async fn git(&self, args: &[&str], cwd: &str) -> Done<String> {
        self.git_with(args, cwd, Js::Undef).await
    }

    async fn git_with(&self, args: &[&str], cwd: &str, options: Js) -> Done<String> {
        let args = Js::Arr(wsl::git_args(args, cwd)?.into_iter().map(Js::Str).collect());
        Ok(self.ask_host("git", vec![args, Js::str(cwd), options]).await?.js_string())
    }

    /// [`Self::git_with`], tried again after growing pauses while it fails
    /// only because another git holds or moved a ref or lock file of the
    /// shared clone. Any other failure is git's own; the last one says first
    /// that another git is using the clone. Never deletes a lock file: the git
    /// that made it does. Git runs with `LC_ALL=C`, so its texts can be read.
    async fn git_racing(&self, args: &[&str], cwd: &str, options: Js) -> Done<String> {
        let options = in_c_locale(options);
        let mut pauses = LOCK_RACE_PAUSES_MS.iter();
        loop {
            match self.git_with(args, cwd, options.clone()).await {
                Err(error) if lost_lock_race(&error.message) => match pauses.next() {
                    Some(&ms) => tokio::time::sleep(Duration::from_millis(ms)).await,
                    None => {
                        let message = format!("{LOCK_RACE_LOST}\n{}", error.message);
                        return Err(Refusal { message, ..error });
                    }
                },
                done => return done,
            }
        }
    }

    async fn free_bytes(&self, dir: &str) -> Option<f64> {
        match self.ask_host("freeBytes", vec![Js::str(dir)]).await {
            Ok(Js::Num(free)) => Some(free),
            _ => None,
        }
    }

    /// The options of git commands at `cwd` that reach the remote of `repo`.
    async fn network(&self, repo: &ParsedRepoUrl, cwd: &str) -> Result<Js, ToolError> {
        let options = network_options(repo, &self.host).await?;
        let git = wsl::Distro::of(cwd).and_then(|_| wsl::host_git());
        Ok(git.map_or(options.clone(), |git| wsl::with_credential_helper(&options, &git)))
    }

    /// Set up a new shared clone in WSL, for every sandbox made from it: this
    /// computer's sign-ins, and its commit author when the distribution has none.
    async fn configure_wsl_clone(&self, clone: &str) -> Done<()> {
        let git = wsl::Distro::of(clone).and_then(|_| wsl::host_git());
        let Some(git) = git else { return Ok(()) };
        let helper = wsl::credential_helper(&git);
        self.git(&["config", "credential.helper", &helper], clone).await?;
        for key in ["user.name", "user.email"] {
            let known = self.git(&["config", "--get", key], clone).await;
            if known.is_ok_and(|value| !js_trim(&value).is_empty()) {
                continue;
            }
            let git = git.clone();
            if let Some(value) = blocking(move || wsl::host_git_config(&git, key)).await? {
                self.git(&["config", key, &value], clone).await?;
            }
        }
        Ok(())
    }

    /// Limits and disk state; the server adds whether hosting is on.
    async fn capabilities(&self) -> Done<Js> {
        let settings = self.prepare_location().await?;
        let free = self.free_bytes(&settings.location).await;
        let active = self.active(&self.records().await?).len();
        let mut out = Js::obj(vec![
            ("maxSandboxes", Js::Num(settings.max_sandboxes)),
            ("activeSandboxes", Js::Num(active as f64)),
            ("maxPerRepo", Js::Num(settings.max_per_repo)),
            ("location", Js::Str(settings.location)),
        ]);
        if let Some(free) = free {
            out.set("freeBytes", Js::Num(free));
        }
        out.set("minFreeBytes", Js::Num(settings.min_free_bytes));
        Ok(out)
    }

    /// The machine's load and how many sandboxes work on it (preparing, or a
    /// chat queued or running).
    async fn host_load(&self, records: &[Js], settings: &Settings) -> Done<Js> {
        let machine = self.ask_host("machine", vec![]).await?;
        let mut busy = 0.0;
        for record in records {
            let working = match status(record).as_str() {
                "preparing" => true,
                "ready" => {
                    self.ask("isBusy", record).await.unwrap_or(false)
                        || self.ask("isAutoBusy", record).await.unwrap_or(false)
                }
                _ => false,
            };
            busy += f64::from(u8::from(working));
        }
        let cpus = machine.prop("cpus").to_number();
        let (max_busy, min) = rules::host_limits(cpus, settings.max_busy, settings.min_available);
        Ok(machine.spread(vec![
            ("busySandboxes", Js::Num(busy)),
            ("maxBusy", Js::Num(max_busy)),
            ("minAvailableMemBytes", Js::Num(min)),
        ]))
    }

    /// The repo URLs of each sandbox that takes a slot: not removed, and not
    /// parked unless it is being restored.
    fn active(&self, records: &[Js]) -> Vec<Vec<String>> {
        let restoring = lock(&self.restoring);
        records
            .iter()
            .filter(|record| match status(record).as_str() {
                "removed" => false,
                "parked" => restoring.contains(&text(record, "id")),
                _ => true,
            })
            .map(urls)
            .collect()
    }

    /// Refuse when the server, or any of the repos, has its maximum number of
    /// sandboxes. The admission lock is held until the new one counts.
    fn assert_capacity(&self, settings: &Settings, records: &[Js], wanted: &[String]) -> Done<()> {
        let refused = rules::admission_error(
            &self.active(records),
            settings.max_sandboxes,
            settings.max_per_repo,
            &settings.repo_limits,
            wanted,
        );
        refused.map_or(Ok(()), |message| Err(refuse(429, message)))
    }

    /// Bytes a checkout of `sha` takes, read from Git without touching disk.
    async fn checkout_size(&self, clone: &str, sha: &str) -> Done<f64> {
        let listed = self.git(&["ls-tree", "-r", "-l", "--full-tree", sha], clone).await?;
        Ok(rules::checkout_bytes(&listed))
    }

    /// Hold `bytes` for a checkout about to be written, or refuse when that
    /// leaves the disk with less than the reserve.
    async fn reserve(&self, settings: &Settings, location: &str, bytes: f64) -> Done<Held> {
        let free = self.free_bytes(location).await;
        let mut total = lock(&self.reserved);
        let refused = rules::disk_shortfall(free, *total, bytes, settings.min_free_bytes, location);
        if let Some(refused) = refused {
            return Err(refused.into());
        }
        *total += bytes;
        Ok(Held { total: self.reserved.clone(), bytes })
    }

    /// The commit of a branch, tag or commit, or of the remote's default branch.
    async fn resolve_base(&self, clone: &str, base_ref: Option<&str>) -> Done<String> {
        let args = Js::obj(vec![("clone", Js::str(clone)), ("baseRef", Js::opt_str(base_ref))]);
        Ok(worktrees::resolve_base(&args, &CheckoutHost(self)).await?.js_string())
    }

    /// The shared bare clone for a URL, cloned on first use and fetched otherwise.
    async fn ensure_clone(&self, location: &str, parsed: &ParsedRepoUrl) -> Done<String> {
        let clone = rules::clone_path(location, &parsed.url)?;
        let _lock = self.clone_locks.lock(&clone).await;
        let network = self.network(parsed, location).await?;
        let fetch = ["fetch", "--quiet", "origin"];
        if !exists(&join(&clone, &["HEAD"])) {
            remove_tree(&clone).await?;
            let parent = dirname(&clone);
            make_dirs(&parent)?;
            let args = ["clone", "--quiet", "--bare", "--", &parsed.url, &clone];
            self.git_with(&args, &parent, network.clone()).await.map_err(|error| {
                match crate::github::response::git_rate_limit_message(&parsed.url, &error.message) {
                    Some(message) => refuse(429, message),
                    None => error,
                }
            })?;
            // A bare clone maps branches onto local branches; track them as
            // remote-tracking refs instead so fetches never touch sandbox branches.
            let tracked = "+refs/heads/*:refs/remotes/origin/*";
            self.git(&["config", "remote.origin.fetch", tracked], &clone).await?;
            self.configure_wsl_clone(&clone).await?;
            let key = join(&clone, &[rules::CLONE_KEY_FILE]);
            fs::write(&key, format!("{}\n", rules::key_of(parsed)))
                .map_err(|e| node_error(&e, "open", Some(&key), None))?;
        }
        // An agent's fetch or push in a sandbox may be writing the same refs.
        self.git_racing(&fetch, &clone, network).await.map_err(|error| {
            match crate::github::response::git_rate_limit_message(&parsed.url, &error.message) {
                Some(message) => refuse(429, message),
                None => error,
            }
        })?;
        Ok(clone)
    }

    /// `git worktree add` under the clone's lock: on a new `branch`, or detached.
    async fn add_worktree(
        &self,
        clone: &str,
        target: &str,
        base: &str,
        branch: Option<&str>,
    ) -> Done<()> {
        let _lock = self.clone_locks.lock(clone).await;
        let args = worktree_add_args(target, base, branch);
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let options = Js::obj(vec![("timeout", Js::Num(WORKTREE_TIMEOUT_MS))]);
        self.git_with(&args, clone, options).await.map(drop)
    }

    async fn prune(&self, clone: &str, more: &[&str]) -> Done<()> {
        let _lock = self.clone_locks.lock(clone).await;
        let args = [&["worktree", "prune"], more].concat();
        self.git(&args, clone).await.map(drop)
    }

    /// Clone, check out and set up the planned repos; answers their records.
    async fn check_out(
        &self,
        sandbox: &mut Js,
        planned: &[Planned],
        steps: &mut Steps,
        warm: Option<(usize, WarmSpare)>,
    ) -> Done<Vec<Js>> {
        let root = text(sandbox, "rootPath");
        let location = dirname(&root);
        let branch = text(sandbox, "branch");
        make_dirs(&root)?;
        let mut resolved = Vec::new();
        for repo in planned {
            let cloned = rules::clone_path(&location, &repo.parsed.url)?;
            let step = if exists(&join(&cloned, &["HEAD"])) { "fetch" } else { "clone" };
            let name = Some(repo.name.as_str());
            let clone =
                steps.time(step, name, self.ensure_clone(&location, &repo.parsed), never).await?;
            let base = async {
                let sha = self.resolve_base(&clone, repo.base_ref.as_deref()).await?;
                let size = self.checkout_size(&clone, &sha).await?;
                Ok((sha, size))
            };
            let (sha, size) = steps.time("base", name, base, never).await?;
            resolved.push((clone, sha, size));
        }
        let size: f64 = resolved.iter().map(|(_, _, size)| size).sum();
        // The spare's checkout is already on disk.
        let on_disk = warm.as_ref().map_or(0.0, |(index, _)| resolved[*index].2);
        let settings = self.settings().await?;
        let held = self.reserve(&settings, &location, size - on_disk).await?;
        let mut checked_out = repos(sandbox);
        let mut claimed = None;
        for (index, repo) in planned.iter().enumerate() {
            let (clone, sha, _) = &resolved[index];
            let target = text(&checked_out[index], "path");
            let name = Some(repo.name.as_str());
            let branch = (!repo.read_only).then_some(branch.as_str());
            let spare = warm.as_ref().filter(|(at, _)| *at == index).map(|(_, spare)| spare);
            let mut took = false;
            if let Some(spare) = spare {
                let claim =
                    async { Ok(self.claim_spare(clone, spare, &target, sha, branch).await) };
                took = steps.time("warm", name, claim, never).await?;
                claimed = took.then_some((index, spare));
            }
            if !took {
                let add = self.add_worktree(clone, &target, sha, branch);
                steps.time("worktree", name, add, never).await?;
            }
            checked_out[index].set("baseSha", Js::str(sha));
        }
        drop(held);
        for (index, repo) in planned.iter().enumerate() {
            let spare = claimed.filter(|(at, _)| *at == index).map(|(_, spare)| spare);
            checked_out[index] =
                self.set_up(&checked_out[index], repo, sandbox, steps, spare).await;
        }
        sandbox.set("sizeBytes", Js::Num(size));
        let finish = self.ask_host("onPrepared", vec![sandbox.clone()]);
        steps.time("finish", None, finish, never).await?;
        Ok(checked_out)
    }

    /// Init submodules, copy the repo's ignored files in, then run its setup
    /// command. Failures are recorded on the repo, not raised.
    async fn set_up(
        &self,
        repo: &Js,
        planned: &Planned,
        sandbox: &Js,
        steps: &mut Steps,
        spare: Option<&WarmSpare>,
    ) -> Js {
        let mut next = repo.clone();
        let (path, name) = (text(repo, "path"), text(repo, "name"));
        let name = Some(name.as_str());
        if exists(&join(&path, &[".gitmodules"])) {
            let location = dirname(&text(sandbox, "rootPath"));
            let init = async {
                let clone = rules::clone_path(&location, &planned.parsed.url)?;
                self.init_submodules(&clone, &path, &planned.parsed).await
            };
            if let Err(error) = steps.time("submodules", name, init, never).await {
                self.warn("submodules", &format!("{path}: {}", error.message)).await;
            }
        }
        let mut copy_error = None;
        if let Some(copy) = &planned.copy {
            match steps.time("copy", name, self.copy_ignored(copy, &path, sandbox), never).await {
                Ok(copied) => next.set("copied", strings(copied)),
                Err(error) => copy_error = Some(rules::copy_error_message(&error.message)),
            }
        }
        // A spare set up on this very commit, with this command and environment, needs no second run.
        let command = planned.setup_command.as_deref();
        let warm = rules::reusable_warm_setup(
            spare.and_then(|spare| spare.setup.as_ref()),
            spare.and_then(|spare| spare.base_sha.as_deref()),
            spare.and_then(|spare| spare.environment_id.as_deref()),
            opt_text(repo, "baseSha").as_deref(),
            command,
            opt_text(sandbox, "environmentId").as_deref(),
        );
        let mut run = None;
        if let Some(command) = command.filter(|_| warm.is_none()) {
            let setup = async { Ok(self.run_setup(command, &path, sandbox).await) };
            run = steps.time("setup", name, setup, |(ok, _)| !ok).await.ok();
        }
        let run = run.as_ref().map(|(ok, output)| (*ok, output.as_str()));
        let setup = rules::setup_outcome(command, copy_error.as_deref(), warm.as_ref(), run);
        if let Some(setup) = setup {
            next.set("setup", setup_js(&setup));
        }
        next
    }

    async fn run_setup(&self, command: &str, path: &str, sandbox: &Js) -> (bool, String) {
        let args = vec![Js::str(command), Js::str(path), sandbox.clone()];
        match self.ask_host("runSetup", args).await {
            Ok(run) => (run.prop("ok").truthy(), text(&run, "output")),
            Err(error) => (false, error.message),
        }
    }

    /// `git submodule update --init --recursive` in a checkout that has any,
    /// under the clone's lock since it writes the clone's module store.
    async fn init_submodules(
        &self,
        clone: &str,
        checkout: &str,
        parsed: &ParsedRepoUrl,
    ) -> Done<()> {
        let Some(args) = submodule_update_args(checkout) else { return Ok(()) };
        let mut options = match self.network(parsed, checkout).await {
            Ok(options) => options,
            Err(_) => Js::obj(vec![("network", Js::Bool(true))]),
        };
        options.set("timeout", Js::Num(SUBMODULE_TIMEOUT_MS));
        let _lock = self.clone_locks.lock(clone).await;
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        // The module store is shared: an agent's git may be fetching into it.
        self.git_racing(&args, checkout, options).await.map(drop)
    }

    /// Copy the ignored entries that match the patterns into `target`, never
    /// over existing files or ones saved for a restore.
    async fn copy_ignored(
        &self,
        source: &CopySource,
        target: &str,
        sandbox: &Js,
    ) -> Done<Vec<String>> {
        let args = ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"];
        let listed = self.git(&args, &source.from).await?;
        let saved = local_files::saved_paths(&self.data_dir, &text(sandbox, "id"))?;
        let root = text(sandbox, "rootPath");
        let (source, target) = (source.clone(), target.to_owned());
        let copy = move || {
            let mut copied = Vec::new();
            for name in rules::copy_candidates(&listed, &source.patterns) {
                let to = join(&target, &[&name]);
                let inside = relative("", &root, &to);
                if saved.iter().any(|file| local_files::overlaps(&inside, file)) || exists(&to) {
                    continue;
                }
                make_dirs(&dirname(&to))?;
                wsl::copy_entry(&join(&source.from, &[&name]), &to)?;
                copied.push(name);
                if copied.len() >= rules::MAX_COPIED {
                    break;
                }
            }
            Ok(copied)
        };
        blocking(copy).await?
    }

    /// Check out one of a ready sandbox's available repos into its folder, on
    /// the sandbox branch, and set it up. One already there changes nothing.
    async fn add_repo(&self, id: &str, repo: &Js, copy: &Js) -> Done<Js> {
        let wanted = if let Js::Str(repo) = repo { js_trim(repo) } else { "" };
        if wanted.is_empty() {
            return Err(refuse(400, "repo is required"));
        }
        let _lock = self.sandbox_locks.lock(id).await;
        let record = self.record(id).await?.filter(|record| status(record) != "removed");
        let record = record.ok_or_else(|| not_found(id))?;
        let matches = |repo: &&Js| {
            text(repo, "name").to_lowercase() == wanted.to_lowercase()
                || same_repo_url(&text(repo, "url"), wanted)
        };
        let answer = |sandbox: &Js, repo: &Js, added: bool| {
            Js::obj(vec![
                ("sandbox", sandbox.clone()),
                ("repo", repo.clone()),
                ("added", Js::Bool(added)),
            ])
        };
        if let Some(existing) = repos(&record).iter().find(matches) {
            return Ok(answer(&record, existing, false));
        }
        if status(&record) != "ready" {
            return Err(refuse(409, "The sandbox is not ready"));
        }
        let root = text(&record, "rootPath");
        let available = record.prop("available");
        let Some(entry) = items(&available).iter().find(matches) else {
            let names: Vec<String> =
                items(&available).iter().map(|repo| text(repo, "name")).collect();
            let rest = if names.is_empty() {
                ", and it has none left to add".to_owned()
            } else {
                format!("; it can add {}", names.join(", "))
            };
            return Err(refuse(
                404,
                format!("\"{wanted}\" is not one of this sandbox's repos{rest}"),
            ));
        };
        let planned = Planned {
            parsed: parse(&text(entry, "url")).map_err(|error| refuse(400, error))?,
            name: text(entry, "name"),
            base_ref: opt_text(entry, "baseRef"),
            read_only: read_only(entry),
            setup_command: opt_text(entry, "setupCommand"),
            copy: CopySource::read(copy),
        };
        let location = dirname(&root);
        let clone = self.ensure_clone(&location, &planned.parsed).await?;
        let sha = self.resolve_base(&clone, planned.base_ref.as_deref()).await?;
        let size = self.checkout_size(&clone, &sha).await?;
        let held = self.reserve(&self.settings().await?, &location, size).await?;
        let target = join(&root, &[&planned.name]);
        let branch = text(&record, "branch");
        let branch = (!planned.read_only).then_some(branch.as_str());
        self.add_worktree(&clone, &target, &sha, branch).await?;
        drop(held);
        let mut added = planned.to_js(Some(target), false);
        added.set("baseSha", Js::Str(sha));
        let added = self.set_up(&added, &planned, &record, &mut Steps::default(), None).await;

        let latest = self.record(id).await?.unwrap_or(record);
        let mut all = repos(&latest);
        all.push(added.clone());
        let mut rest = items(&latest.prop("available")).to_vec();
        rest.retain(|repo| text(repo, "name") != planned.name);
        let mut next = latest.spread(vec![("repos", Js::Arr(all))]);
        if rest.is_empty() {
            next.remove("available");
        } else {
            next.set("available", Js::Arr(rest));
        }
        if let Some(before) = opt_num(&latest, "sizeBytes") {
            next.set("sizeBytes", Js::Num(before + size));
        }
        next.set("updatedAt", Js::Str(self.now().await?));
        self.save(&next).await?;
        Ok(answer(&next, &added, true))
    }

    /// Housekeeping once a closed sandbox's folder has moved.
    async fn after_move(&self, record: &Js, checkpoint: &Js, location: &str) -> Done<()> {
        let mut clones = Vec::new();
        for url in urls(record) {
            clones.push(rules::clone_path(location, &url)?);
        }
        for clone in unique(clones) {
            if exists(&clone) {
                self.prune(&clone, &["--expire", "now"]).await?;
            }
        }
        self.ask_host("onRemoved", vec![checkpoint.clone()]).await.map(drop)
    }

    /// `ensureReady`, `restore` (a parked one) or `revive` (a removed one).
    async fn make_ready(&self, op: &str, id: &str) -> Done<Js> {
        let _lock = self.sandbox_locks.lock(id).await;
        let record = self.record(id).await?.ok_or_else(|| not_found(id))?;
        if record.prop("moved").truthy() {
            return Err(refuse(409, moving::MOVED));
        }
        let present = op == "ensureReady" && exists(&text(&record, "rootPath"));
        let operation = if op == "ensureReady" { "ensure-ready" } else { op };
        match lifecycle_route(operation, &status(&record), present) {
            LifecycleRoute::NotFound => Err(not_found(id)),
            LifecycleRoute::Ready => Ok(record),
            LifecycleRoute::RestoreParked => self.restore_parked(id).await,
            LifecycleRoute::ReviveRemoved => self.revive_removed(id).await,
            LifecycleRoute::RecoverMissingReady => {
                let now = Js::Str(self.now().await?);
                self.save(&record.spread(vec![("status", Js::str("removed")), ("updatedAt", now)]))
                    .await?;
                self.revive_removed(id).await
            }
            LifecycleRoute::InvalidState => Err(refuse(
                409,
                if op == "revive" {
                    "Only a removed sandbox can be brought back"
                } else {
                    "Only a parked sandbox can be restored"
                },
            )),
            LifecycleRoute::NotReady => {
                let error = record.prop("error");
                let known = !error.is_nullish();
                Err(refuse(
                    409,
                    if known { error.js_string() } else { "The sandbox is not ready".to_owned() },
                ))
            }
        }
    }

    /// Recreate a parked sandbox's worktrees from its kept branches.
    async fn restore_parked(&self, id: &str) -> Done<Js> {
        let record = self.record(id).await?.filter(|record| status(record) != "removed");
        let mut record = record.ok_or_else(|| not_found(id))?;
        if status(&record) != "parked" {
            return Err(refuse(409, "Only a parked sandbox can be restored"));
        }
        let root = text(&record, "rootPath");
        let placed = repos(&record).into_iter().map(|repo| {
            let path = join(&root, &[&text(&repo, "name")]);
            repo.spread(vec![("path", Js::Str(path))])
        });
        let placed: Vec<Js> = placed.collect();
        record.set("repos", Js::Arr(placed.clone()));
        let mut parsed = Vec::new();
        for url in urls(&record) {
            parsed.push(parse(&url).map_err(|error| refuse(400, error))?);
        }
        let _restoring = {
            let _admission = self.admission.lock().await;
            let wanted: Vec<String> = parsed.iter().map(|repo| repo.url.clone()).collect();
            let settings = self.settings().await?;
            self.assert_capacity(&settings, &self.records().await?, &wanted)?;
            lock(&self.restoring).insert(id.to_owned());
            Restoring { ids: self.restoring.clone(), id: id.to_owned() }
        };
        let restore = async {
            let size = self.restore_checkouts(&record, &placed, &parsed).await?;
            let (data_dir, at, of) = (self.data_dir.clone(), root.clone(), id.to_owned());
            let conflicts =
                blocking(move || local_files::restore(&data_dir, &of, &at)).await?.map_err(
                    |_| "Could not restore saved local files; the private copy was kept".to_owned(),
                )?;
            self.ask_host("onPrepared", vec![record.clone()]).await?;
            local_files::remove(&self.data_dir, id)?;
            let mut restored = omit(&record, &["parkedAt", "keptBranches", "error"]).spread(vec![
                ("status", Js::str("ready")),
                ("sizeBytes", Js::Num(size)),
                ("updatedAt", Js::Str(self.now().await?)),
            ]);
            let error = opt_text(&record, "error");
            if conflicts {
                let message =
                    "Some saved local files were not restored and remain in private storage.";
                restored.set("error", Js::str(message));
            } else if let Some(error) = error.filter(|e| !e.starts_with(POST_MOVE_ERROR)) {
                restored.set("error", Js::Str(error));
            }
            self.save(&restored).await?;
            Ok::<_, Refusal>(restored)
        };
        restore.await.map_err(|error| {
            let message = rules::js_slice_head(&error.message, 2000);
            refuse(500, format!("Restoring the sandbox failed: {message}"))
        })
    }

    /// Put each repo's worktree back; answers their size.
    async fn restore_checkouts(
        &self,
        record: &Js,
        placed: &[Js],
        parsed: &[ParsedRepoUrl],
    ) -> Done<f64> {
        let root = text(record, "rootPath");
        let location = dirname(&root);
        rules::prepare_root(&root)?;
        let mut size = 0.0;
        for (repo, parsed) in placed.iter().zip(parsed) {
            let path = text(repo, "path");
            if exists(&path)
                && !rules::is_inside(&rules::real_path(&path), &rules::real_path(&root))
            {
                return Err("A checkout resolves outside the sandbox".to_owned().into());
            }
            let clone = rules::clone_path(&location, &text(repo, "url"))?;
            let name = if read_only(repo) {
                opt_text(repo, "baseSha").unwrap_or_else(|| "HEAD".to_owned())
            } else {
                text(record, "branch")
            };
            let clone_lock = self.clone_locks.lock(&clone).await;
            if exists(&join(&path, &[".git"])) {
                let args = Js::obj(vec![
                    ("path", Js::str(&path)),
                    ("clone", Js::str(&clone)),
                    ("ref", Js::str(&name)),
                    ("readOnly", Js::Bool(read_only(repo))),
                ]);
                worktrees::check_existing(&args, &CheckoutHost(self)).await?;
            } else {
                self.git(&["worktree", "prune"], &clone).await?;
                let mut args = vec!["worktree", "add"];
                args.extend(read_only(repo).then_some("--detach"));
                args.extend([path.as_str(), name.as_str()]);
                let options = Js::obj(vec![("timeout", Js::Num(WORKTREE_TIMEOUT_MS))]);
                self.git_with(&args, &clone, options).await?;
            }
            drop(clone_lock);
            if let Err(error) = self.init_submodules(&clone, &path, parsed).await {
                self.warn("submodules", &format!("{path}: {}", error.message)).await;
            }
            size += self.checkout_size(&clone, &name).await.unwrap_or(0.0);
        }
        Ok(size)
    }

    async fn has_commit(&self, clone: &str, name: &str) -> bool {
        let name = format!("{name}^{{commit}}");
        let found = self.git(&["rev-parse", "--verify", "--quiet", &name], clone).await;
        found.is_ok_and(|sha| !js_trim(&sha).is_empty())
    }

    /// Bring back a sandbox that was removed for good: each writable repo's
    /// branch comes from the shared clone, or from the remote when it was
    /// pushed. Refused (410) when it is gone from both.
    async fn revive_removed(&self, id: &str) -> Done<Js> {
        let record = self.record(id).await?.ok_or_else(|| not_found(id))?;
        if status(&record) != "removed" {
            return Err(refuse(409, "Only a removed sandbox can be brought back"));
        }
        let root = text(&record, "rootPath");
        let location = dirname(&root);
        let branch = text(&record, "branch");
        let (local, remote) =
            (format!("refs/heads/{branch}"), format!("refs/remotes/origin/{branch}"));
        let mut missing = Vec::new();
        for repo in repos(&record) {
            let url = text(&repo, "url");
            let parsed = parse(&url).map_err(|error| refuse(400, error))?;
            let clone = rules::clone_path(&location, &url)?;
            let needed = if read_only(&repo) {
                opt_text(&repo, "baseSha").unwrap_or_else(|| "HEAD".to_owned())
            } else {
                local.clone()
            };
            if exists(&join(&clone, &["HEAD"])) && self.has_commit(&clone, &needed).await {
                continue;
            }
            let clone = self.ensure_clone(&location, &parsed).await?;
            if read_only(&repo) || self.has_commit(&clone, &local).await {
                continue;
            }
            if self.has_commit(&clone, &remote).await {
                let _lock = self.clone_locks.lock(&clone).await;
                self.git(&["branch", &branch, &remote], &clone).await?;
                continue;
            }
            missing.push(text(&repo, "name"));
        }
        if !missing.is_empty() {
            return Err(refuse(410, format!("This chat's sandbox was deleted and its branch {branch} is gone from {} (it was never pushed). Start a new chat to continue.", missing.join(", "))));
        }
        let now = self.now().await?;
        self.save(&record.spread(vec![
            ("status", Js::str("parked")),
            ("parkedAt", Js::str(&now)),
            ("updatedAt", Js::Str(now)),
        ]))
        .await?;
        let restored = self.restore_parked(id).await;
        if restored.is_err() {
            let now = Js::Str(self.now().await?);
            self.save(&record.spread(vec![("updatedAt", now)])).await?;
        }
        restored
    }

    /// Remove shared clones no sandbox uses that were last used long ago.
    async fn collect_cache(&self, location: &str) -> Done<()> {
        let records: Vec<_> = self.records().await?.iter().map(upkeep_record).collect();
        let (at, busy, now) = (location.to_owned(), self.clone_locks.busy(), self.now().await?);
        let days = self.settings().await?.cache_days;
        let drop = blocking(move || rules::cache_to_drop(&at, &records, &busy, &now, days))
            .await?
            .map_err(|error| Refusal::from(error.to_string()))?;
        for clone in drop {
            if !self.clone_locks.busy().contains(&clone) {
                let _lock = self.clone_locks.lock(&clone).await;
                remove_tree(&clone).await?;
            }
        }
        Ok(())
    }

    /// Take the ready spare of the first planned repo that has one. The
    /// admission lock is held, and deleting its state file claims it.
    async fn take_spare(
        &self,
        settings: &Settings,
        planned: &[Planned],
    ) -> Done<Option<(usize, WarmSpare)>> {
        if !settings.prewarm {
            return Ok(None);
        }
        let wanted: Vec<(String, String)> =
            planned.iter().map(|repo| (repo.parsed.url.clone(), repo.name.clone())).collect();
        let warming = self.warming.keys();
        for found in rules::spare_candidates(&settings.location, &wanted, &warming) {
            if self.record(&found.spare.id).await?.is_none() && rules::claim_spare_file(&found.file)
            {
                return Ok(Some((found.index, found.spare)));
            }
        }
        Ok(None)
    }

    /// Turn a taken spare into the sandbox's checkout: hard reset onto the
    /// base, untracked files removed unless ignored, so dependencies stay.
    /// False when it is unusable; its folder is then gone.
    async fn claim_spare(
        &self,
        clone: &str,
        spare: &WarmSpare,
        target: &str,
        base: &str,
        branch: Option<&str>,
    ) -> bool {
        let cwd = std::env::current_dir().unwrap_or_default().to_string_lossy().into_owned();
        if resolve(&cwd, &[&spare.path]) != resolve(&cwd, &[target]) || !exists(target) {
            return false;
        }
        let _lock = self.clone_locks.lock(clone).await;
        let reset = async {
            let mut checkout = vec!["checkout", "--force", "--quiet"];
            match branch {
                Some(branch) => checkout.extend(["-B", branch]),
                None => checkout.push("--detach"),
            }
            checkout.push(base);
            self.git(&checkout, target).await?;
            self.git(&["reset", "--hard", "--quiet", base], target).await?;
            self.git(&["clean", "-fd", "--quiet"], target).await
        };
        if reset.await.is_ok() {
            return true;
        }
        if remove_tree(target).await.is_ok() {
            let _ = self.git(&["worktree", "prune"], clone).await;
            // The checkout may have made the branch already; a fresh worktree makes it again.
            if let Some(branch) = branch {
                let _ = self.git_racing(&["branch", "-D", branch], clone, Js::Undef).await;
            }
        }
        false
    }

    /// Check out the default branch for a future sandbox and run the repo's
    /// setup command there.
    async fn warm(
        &self,
        settings: &Settings,
        clone: &str,
        file: &str,
        record: &Js,
        repo: &Js,
    ) -> Done<()> {
        let location = &settings.location;
        let Ok(parsed) = parse(&text(repo, "url")) else { return Ok(()) };
        let id = new_id();
        let mut spare = WarmSpare {
            path: join(location, &[&id, &parsed.name]),
            id,
            url: parsed.url.clone(),
            name: parsed.name.clone(),
            state: "warming".into(),
            environment_id: opt_text(record, "environmentId"),
            created_at: self.now().await?,
            base_sha: None,
            setup: None,
        };
        let write = |spare: &WarmSpare| {
            rules::write_spare(file, spare).map_err(|error| Refusal::from(error.to_string()))
        };
        write(&spare)?;
        let made = async {
            self.ensure_clone(location, &parsed).await?;
            let sha = self.resolve_base(clone, None).await?;
            let size = self.checkout_size(clone, &sha).await?;
            let free = self.free_bytes(location).await;
            let held = *lock(&self.reserved);
            if free.is_some_and(|free| !rules::fits_disk(free, held, size, settings.min_free_bytes))
            {
                return Err("Not enough disk space for a spare checkout".to_owned().into());
            }
            make_dirs(&dirname(&spare.path))?;
            self.add_worktree(clone, &spare.path, &sha, None).await?;
            if let Err(error) = self.init_submodules(clone, &spare.path, &parsed).await {
                self.warn("submodules", &format!("{}: {}", spare.path, error.message)).await;
            }
            let mut setup = None;
            if let Some(command) = opt_text(&repo.prop("setup"), "command") {
                let (ok, output) = self.run_setup(&command, &spare.path, record).await;
                setup = rules::setup_outcome(Some(&command), None, None, Some((ok, &output)));
            }
            Ok::<_, Refusal>((sha, setup))
        };
        match made.await {
            // A spare taken meanwhile (its state file gone) is no longer ours to finish.
            Ok(_) if !exists(file) => Ok(()),
            Ok((sha, setup)) => {
                spare.state = "ready".into();
                spare.base_sha = Some(sha);
                spare.setup = setup;
                write(&spare)
            }
            Err(error) => {
                let _ = self.drop_spare(location, file, &spare).await;
                Err(error)
            }
        }
    }

    /// Delete a spare's checkout, with its sandbox folder, and its state file.
    async fn drop_spare(&self, location: &str, file: &str, spare: &WarmSpare) -> Done<()> {
        remove_tree(file).await?;
        if self.record(&spare.id).await?.is_some() {
            return Ok(());
        }
        let Some(root) = rules::spare_root(location, spare) else { return Ok(()) };
        remove_tree(&root).await?;
        if let Ok(clone) = rules::clone_path(location, &spare.url) {
            if exists(&clone) {
                let _ = self.prune(&clone, &[]).await;
            }
        }
        Ok(())
    }
}
