//! What the sandboxes need of a Node server, answered here when none runs
//! (`without_node`): their settings, what their chats do, the setup commands,
//! this server's Git sign-ins, their hidden repos, their pull requests, and the
//! chats of one that closes or goes. Node's words for it are in coc's
//! `sandboxFrontRegistration` (`server/rpc/sandbox-service.ts`), whose answers
//! come from `server/sandboxes/sandbox-service.ts`.
//!
//! A sandbox closes on its own only when these answers say that nobody uses it.
//! So one that can't be read is an error here, never a no.
//!
//! [`OwnSandboxes::follow_changes`] tells the pages, and the server that a
//! sandbox was made for (coc's `server/peers/sandbox-changes.ts`), when a chat
//! in one changes. What the chat did is noted when its turn ends: the pull
//! requests it opened, and the commits it did not push.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};

use bytes::Bytes;
use coc_base::exec::{exec_file, ExecOptions};
use coc_base::logging::hostname;
use coc_base::paths::is_wsl_unc_path;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::llm_tools::{Host, HostFuture, ToolError, ToolResult};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file::read as read_group;
use coc_native_core::sandbox_manager::disk_free_bytes;
use coc_native_core::sandboxes::{chats, run};
use coc_native_core::saved_environments;
use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::{
    get_all_processes_json, get_process_head_json, get_workspaces_json, register_workspace_json,
};
use coc_native_core::store::workspace::remove_workspace;
use futures_util::future::BoxFuture;
use serde_json::{json, Value};
use tokio::sync::broadcast::error::RecvError;

use crate::chat_messages::values::text;
use crate::credentials::{AccountScope, TokenStoreScope};
use crate::own_changes::OwnChanges;
use crate::own_peers::SANDBOXES_CHANGED;
use crate::pull_request_opener::Opener;
use crate::rpc::Upstream;
use crate::sandbox_setup;
use crate::sandbox_wsl::SandboxWsl;
use crate::sandboxes::{EngineHost, Sandboxes, RECORDS_KEY};
use crate::services::chat_service::DELETE_CHAT;
use crate::services::opened_pull_requests::{opened_by, reason};
use crate::services::sandbox_messages::items;
use crate::services::sandbox_reads::{rule, rule_at, sandbox_record, Reads, Store};
use crate::services::sandbox_service::{blocking, chat_facts, read_records};
use crate::services::sandbox_threads::pull_request_read;
use crate::services::server_info::server_name;
use crate::services::{Answer, Code, Codec, Registry};
use crate::stores::Stores;
use crate::transforms::Transforms;
use crate::turn_end::to_value;
use crate::wsl_agent::WslAgents;

const SANDBOX_PREFIX: &str = "sandbox-";
/// The server that runs the threads of this server's own projects here.
const LOCAL: &str = "local";
/// Changes this close together go to another server as one.
const TELL_AFTER: Duration = Duration::from_secs(1);
const LOCAL_LABEL: &str = "This computer";
/// The Git hosts whose sign-in a sandbox host tells of.
const GIT_HOSTS: [&str; 2] = ["github.com", "dev.azure.com"];
const GB: f64 = 1024.0 * 1024.0 * 1024.0;
/// How long a sign-in counts as looked at.
const SIGN_IN_KEPT: Duration = Duration::from_secs(60);
/// How long the state of a pull request that no sandbox tracks counts as read.
const STATE_KEPT: Duration = Duration::from_secs(60);
/// How long stopped chats get to end.
const STOP_WAIT: Duration = Duration::from_secs(10);
const STOP_LOOK: Duration = Duration::from_millis(200);
/// How long a result waits for more of its kind
/// (`DEFAULT_THREAD_RESULT_BATCHING` in coc's `thread-run-reports.ts`).
const RESULTS_QUIET_MS: f64 = 60_000.0;
/// The time the model gets for the words of a pull request.
const WORDS_LIMIT: Duration = Duration::from_secs(60);
/// The ended turns that are known to be noted.
const NOTED_MAX: usize = 1000;

/// Stops the chat it is given.
pub type StopChat<'a> = dyn Fn(String) -> BoxFuture<'a, Result<(), String>> + Send + Sync + 'a;

#[derive(Clone)]
pub struct OwnSandboxes(Arc<Inner>);

struct Inner {
    stores: Stores,
    sandboxes: Sandboxes,
    /// The calls this process serves, known once it does.
    served: Arc<OnceLock<Registry>>,
    data_dir: String,
    identity: String,
    opener: Opener,
    changes: Arc<OwnChanges>,
    wsl: SandboxWsl,
    signed_in: Mutex<HashMap<String, (Instant, Js)>>,
    /// By pull request, when its state was read last; `None` while it is read.
    pull_requests: Mutex<HashMap<String, Option<Instant>>>,
    /// By chat, when the turn ended whose work was noted last.
    noted: Mutex<HashMap<String, String>>,
    /// The servers to be told within [`TELL_AFTER`] that their sandboxes changed.
    to_tell: Mutex<HashSet<String>>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

fn needs_node(what: &str) -> String {
    format!("this CoC server runs without Node, which {what} still needs")
}

/// The id of the sandbox that is behind the hidden repo `workspace`.
fn sandbox_of(workspace: &str) -> Option<&str> {
    workspace.strip_prefix(SANDBOX_PREFIX).filter(|id| !id.is_empty())
}

/// The other server that a sandbox here was made for.
fn made_for(record: &Js) -> Option<String> {
    let origin = record.prop("origin").prop("server");
    (origin.truthy() && !record.prop("local").truthy()).then(|| origin.js_string())
}

fn writable_without_pull_request(record: &Js) -> bool {
    items(&record.prop("repos"))
        .iter()
        .any(|repo| !repo.prop("readOnly").truthy() && !repo.prop("pullRequest").truthy())
}

/// Free space for `folder`. A WSL distribution's disk is a file of this
/// computer that grows, so the smaller of the two counts.
fn free_bytes(folder: &str) -> Result<Option<f64>, String> {
    let free = disk_free_bytes(folder).map_err(|error| error.to_string())?;
    let home = coc_base::paths::home_dir().filter(|_| is_wsl_unc_path(folder));
    let host = home.and_then(|home| disk_free_bytes(&home.to_string_lossy()).ok().flatten());
    Ok(match (free, host) {
        (Some(free), Some(host)) => Some(free.min(host)),
        (free, host) => free.or(host),
    })
}

impl OwnSandboxes {
    /// `None` unless this process owns the sandboxes.
    pub fn new(
        stores: &Stores,
        served: Arc<OnceLock<Registry>>,
        changes: Arc<OwnChanges>,
        (data_dir, identity): (String, String),
    ) -> Option<Self> {
        Some(Self(Arc::new(Inner {
            sandboxes: stores.sandboxes.clone()?,
            stores: stores.clone(),
            served,
            data_dir,
            identity,
            opener: Opener::default(),
            changes,
            wsl: SandboxWsl::new(WslAgents::for_process()),
            signed_in: Mutex::default(),
            pull_requests: Mutex::default(),
            noted: Mutex::default(),
            to_tell: Mutex::default(),
        })))
    }

    /// The answer to the query `name`; `None` for one that isn't about
    /// sandboxes, or has something else in it. `stop` stops a chat.
    pub async fn answer(
        &self,
        name: &str,
        body: &Value,
        stop: &StopChat<'_>,
    ) -> Option<Result<Value, String>> {
        let own = &self.0;
        let id = body["id"].as_str().unwrap_or_default();
        Some(match name {
            "sandbox-context" => own.context(body),
            "sandbox-recovered" => Ok(self.recovered().await),
            "sandbox-host" => own.engine_asks(body["request"].as_str()?).await,
            "sandbox-stop-chats" => own.stop_chats(id, stop).await.map(|()| json!({})),
            "sandbox-purge-chats" => own.purge_chats(id).await.map(|()| json!({})),
            "sandbox-copy-source" => own.copy_source(id, body["repo"].as_str()?).await,
            "sandbox-thread-host" => own.thread_host(body["serverId"].as_str()?),
            "sandbox-threads-listed" => {
                let (project, rows) = (body["projectId"].as_str()?, body["rows"].as_str()?);
                self.listed(project, rows).map(|()| json!({}))
            }
            "sandbox-thread-report" => own.report(body["report"].as_str()?).await,
            "sandbox-thread-reports-end" => own.end_reports(&body["running"]).await,
            _ => return None,
        })
    }

    /// Do what follows from the changes of chats and sandboxes, from now on.
    pub fn follow_changes(&self) {
        let own = self.0.clone();
        let mut changes = own.changes.follow();
        tokio::spawn(async move {
            loop {
                let signals = match changes.recv().await {
                    Ok(signals) => signals,
                    Err(RecvError::Lagged(_)) => continue,
                    Err(RecvError::Closed) => return,
                };
                for signal in signals.iter() {
                    match (signal.topic.as_str(), &signal.workspace_id) {
                        ("chats", _) => {
                            for chat in signal.ids.iter().flatten() {
                                tokio::spawn(own.clone().chat_changed(chat.clone()));
                            }
                        }
                        ("sandboxes", Some(workspace)) => {
                            tokio::spawn(own.clone().sandbox_changed(workspace.clone()));
                        }
                        _ => {}
                    }
                }
            }
        });
    }

    /// The sandbox follows `pull_request`, which its chat just opened from `repo`.
    pub async fn opened(&self, id: &str, repo: Js, pull_request: Js) -> Result<(), String> {
        let reads = self.0.reads().await?;
        let args = vec![("repo", repo), ("pr", pull_request)];
        self.0.change_record(&reads, id, "pullRequests.recordOpened", args, |record| record).await
    }

    /// What follows from a list of the project's threads, besides the
    /// notifications ([`crate::own_project_care`]).
    fn listed(&self, project: &str, rows: &str) -> Result<(), String> {
        let rows = Js::parse(rows).ok_or("the listed threads are not JSON")?;
        if items(&rows).iter().any(|row| row.prop("changed").truthy()) {
            self.0.threads_moved(project);
        }
        for row in items(&rows) {
            for pull_request in items(&row.prop("unread")) {
                let url = pull_request.prop("url").js_string();
                if !self.0.may_read(&url) {
                    continue;
                }
                let known = match pull_request.prop("state") {
                    Js::Str(state) => state,
                    _ => "open".to_owned(),
                };
                let (own, project) = (self.0.clone(), project.to_owned());
                let id = row.prop("id").js_string();
                tokio::spawn(async move {
                    // Not signed in or offline: a later list tries again.
                    let _ = own.read_pull_request(&project, &id, &url, &known).await;
                    lock(&own.pull_requests).insert(url, Some(Instant::now()));
                });
            }
        }
        Ok(())
    }

    /// Recovers the sandboxes, which opens their engine; the regular checks
    /// start after it.
    async fn recovered(&self) -> Value {
        let own = &self.0;
        if let Err(error) = own.sandboxes.recover(&own.data_dir).await {
            eprintln!("[coc-server] could not recover the sandboxes: {error}");
        }
        if let Err(error) = own.find_pull_requests().await {
            eprintln!("[coc-server] could not look for the sandboxes' pull requests: {error}");
        }
        // They hear of what changed before this server ran.
        match own.read(read_records).await {
            Ok(records) => records.iter().filter_map(made_for).for_each(|server| own.tell(server)),
            Err(error) => eprintln!("[coc-server] could not list the sandboxes: {error}"),
        }
        json!({ "host": true })
    }
}

impl Inner {
    fn database(&self) -> Result<Database, String> {
        let chats = self.stores.chats.as_ref();
        chats.and_then(|chats| chats.get()).ok_or_else(|| "the chat database is not open".into())
    }

    async fn read<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Database) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let database = self.database()?;
        blocking(move || work(&database)).await
    }

    /// The live config.
    fn config(&self) -> Result<Js, String> {
        let live = self.stores.settings.as_ref().and_then(|live| live.snapshot());
        live.map(|live| live.config).ok_or_else(|| "the config is not open".into())
    }

    fn scope(&self) -> Result<AccountScope, String> {
        let data_dir = Path::new(&self.data_dir).to_path_buf();
        let token_store = TokenStoreScope::of(&data_dir)
            .map_err(|error| format!("cannot open where the GitHub tokens are: {error}"))?;
        Ok(AccountScope { data_dir, token_store, context: None })
    }

    async fn reads(&self) -> Result<Reads, String> {
        self.sandboxes.reads().await.map_err(|error| error.message)
    }

    /// `overviewContext`. The disk measurements are this process's own.
    fn context(&self, body: &Value) -> Result<Value, String> {
        let config = self.config()?.prop("sandboxes");
        let asked: HashSet<&str> =
            body["servers"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        let servers = self.stores.remote_servers.as_ref().map(|servers| servers.list());
        let mut labels = BTreeMap::new();
        for server in servers.unwrap_or_default() {
            let (identity, label) = (server.prop("serverIdentity"), server.prop("label"));
            if let (Js::Str(identity), Js::Str(label)) = (identity, label) {
                if asked.contains(identity.as_str()) {
                    labels.entry(identity).or_insert(label);
                }
            }
        }
        let chats = self.stores.chats.as_ref();
        let last_output = chats.map(|chats| chats.live_turns().last_output_times());
        Ok(json!({
            "host": true,
            "enabled": config.prop("hostEnabled") == Js::Bool(true),
            "lastOutput": last_output.unwrap_or_default(),
            "serverLabels": labels,
            "checks": {
                "idleDays": config.prop("idleDays").to_number(),
                "diskWarnings": config.prop("diskWarningsEnabled").truthy(),
                "minFreeBytes": config.prop("diskWarningMinFreeGb").to_number() * GB,
                "maxSandboxBytes": config.prop("diskWarningMaxSandboxGb").to_number() * GB,
                "hostName": hostname(),
            },
        }))
    }

    /// `sandbox-host`: one operation as the engine asks for it, as text.
    async fn engine_asks(self: &Arc<Self>, request: &str) -> Result<Value, String> {
        let request = Js::parse(request).ok_or("the request is not JSON")?;
        let args = match request.prop("args") {
            Js::Arr(args) => args,
            _ => Vec::new(),
        };
        let answer = match self.operation(&request.prop("op").js_string(), args).await {
            Ok(value) => ("ok", value),
            Err(message) => ("error", Js::obj(vec![("message", Js::Str(message))])),
        };
        Ok(json!(Js::obj(vec![answer]).stringify()))
    }

    /// `sandboxEngineHost` in coc's `native-sandbox-manager.ts`.
    async fn operation(self: &Arc<Self>, op: &str, args: Vec<Js>) -> Result<Js, String> {
        let mut args = args.into_iter();
        let mut next = || args.next().unwrap_or(Js::Undef);
        let done = |()| Js::Undef;
        match op {
            "settings" => self.settings(),
            "prepareLocation" => self.wsl.prepare(&self.sandboxes_config()?).await.map(done),
            "now" => Ok(Js::Str(iso_from_millis(now_millis()))),
            "isBusy" => Ok(Js::Bool(!self.running(&next()).await?.is_empty())),
            "isAutoBusy" => self.is_auto_busy(&next()).await.map(Js::Bool),
            "lastActivity" => Ok(chats::last_activity(&self.chats(&next()).await?)),
            "isResolved" => Ok(chats::all_resolved(&self.chats(&next()).await?)),
            "runSetup" => self.run_setup(next(), next(), next()).await,
            "credentialScope" => {
                let scope = serde_json::to_value(self.scope()?).map_err(|e| e.to_string())?;
                Ok(Js::from_value(&scope))
            }
            "checkCredential" => self.sign_in(&next().js_string()).await,
            "freeBytes" => {
                let folder = next().js_string();
                let free = blocking(move || free_bytes(&folder));
                Ok(Js::opt_num(free.await?))
            }
            "machine" => Ok(sandbox_setup::machine()),
            "onPrepared" => self.prepared(next()).await.map(done),
            "onRemoved" => self.removed(next()).await.map(done),
            "onDeleted" => self.deleted(next()).await.map(done),
            "warn" => {
                let (step, message) = (next().js_string(), next().js_string());
                eprintln!("[coc-server] sandbox work failed ({step}): {message}");
                Ok(Js::Undef)
            }
            "pullRequestText" => self.pull_request_text(next(), next()).await,
            "createPr" => self.open_pull_request(next()).await,
            _ => Err(needs_node(&format!("{op} of a sandbox"))),
        }
    }

    fn settings(&self) -> Result<Js, String> {
        let config = self.sandboxes_config()?;
        let location = self.wsl.location(&config).map(Js::Str);
        let bytes = |key: &str| Js::Num(config.prop(key).to_number() * GB);
        Ok(Js::obj(vec![
            ("location", location.unwrap_or_else(|| config.prop("location"))),
            ("maxSandboxes", config.prop("maxSandboxes")),
            ("maxPerRepo", config.prop("maxPerRepo")),
            ("repoLimits", config.prop("repoLimits")),
            ("minFreeBytes", bytes("minFreeGb")),
            ("maxBusy", config.prop("maxBusy")),
            ("minAvailableMemBytes", bytes("minFreeMemoryGb")),
            ("prewarm", config.prop("prewarm")),
            ("checksCredentials", Js::Bool(true)),
            ("authHosts", Js::Arr(GIT_HOSTS.iter().map(|host| Js::str(*host)).collect())),
        ]))
    }

    /// The `sandboxes` section; only Windows has WSL.
    fn sandboxes_config(&self) -> Result<Js, String> {
        let config = self.config()?.prop("sandboxes");
        Ok(if cfg!(windows) { config } else { config.spread(vec![("wslEnabled", Js::Undef)]) })
    }

    // ── What the chats do ────────────────────────────────────────────────

    /// `{chats}` of the sandbox, as the rules take them.
    async fn chats(&self, record: &Js) -> Result<Js, String> {
        let workspace = record.prop("workspaceId");
        if !matches!(&workspace, Js::Str(id) if sandbox_of(id).is_some()) {
            return Err("a sandbox's record names no workspace".into());
        }
        let facts = self.read(move |database| chat_facts(database, &workspace)).await?;
        Ok(Js::obj(vec![("chats", facts)]))
    }

    /// The sandbox's chats that run or wait for their turn.
    async fn running(&self, record: &Js) -> Result<Vec<String>, String> {
        let all = self.chats(record).await?.prop("chats");
        let running = items(&all).iter().filter(|chat| chats::is_running(chat));
        Ok(running.map(|chat| chat.prop("id").js_string()).collect())
    }

    /// The sandbox's chats that left commands running.
    async fn with_commands(&self, record: &Js) -> Result<Vec<String>, String> {
        let Some(work) = &self.stores.running_work else {
            return Err(needs_node("knowing which commands chats left running"));
        };
        let left: HashSet<String> = work.chats().into_iter().collect();
        if left.is_empty() {
            return Ok(Vec::new());
        }
        let all = self.chats(record).await?.prop("chats");
        let ids = items(&all).iter().map(|chat| chat.prop("id").js_string());
        Ok(ids.filter(|id| left.contains(id)).collect())
    }

    async fn is_auto_busy(&self, record: &Js) -> Result<bool, String> {
        if !self.running(record).await?.is_empty() || !self.with_commands(record).await?.is_empty()
        {
            return Ok(true);
        }
        let on = self.config()?.prop("terminal").prop("enabled").truthy();
        let Some(terminals) = self.stores.terminals.clone().filter(|_| on) else {
            return Ok(false);
        };
        let (data_dir, workspace) = (self.data_dir.clone(), record.prop("workspaceId").js_string());
        blocking(move || Ok(terminals.any_of(&data_dir, &workspace))).await
    }

    /// The record of the sandbox `id`, which must be there and be its own.
    async fn record(&self, id: &str) -> Result<Js, String> {
        let asked = id.to_owned();
        let record = self.read(move |database| sandbox_record(database, &asked)).await?;
        let workspace = record.prop("workspaceId");
        match !id.is_empty() && workspace == Js::Str(format!("{SANDBOX_PREFIX}{id}")) {
            true => Ok(record),
            false => Err(format!("Sandbox \"{id}\" not found")),
        }
    }

    async fn stop_chats(&self, id: &str, stop: &StopChat<'_>) -> Result<(), String> {
        let record = self.record(id).await?;
        let mut busy = self.running(&record).await?;
        for chat in self.with_commands(&record).await? {
            if !busy.contains(&chat) {
                busy.push(chat);
            }
        }
        for chat in busy {
            stop(chat).await?;
        }
        // The sandbox stays open if one still runs then.
        let deadline = Instant::now() + STOP_WAIT;
        while !self.running(&record).await?.is_empty() && Instant::now() < deadline {
            tokio::time::sleep(STOP_LOOK).await;
        }
        Ok(())
    }

    /// Deletes what is left of a sandbox that is gone: its chats, its hidden
    /// repo and that one's data folder. Stops at a chat that can't be deleted,
    /// so that asking again finds it.
    async fn purge_chats(&self, id: &str) -> Result<(), String> {
        let record = self.record(id).await?;
        if record.prop("status") != Js::str("removed") {
            return Err("Only a deleted sandbox's chats can be purged".into());
        }
        let served = self.served.get().and_then(|served| served.handler(DELETE_CHAT));
        let delete = served.ok_or_else(|| needs_node("deleting a chat"))?;
        let chats = self.chats(&record).await?.prop("chats");
        for chat in items(&chats) {
            let asked = json!({ "id": chat.prop("id").js_string() }).to_string();
            match delete(Codec::Json, Bytes::from(asked)).await {
                Answer::Message(_) => {}
                // It went with the chat that started it.
                Answer::Error(error) if error.code == Code::NotFound => {}
                failed => return Err(reason(failed)),
            }
        }
        let (id, workspace) = (id.to_owned(), record.prop("workspaceId").js_string());
        let folder = Path::new(&self.data_dir).join("repos").join(&workspace);
        let store = self.stores.chats.as_ref().and_then(Store::open);
        let store = store.ok_or("the chat database is not open")?;
        blocking(move || {
            let forgotten = store.first_chats()?.delete(RECORDS_KEY, &id);
            forgotten.map_err(|error| error.to_string())?;
            remove_workspace(&store.database, &workspace).map_err(|error| error.to_string())?;
            match std::fs::remove_dir_all(&folder) {
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                    Err(format!("cannot delete the data of sandbox {id}: {error}"))
                }
                _ => Ok(()),
            }
        })
        .await
    }

    // ── What the engine has done around it ───────────────────────────────

    async fn run_setup(self: &Arc<Self>, command: Js, cwd: Js, record: Js) -> Result<Js, String> {
        let (own, runtime) = (self.clone(), tokio::runtime::Handle::current());
        let (data_dir, environment) = (self.data_dir.clone(), record.prop("environmentId"));
        let (ok, output) = blocking(move || {
            let mut env = Vec::new();
            if let Js::Str(id) = &environment {
                // One that was deleted since adds nothing.
                let saved = saved_environments::process_env(&data_dir, id);
                let saved = saved.map_err(|error| error.message)?.unwrap_or(Js::Undef);
                let entries = saved.spread_entries().into_iter();
                env.extend(entries.map(|(name, value)| (name, value.js_string())));
            }
            let (command, cwd) = (command.js_string(), cwd.js_string());
            let limit = sandbox_setup::LIMIT;
            let there = own.wsl.run_setup(&command, &cwd, &env, limit, &runtime);
            there.unwrap_or_else(|| Ok(sandbox_setup::run(&command, &cwd, &env, limit)))
        })
        .await?;
        Ok(Js::obj(vec![("ok", Js::Bool(ok)), ("output", Js::Str(output))]))
    }

    async fn sign_in(&self, host: &str) -> Result<Js, String> {
        if let Some((at, known)) = lock(&self.signed_in).get(host) {
            if at.elapsed() < SIGN_IN_KEPT {
                return Ok(known.clone());
            }
        }
        let found = self.sandboxes.sign_in(&self.scope()?, host).await;
        lock(&self.signed_in).insert(host.to_owned(), (Instant::now(), found.clone()));
        Ok(found)
    }

    /// The sandbox's chats find their folder through a hidden repo.
    async fn prepared(&self, record: Js) -> Result<(), String> {
        let workspace = Js::obj(vec![
            ("id", record.prop("workspaceId")),
            ("name", record.prop("title")),
            ("rootPath", record.prop("rootPath")),
            ("virtual", Js::Bool(true)),
        ]);
        let workspace = workspace.stringify().unwrap_or_default();
        self.read(move |database| {
            register_workspace_json(database, &workspace).map_err(|error| error.to_string())
        })
        .await
    }

    /// A deleted sandbox ends the pull request watches of its workspace.
    async fn deleted(&self, record: Js) -> Result<(), String> {
        let workspace = record.prop("workspaceId").js_string();
        match &self.stores.pr_watches {
            Some(watches) => watches.end_workspace(workspace).await,
            None => Ok(()),
        }
    }

    async fn removed(&self, record: Js) -> Result<(), String> {
        let workspace = record.prop("workspaceId").js_string();
        let forget = self.read(move |database| {
            remove_workspace(database, &workspace).map_err(|error| error.to_string())
        });
        if let Err(error) = forget.await {
            eprintln!("[coc-server] a closed sandbox's repo stays registered: {error}");
        }
        if cfg!(target_os = "macos") {
            let args = vec![("sandboxId", record.prop("id")), ("platform", Js::str("darwin"))];
            tokio::spawn(async move {
                let none = Js::obj(vec![]);
                let _ = run("simulators.cleanup", &Js::obj(args), &none, &Simulators).await;
            });
        }
        Ok(())
    }

    /// `projectCopySource`: the ignored files that a repo checked out later
    /// brings along from the project's own folder.
    async fn copy_source(&self, id: &str, repo: &str) -> Result<Value, String> {
        let (record, data_dir) = (self.record(id).await?, self.data_dir.clone());
        let named = repo.trim().to_lowercase();
        let available = record.prop("available");
        let entry = items(&available).iter().find(|entry| {
            entry.prop("name").js_string().to_lowercase() == named
                || entry.prop("url") == Js::str(repo)
        });
        let project = record.prop("origin").prop("project");
        let (Some(entry), true) = (entry, record.prop("local").truthy() && project.truthy()) else {
            return Ok(json!({}));
        };
        let url = entry.prop("url");
        let copy = self.read(move |database| {
            let Some(group) = read_group(&data_dir, &project.js_string(), false) else {
                return Ok(Js::Undef);
            };
            let repos = get_workspaces_json(database).map_err(|error| error.to_string())?;
            let repos = Js::parse(&repos).ok_or("the repos are not JSON")?;
            let asked = vec![("url", url), ("group", group), ("workspaces", repos)];
            rule("threads.copySource", Js::obj(asked))
        });
        Ok(to_value(&Js::obj(vec![("copy", copy.await?)])))
    }

    // ── Pull requests ────────────────────────────────────────────────────

    async fn chat_changed(self: Arc<Self>, chat: String) {
        if let Err(error) = self.turn_ended(&chat).await {
            eprintln!("[coc-server] cannot note what {chat} did in its sandbox: {error}");
        }
    }

    /// The server that the sandbox behind `workspace` was made for hears of it.
    async fn sandbox_changed(self: Arc<Self>, workspace: String) {
        let Some(id) = sandbox_of(&workspace).map(str::to_owned) else { return };
        match self.read(move |database| sandbox_record(database, &id)).await {
            Ok(record) => _ = made_for(&record).map(|server| self.tell(server)),
            Err(error) => eprintln!("[coc-server] cannot read the sandbox that changed: {error}"),
        }
    }

    fn tell(self: &Arc<Self>, server: String) {
        if !lock(&self.to_tell).insert(server.clone()) {
            return;
        }
        let own = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(TELL_AFTER).await;
            lock(&own.to_tell).remove(&server);
            let Some(links) = &own.stores.peer_channel else { return };
            let key = Some(SANDBOXES_CHANGED);
            if let Err(error) = links.send(&server, SANDBOXES_CHANGED, "{}", key, None) {
                eprintln!("[coc-server] cannot tell a server that its sandboxes changed: {error}");
            }
        });
    }

    /// When the chat is one of a sandbox: the lists of sandboxes change with
    /// it, and what a turn that ended did is noted.
    async fn turn_ended(&self, chat: &str) -> Result<(), String> {
        let asked = chat.to_owned();
        let head = self.read(move |database| {
            let head = get_process_head_json(database, &asked, true).map_err(|e| e.to_string())?;
            Ok(head.as_deref().and_then(Js::parse).unwrap_or(Js::Undef))
        });
        let head = head.await?;
        let workspace = head.prop("metadata").prop("workspaceId").js_string();
        let Some(id) = sandbox_of(&workspace) else { return Ok(()) };
        self.changes.tell("sandbox-saved", &json!({ "workspaceId": workspace }));
        let ended = head.prop("endTime");
        let over = matches!(text(&head, "status"), "completed" | "failed" | "cancelled");
        if !over || !ended.truthy() {
            return Ok(());
        }
        {
            let mut noted = lock(&self.noted);
            if noted.len() >= NOTED_MAX {
                noted.clear();
            }
            let ended = ended.js_string();
            if noted.insert(chat.to_owned(), ended.clone()) == Some(ended) {
                return Ok(());
            }
        }
        let reads = self.reads().await?;
        self.record_pull_requests(&reads, id, chat).await?;
        let record = reads.record(id).await.map_err(reason)?;
        if matches!(text(&record, "status"), "ready" | "parked") {
            reads.count_unpushed(id, record).await.map_err(reason)?;
        }
        Ok(())
    }

    /// Saves the pull requests `chat` opened on its sandbox, which closes once
    /// they merged.
    async fn record_pull_requests(
        &self,
        reads: &Reads,
        id: &str,
        chat: &str,
    ) -> Result<(), String> {
        let asked = chat.to_owned();
        let opened = self.read(move |database| opened_by(database, &asked)).await?;
        if opened.is_empty() {
            return Ok(());
        }
        let prs = vec![("prs", Js::Arr(opened))];
        self.change_record(reads, id, "pullRequests.record", prs, |saved| saved.prop("record"))
            .await
    }

    /// Saves what the rule `op` makes of the sandbox's record, if anything.
    async fn change_record(
        &self,
        reads: &Reads,
        id: &str,
        op: &str,
        mut args: Vec<(&str, Js)>,
        changed: impl FnOnce(Js) -> Js,
    ) -> Result<(), String> {
        let record = reads.record(id).await.map_err(reason)?;
        if record == Js::Undef || record.prop("status") == Js::str("removed") {
            return Ok(());
        }
        args.push(("record", record));
        let now = Js::obj(vec![("now", Js::Str(iso_from_millis(now_millis())))]);
        let record = changed(rule_at(op, Js::obj(args), &now)?);
        if record.truthy() {
            let (_, engine) = reads.engine().map_err(reason)?;
            engine.call("putRecord", vec![record]).await.map_err(|error| error.message)?;
        }
        Ok(())
    }

    /// Those opened while no server saw it (`backfillSandboxPullRequests`).
    async fn find_pull_requests(&self) -> Result<(), String> {
        let reads = self.reads().await?;
        for record in self.read(read_records).await? {
            if record.prop("status") != Js::str("ready") || !writable_without_pull_request(&record)
            {
                continue;
            }
            let chats = self.chats(&record).await?.prop("chats");
            for chat in items(&chats) {
                let (id, chat) = (record.prop("id").js_string(), chat.prop("id").js_string());
                self.record_pull_requests(&reads, &id, &chat).await?;
            }
        }
        Ok(())
    }

    /// `{title, body?}` from what the branch changed and what the sandbox's
    /// first chat was asked. The rule has words of its own when no model answers.
    async fn pull_request_text(&self, record: Js, repo: Js) -> Result<Js, String> {
        let (Js::Str(workspace), title) = (record.prop("workspaceId"), record.prop("title")) else {
            return Err("a sandbox's record names no workspace".into());
        };
        let request = self.read(move |database| first_request(database, workspace)).await?;
        let reads = self.reads().await?;
        let (_, engine) = reads.engine().map_err(reason)?;
        let host = Words { engine, node: reads.node, transforms: self.stores.transforms.clone() };
        let args = Js::obj(vec![("repo", repo), ("sandboxTitle", title), ("request", request)]);
        let text = run("pullRequests.writeText", &args, &Js::obj(vec![]), &host).await;
        text.map_err(|error| error.message)
    }

    async fn open_pull_request(&self, input: Js) -> Result<Js, String> {
        let node = self.reads().await?.node;
        let opened = self.opener.create(&node, input).await.map_err(|error| error.message)?;
        match opened.get("refused") {
            Some(refused) => Err(refused.prop("message").js_string()),
            None => Ok(opened),
        }
    }

    // ── Threads ──────────────────────────────────────────────────────────

    /// The server a new thread runs on (`frontHost`).
    fn thread_host(&self, server: &str) -> Result<Value, String> {
        if self.stores.thread_starts.is_none() {
            return Ok(json!({ "threads": false }));
        }
        let host = match server {
            LOCAL => Some(vec![("label", Js::str(LOCAL_LABEL)), ("reachable", Js::Bool(true))]),
            _ => {
                let servers = self.stores.remote_servers.as_ref();
                servers.and_then(|servers| servers.with_connection(server)).map(|server| {
                    vec![
                        ("label", server.prop("label")),
                        ("reachable", Js::Bool(server.prop("effectiveUrl").truthy())),
                        ("firstChatOnHost", Js::Bool(true)),
                        ("identity", server.prop("serverIdentity")),
                    ]
                })
            }
        };
        let host = host.map_or(Js::Null, |mut host| {
            host.push(("origin", Js::str(&*self.identity)));
            host.push(("reports", Js::Bool(self.stores.thread_results.is_some())));
            Js::obj(host)
        });
        let name = server_name(&self.config()?, &hostname());
        Ok(json!({ "threads": true, "machine": name, "host": host.stringify() }))
    }

    fn threads_moved(&self, project: &str) {
        self.changes.tell("sandbox-saved", &json!({ "workspaceId": project }));
    }

    /// Whether the state of the pull request `url` is due; it counts as being
    /// read from then on.
    fn may_read(&self, url: &str) -> bool {
        let mut reads = lock(&self.pull_requests);
        let due = match reads.get(url) {
            Some(Some(read)) => read.elapsed() >= STATE_KEPT,
            Some(None) => false,
            None => true,
        };
        if due {
            reads.insert(url.to_owned(), None);
        }
        due
    }

    /// A pull request of a thread whose sandbox no longer tracks it.
    async fn read_pull_request(
        &self,
        project: &str,
        id: &str,
        url: &str,
        known: &str,
    ) -> Result<(), String> {
        let reads = self.reads().await?;
        let (_, engine) = reads.engine().map_err(reason)?;
        let state = engine.call("pullRequestState", vec![Js::str(url)]).await;
        let state = state.map_err(|error| error.message)?.js_string();
        if state == known {
            return Ok(());
        }
        let (of, thread, url) = (project.to_owned(), id.to_owned(), url.to_owned());
        let news =
            self.read(move |database| pull_request_read(database, (&of, &thread), &url, &state));
        if news.await? {
            self.threads_moved(project);
        }
        Ok(())
    }

    /// When results are held to be posted together, now.
    fn batching(&self) -> Result<Vec<(&'static str, Js)>, String> {
        let config = self.config()?.prop("chat").prop("threadResultBatching");
        let ms = |key: &str| Js::Num(config.prop(key).to_number() * 1000.0);
        let batching = Js::obj(vec![
            ("enabled", config.prop("enabled")),
            ("windowMs", ms("windowSeconds")),
            ("maxWaitMs", ms("maxWaitSeconds")),
            ("quietMs", Js::Num(RESULTS_QUIET_MS)),
        ]);
        Ok(vec![("batching", batching), ("nowMs", Js::Num(now_millis() as f64))])
    }

    /// Hands a finished run to the chat that started the thread.
    async fn report(&self, report: &str) -> Result<Value, String> {
        let results = self.stores.thread_results.as_ref();
        let results = results.ok_or_else(|| needs_node("reporting a thread's results"))?;
        let report = Js::parse(report).ok_or("the report is not JSON")?;
        let outcome = results.offer(&report, &Js::obj(self.batching()?)).await;
        let outcome = outcome.map_err(|error| error.message)?;
        Ok(json!({ "outcome": outcome.stringify() }))
    }

    async fn end_reports(&self, running: &Value) -> Result<Value, String> {
        let results = self.stores.thread_results.as_ref();
        let results = results.ok_or_else(|| needs_node("reporting a thread's results"))?;
        let keys = running.as_array().into_iter().flatten().filter_map(Value::as_str);
        let running = keys.map(|key| Js::Arr(key.split('\0').map(Js::str).collect())).collect();
        let mut context = self.batching()?;
        context.push(("running", Js::Arr(running)));
        let ended = results.end_round(&Js::obj(context)).await;
        ended.map(|()| json!({})).map_err(|error| error.message)
    }
}

/// What the first chat of `workspace` was asked; `Undef` without one.
fn first_request(database: &Database, workspace: String) -> Result<Js, String> {
    let filter = ProcessFilter {
        workspace_id: Some(workspace),
        exclude_conversation: true,
        ..ProcessFilter::default()
    };
    let chats = get_all_processes_json(database, &filter, true).map_err(|e| e.to_string())?;
    let chats = Js::parse(&chats).ok_or("the stored chats are not JSON")?;
    let first = items(&chats).iter().min_by_key(|chat| chat.prop("startTime").js_string());
    let said = first.and_then(|chat| {
        let said = ["fullPrompt", "promptPreview"].map(|key| chat.prop(key));
        said.into_iter().find(Js::truthy)
    });
    Ok(said.unwrap_or(Js::Undef))
}

/// What the rule for a pull request's words asks.
struct Words {
    engine: EngineHost,
    node: Upstream,
    transforms: Option<Transforms>,
}

impl Words {
    async fn ask(&self, prompt: String) -> Js {
        let answer = match &self.transforms {
            Some(transforms) => {
                let asked = transforms.run_with_default_model(&self.node, prompt, WORDS_LIMIT);
                asked.await.map(|answer| answer.text).map_err(|error| error.to_string())
            }
            None => Err("this process has no model to ask".to_owned()),
        };
        match answer {
            Ok(text) => Js::obj(vec![("success", Js::Bool(true)), ("response", Js::Str(text))]),
            Err(error) => {
                eprintln!("[coc-server] no model wrote the pull request's words: {error}");
                Js::obj(vec![("success", Js::Bool(false)), ("error", Js::Str(error))])
            }
        }
    }
}

impl Host for Words {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        if op != "ai" {
            return self.engine.call(op, args);
        }
        let prompt = args.first().map(Js::js_string).unwrap_or_default();
        Box::pin(async move { Ok(self.ask(prompt).await) })
    }
}

/// Runs what deletes the iOS simulators of a closed sandbox.
struct Simulators;

impl Host for Simulators {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        Box::pin(async move { simulators(op, args).await })
    }
}

async fn simulators(op: &str, args: Vec<Js>) -> ToolResult {
    let first = args.first().map(Js::js_string).unwrap_or_default();
    if op == "log" {
        let details = args.get(1).and_then(Js::stringify).unwrap_or_default();
        eprintln!("[coc-server] {first} {details}");
        return Ok(Js::Undef);
    }
    let words = args.get(1).map(items).unwrap_or_default();
    let words: Vec<String> = words.iter().map(Js::js_string).collect();
    let words: Vec<&str> = words.iter().map(String::as_str).collect();
    let options = ExecOptions { timeout: Duration::from_secs(60), ..ExecOptions::default() };
    let done = exec_file(&first, &words, &options).await;
    done.map(|done| Js::Str(done.stdout)).map_err(|error| ToolError::new(error.message))
}
