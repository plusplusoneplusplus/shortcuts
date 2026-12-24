//! `CreateSandbox`, `UpdateSandbox` and `DeleteSandbox` for `sandbox_service`,
//! when this process owns the sandboxes; `sandbox_first_chats` starts the chat
//! a create asks for. `sandbox_thread_asks` makes them for project threads. Was `create`, `park`, `restore`,
//! `addRepo` and `remove` of coc's `server/sandboxes/sandbox-service.ts`, which
//! Node still uses for its own work.
//!
//! The chats' turns are Node's, so it is asked to stop a sandbox's
//! chats (`sandbox-stop-chats`), to delete them for good
//! (`sandbox-purge-chats`), to close finished sandboxes when no slot is free
//! (`sandbox-release-finished`) and which ignored files a local sandbox gets
//! (`sandbox-copy-source`). It hears of each chat resolved here (`chat-changed`).
//!
//! A failure in any step is the call's error. Each call runs to its end even
//! when the client goes away.

use std::future::Future;
use std::sync::Arc;

use coc_api::v1::{
    CreateSandboxRequest, CreateSandboxResponse, DeleteSandboxRequest, DeleteSandboxResponse,
    Sandbox, SandboxRepoSpec, SandboxState, UpdateSandboxRequest, UpdateSandboxResponse,
};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::forge_utils::js_trim;
use coc_native_core::llm_tools::Host;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::INSTRUCTIONS_MAX;
use coc_native_core::sandboxes::engine::Refusal;
use coc_native_core::sandboxes::run;
use coc_native_core::saved_environments;
use coc_native_core::sqlite::{Database, Error as SqliteError};
use coc_native_core::store::process_ops::{get_process_head_json, update_process_json};
use serde_json::{json, Value};

use super::chat_queue::ChatQueue;
use super::sandbox_extras::{extensions_of, Extras};
use super::sandbox_first_chats as first_chats;
use super::sandbox_messages::{items, sandbox_message, text};
use super::sandbox_reads::{refused, rule, unreadable, Reads, Rules};
use super::sandbox_service::{
    blocking, chat_facts, invalid, is_sandbox_id, overview, read_records, servers_of, Context,
};
use super::{failed, node_query_failed, Answer, Code, ConnectError};
use crate::rpc::{query_within, send_event};
use crate::sandboxes::HOST_LIMIT;

const HOSTING_OFF: &str = "This server does not host sandboxes (Admin > Sandboxes > Host sandboxes for other servers is off)";

pub fn refusal(status: u16, message: impl Into<String>) -> Answer {
    refused(Refusal { status: Some(status), message: message.into() })
}

/// Hosting must be on, except for a local sandbox.
pub fn assert_enabled(record: &Js, context: &Context) -> Result<(), Answer> {
    if context.enabled || record.prop("local").truthy() {
        return Ok(());
    }
    Err(refusal(403, HOSTING_OFF))
}

/// Runs a change on a task of its own, so a client that goes away can't stop
/// it halfway.
pub async fn detached<T: Send + 'static>(
    work: impl Future<Output = Result<T, Answer>> + Send + 'static,
) -> Result<T, Answer> {
    tokio::spawn(work).await.unwrap_or_else(|error| Err(failed("changing the sandbox", error)))
}

pub fn status_is(record: &Js, status: &str) -> bool {
    matches!(record.prop("status"), Js::Str(found) if found == status)
}

/// `{ key: value }` without the keys that have no value.
fn given(entries: Vec<(&str, String)>) -> Vec<(&str, Js)> {
    let given = entries.into_iter().filter(|(_, value)| !value.is_empty());
    given.map(|(key, value)| (key, Js::Str(value))).collect()
}

/// `repoSpecJson`.
fn repo_spec(repo: SandboxRepoSpec) -> Js {
    let mut entries = vec![("url", Js::Str(repo.url))];
    entries.extend(given(vec![("baseRef", repo.base_ref), ("setupCommand", repo.setup_command)]));
    if repo.read_only {
        entries.push(("readOnly", Js::Bool(true)));
    }
    Js::obj(entries)
}

/// The environment's setup command for a repo that names none.
fn with_setup(mut repo: Js, environment: Option<&Js>) -> Js {
    if let Some(environment) = environment.filter(|_| !repo.prop("setupCommand").truthy()) {
        let setups = environment.prop("repos");
        let command =
            setups.prop(&saved_environments::repo_key(&text(&repo.prop("url")))).prop("command");
        if command.truthy() {
            repo.set("setupCommand", command);
        }
    }
    repo
}

/// A sandbox asked for, by a call, another server or this server's own project.
pub(super) struct Asked {
    pub repos: Js,
    pub available: Js,
    /// Its `title` and `requestId`, those that were given.
    pub named: Js,
    pub environment: String,
    pub origin: Js,
    pub extras: Extras,
    /// Its first chat as it was sent, not checked yet.
    pub first_chat: Option<Js>,
    /// For this server's own project, which needs no hosting switch: the
    /// ignored files to copy in, one entry per repo.
    pub copy: Option<Js>,
}

/// Why there is no answer about a sandbox. With a `status` it was refused and
/// nothing was made; without one it may have been made.
pub(super) struct NotMade {
    pub answer: Answer,
    pub status: Option<u16>,
}

impl NotMade {
    fn refused(status: u16, message: impl Into<String>) -> Self {
        Self { answer: refusal(status, message), status: Some(status) }
    }

    fn invalid(answer: Answer) -> Self {
        Self { answer, status: Some(400) }
    }
}

impl From<Answer> for NotMade {
    fn from(answer: Answer) -> Self {
        Self { answer, status: None }
    }
}

impl From<Refusal> for NotMade {
    fn from(refusal: Refusal) -> Self {
        Self { status: refusal.status, answer: refused(refusal) }
    }
}

impl Reads {
    /// Whether this process makes the changes; decided before any work.
    pub fn writable(&self) -> Result<(), Answer> {
        match (&self.sandboxes, self.chats.get()) {
            (Some(_), Some(_)) => Ok(()),
            _ => Err(Answer::Decline),
        }
    }

    /// `queue` takes the first chat; without one Node queues it.
    pub async fn create(
        self,
        request: CreateSandboxRequest,
        queue: Option<Arc<ChatQueue>>,
    ) -> Result<CreateSandboxResponse, Answer> {
        self.writable()?;
        if request.first_chat.is_some() && queue.is_none() {
            return Err(Answer::Decline);
        }
        let extensions = request.project_extensions.map(extensions_of);
        let extras = Extras::read(&request.plugin_snapshot_json, extensions)?;
        let origin = request.origin.map(|origin| {
            let mut asked = vec![("server", Js::Str(origin.server))];
            asked.extend(given(vec![
                ("project", origin.project),
                ("instructions", origin.instructions),
            ]));
            Js::obj(asked)
        });
        let specs = |repos: Vec<SandboxRepoSpec>| repos.into_iter().map(repo_spec).collect();
        let asked = Asked {
            repos: Js::Arr(specs(request.repos)),
            available: Js::Arr(specs(request.available)),
            named: Js::obj(given(vec![
                ("title", request.title),
                ("requestId", request.request_id),
            ])),
            environment: request.environment_id,
            origin: origin.unwrap_or(Js::Undef),
            extras,
            first_chat: request.first_chat.map(first_chats::sent),
            copy: None,
        };
        detached(async move {
            let record = self.make(asked, queue).await.map_err(|not_made| not_made.answer)?;
            let sandbox = sandbox_message(&record).map_err(unreadable)?;
            Ok(CreateSandboxResponse { sandbox: Some(sandbox) })
        })
        .await
    }

    /// Makes the sandbox and keeps its first chat; answers its record with the
    /// chat in it. Asked again with the same `requestId` it finds both.
    pub(super) async fn make(
        &self,
        asked: Asked,
        queue: Option<Arc<ChatQueue>>,
    ) -> Result<Js, NotMade> {
        if asked.copy.is_none() {
            let context = Context::ask(&self.node, &Default::default()).await?;
            asked.extras.check().map_err(NotMade::invalid)?;
            assert_enabled(&Js::Undef, &context)
                .map_err(|answer| NotMade { answer, status: Some(403) })?;
        }
        let first_chat = match (asked.first_chat, queue) {
            (Some(chat), Some(queue)) => {
                Some((first_chats::read(chat).map_err(NotMade::invalid)?, queue))
            }
            (Some(_), None) => {
                return Err(NotMade::refused(400, "This server cannot start chats in sandboxes"))
            }
            (None, _) => None,
        };
        let mut options = vec![];
        if asked.origin.truthy() {
            let args = Js::obj(vec![
                ("origin", asked.origin),
                ("maxInstructions", Js::Num(INSTRUCTIONS_MAX as f64)),
            ]);
            let origin = run("host.origin", &args, &Js::obj(vec![]), &self.rules()?).await;
            options.push(("origin", origin.map_err(|e| NotMade::refused(400, e.message))?));
        }
        // This server's own project brings in its ignored files.
        if let Some(copy) = asked.copy {
            options.extend([("local", Js::Bool(true)), ("copy", copy)]);
        }
        let named = js_trim(&asked.environment).to_owned();
        let environment = self.environment(&named).await?;
        if environment.is_none() && !named.is_empty() {
            let message = format!("Environment '{named}' does not exist on this server");
            return Err(NotMade::refused(400, message));
        }
        let with_setups = |repos: Js| match repos {
            Js::Arr(repos) => Js::Arr(
                repos.into_iter().map(|repo| with_setup(repo, environment.as_ref())).collect(),
            ),
            other => other,
        };
        let repos = with_setups(asked.repos);
        let mut request = asked.named;
        request.set("repos", repos.clone());
        if !items(&asked.available).is_empty() {
            request.set("available", with_setups(asked.available));
        }
        if !named.is_empty() {
            request.set("environmentId", Js::Str(named));
        }
        let args = Js::obj(vec![("request", request), ("options", Js::obj(options))]);
        let mut record = self.acquire(args, repos).await?;
        asked.extras.save(self.data_dir(), text(&record.prop("workspaceId"))).await?;
        let id = text(&record.prop("id"));
        if let Some((chat, queue)) = first_chat {
            self.keep_first_chat(queue, id.clone(), chat).await?;
        }
        let store = self.store()?;
        let chat = blocking(move || store.first_chat(&id)).await.map_err(unreadable)?;
        if let Some(mut chat) = chat {
            chat.remove("request");
            chat.remove("sandboxId");
            record.set("firstChat", chat);
        }
        Ok(record)
    }

    pub fn data_dir(&self) -> String {
        self.chats.data_dir().unwrap_or_default().to_string_lossy().into_owned()
    }

    /// This server's saved environment `id`, when one is named.
    async fn environment(&self, id: &str) -> Result<Option<Js>, Answer> {
        if id.is_empty() {
            return Ok(None);
        }
        let (data_dir, wanted) = (self.data_dir(), id.to_owned());
        let found = blocking(move || {
            saved_environments::get(&data_dir, &wanted).map_err(|error| error.message)
        });
        found.await.map_err(|error| failed("the saved environments", error))
    }

    /// Make the sandbox. At a limit, first close the ones whose work is done
    /// and try once more; still at it, say who holds the slots.
    async fn acquire(&self, args: Js, repos: Js) -> Result<Js, NotMade> {
        let (engine, _) = self.engine()?;
        let mut limit = match engine.call("acquire", args.clone()).await {
            Err(refusal) if refusal.status == Some(429) => refusal,
            answer => return Ok(answer?),
        };
        let done = self.ask_node("sandbox-release-finished", json!({})).await?;
        let released = done["released"].as_array().map(Vec::len);
        let released =
            released.ok_or_else(|| failed("closing finished sandboxes", "an unexpected answer"))?;
        if released > 0 {
            limit = match engine.call("acquire", args).await {
                Err(refusal) if refusal.status == Some(429) => refusal,
                answer => return Ok(answer?),
            };
        }
        let rules = self.rules()?;
        let database = rules.database.clone();
        let records = blocking(move || read_records(&database)).await.map_err(unreadable)?;
        let args = Js::obj(vec![
            ("message", Js::Str(limit.message)),
            ("requested", repos),
            ("records", Js::Arr(records)),
        ]);
        let context = Js::obj(vec![("nowMs", Js::Num(now_millis() as f64))]);
        let message = run("host.explainCapacity", &args, &context, &rules).await;
        let message =
            message.map_err(|error| failed("listing who holds the slots", error.message))?;
        Err(NotMade::refused(429, message.js_string()))
    }

    pub async fn update(
        self,
        request: UpdateSandboxRequest,
    ) -> Result<UpdateSandboxResponse, Answer> {
        self.writable()?;
        let wanted = request.sandbox.unwrap_or_default();
        if !is_sandbox_id(&wanted.id) {
            return Err(invalid("a sandbox id is required"));
        }
        let paths = request.update_mask.unwrap_or_default().paths;
        let field = match paths.as_slice() {
            [field] if field == "state" || field == "repos" => field.clone(),
            _ => return Err(invalid("update_mask must name state or repos")),
        };
        let stop_chats = request.stop_chats;
        let sandbox = detached(async move {
            let id = wanted.id.clone();
            if field == "repos" {
                return self.set_repos(&id, wanted.repos).await;
            }
            match wanted.state() {
                SandboxState::Ready => {
                    let (record, context) = self.known(&id).await?;
                    assert_enabled(&record, &context)?;
                    let record = self.change("restore", &id, vec![]).await?;
                    self.full(record, context).await
                }
                SandboxState::Parked => self.park(&id, stop_chats).await,
                _ => {
                    Err(invalid("state can be set to SANDBOX_STATE_PARKED or SANDBOX_STATE_READY"))
                }
            }
        });
        Ok(UpdateSandboxResponse { sandbox: Some(sandbox.await?) })
    }

    /// Check out the available repos `wanted` names; none can be taken out.
    async fn set_repos(&self, id: &str, wanted: Vec<String>) -> Result<Sandbox, Answer> {
        let (mut record, context) = self.known(id).await?;
        if record == Js::Undef || status_is(&record, "removed") {
            return Err(ConnectError::new(Code::NotFound, "Sandbox not found").into());
        }
        let repos = record.prop("repos");
        let have: Vec<String> = items(&repos).iter().map(|repo| text(&repo.prop("name"))).collect();
        if have.iter().any(|name| !wanted.contains(name)) {
            return Err(invalid("repos can't be taken out of a sandbox"));
        }
        for repo in wanted.into_iter().filter(|name| !have.contains(name)) {
            record = self.check_out(id, &record, &context, repo).await?.prop("sandbox");
        }
        self.full(record, context).await
    }

    /// Check out an available repo of the sandbox `id`, unless it is there
    /// already: `{ repo, added }`.
    pub async fn add_repo(self, id: String, repo: String) -> Result<Js, Answer> {
        detached(async move {
            let (record, context) = self.known(&id).await?;
            let done = self.check_out(&id, &record, &context, repo).await?;
            Ok(Js::obj(vec![("repo", done.prop("repo")), ("added", done.prop("added"))]))
        })
        .await
    }

    /// The engine's `{ sandbox, repo, added }`.
    async fn check_out(
        &self,
        id: &str,
        record: &Js,
        context: &Context,
        repo: String,
    ) -> Result<Js, Answer> {
        assert_enabled(record, context)?;
        let mut args = vec![];
        if record.prop("local").truthy() {
            let asked = json!({ "id": id, "repo": repo });
            let source = self.ask_node("sandbox-copy-source", asked).await?;
            if let Some(copy) = source.get("copy").filter(|copy| !copy.is_null()) {
                args.push(("copy", Js::from_value(copy)));
            }
        }
        args.push(("repo", Js::Str(repo)));
        self.change("addRepo", id, args).await
    }

    /// Put a ready sandbox away: the checkout goes, the branch stays and its
    /// chats are resolved.
    async fn park(&self, id: &str, stop_chats: bool) -> Result<Sandbox, Answer> {
        let (record, context) = self.known(id).await?;
        assert_enabled(&record, &context)?;
        let ready = status_is(&record, "ready");
        if record != Js::Undef && !ready && !status_is(&record, "parked") {
            return Err(refusal(409, "Only a ready sandbox can be closed"));
        }
        if ready && stop_chats {
            self.ask_node("sandbox-stop-chats", json!({ "id": id })).await?;
        }
        let released = if status_is(&record, "parked") {
            record
        } else {
            let options = Js::obj(vec![("park", Js::str("always"))]);
            self.change("release", id, vec![("options", options)]).await?
        };
        let parked = self.count_unpushed(id, released).await?;
        self.resolve_chats(&parked).await?;
        let store = self.store()?;
        blocking(move || sandbox_message(&store.with_chats(&parked, &context.last_output)?))
            .await
            .map_err(unreadable)
    }

    pub async fn delete(
        self,
        request: DeleteSandboxRequest,
    ) -> Result<DeleteSandboxResponse, Answer> {
        self.writable()?;
        if !is_sandbox_id(&request.id) {
            return Err(invalid("a sandbox id is required"));
        }
        let removed = detached(async move {
            let id = &request.id;
            let (record, context) = self.known(id).await?;
            assert_enabled(&record, &context)?;
            let force = |force| vec![("options", Js::obj(vec![("force", Js::Bool(force))]))];
            if !request.purge {
                let removed = self.change("release", id, force(request.force)).await?;
                self.resolve_chats(&removed).await?;
                return Ok(removed);
            }
            if record == Js::Undef {
                return Err(refusal(404, format!("Sandbox \"{id}\" not found")));
            }
            let gone = status_is(&record, "removed");
            if !gone && !status_is(&record, "failed") {
                let message = "Only a deleted or failed sandbox's chats can be purged";
                return Err(refusal(409, message));
            }
            let (_, host) = self.engine()?;
            let busy = host.call("isBusy", vec![record.clone()]).await;
            if busy.map_err(|error| failed("looking for running chats", error.message))?.truthy() {
                return Err(refusal(409, "A chat in this sandbox is still running"));
            }
            let removed =
                if gone { record } else { self.change("release", id, force(true)).await? };
            self.ask_node("sandbox-purge-chats", json!({ "id": id })).await?;
            Ok(removed)
        });
        let removed = sandbox_message(&removed.await?).map_err(unreadable)?;
        Ok(DeleteSandboxResponse { sandbox: Some(removed) })
    }

    /// The sandbox's record (`Undef` when there is none) and what Node knows,
    /// asked before anything changes.
    pub async fn known(&self, id: &str) -> Result<(Js, Context), Answer> {
        let record = self.record(id).await?;
        let servers = servers_of(std::slice::from_ref(&record));
        let context = Context::ask(&self.node, &servers).await?;
        Ok((record, context))
    }

    /// One operation of the engine on the sandbox `id`.
    async fn change(&self, op: &str, id: &str, mut args: Vec<(&str, Js)>) -> Result<Js, Answer> {
        let (engine, _) = self.engine()?;
        args.push(("id", Js::str(id)));
        engine.call(op, Js::obj(args)).await.map_err(refused)
    }

    async fn ask_node(&self, name: &str, body: Value) -> Result<Value, Answer> {
        query_within(&self.node, name, &body, HOST_LIMIT)
            .await
            .map_err(|error| node_query_failed("asking Node about the sandbox's chats", error))
    }

    pub fn rules(&self) -> Result<Rules, Answer> {
        let (_, engine) = self.engine()?;
        Ok(Rules { engine, database: self.store()?.database })
    }

    /// The full sandbox plus who uses it, as the Admin list shows it.
    async fn full(&self, record: Js, context: Context) -> Result<Sandbox, Answer> {
        let store = self.store()?;
        let data_dir = self.data_dir();
        let sandbox = blocking(move || {
            let mut sandbox = sandbox_message(&store.with_chats(&record, &context.last_output)?)?;
            let rows = overview(&store.database, &data_dir, vec![record], &context)??;
            if let Some(row) = rows.into_iter().next() {
                sandbox.server_label = row.server_label;
                sandbox.project_name = row.project_name;
                sandbox.activity_at = row.activity_at;
            }
            Ok(sandbox)
        });
        sandbox.await.map_err(unreadable)
    }

    /// Save how many of the sandbox's commits no remote branch has
    /// (`refreshUnpushed`). When Git can't count them, the saved number stays.
    pub async fn count_unpushed(&self, id: &str, record: Js) -> Result<Js, Answer> {
        let rules = self.rules()?;
        let args = Js::obj(vec![("record", record.clone())]);
        let count = run("worktrees.unpushedCount", &args, &Js::obj(vec![]), &rules).await;
        let count = match count {
            Ok(count) => count.to_number(),
            Err(error) => {
                eprintln!(
                    "[coc-server] the unpushed commits of sandbox {id} were not counted, keeping the saved number: {}",
                    error.message
                );
                return Ok(record);
            }
        };
        let mut latest = self.record(id).await?;
        if latest == Js::Undef {
            return Ok(record);
        }
        let saved = latest.prop("unpushedCommits");
        let saved = if saved.is_nullish() { 0.0 } else { saved.to_number() };
        if status_is(&latest, "removed") || saved == count {
            return Ok(latest);
        }
        let count = if count > 0.0 { Js::Num(count) } else { Js::Undef };
        latest.set("unpushedCommits", count);
        let saved = rules.engine.call("putRecord", vec![latest.clone()]).await;
        saved.map_err(|error| failed("saving the sandbox", error.message))?;
        Ok(latest)
    }

    /// The record as it is now; `Undef` when there is none.
    pub async fn record(&self, id: &str) -> Result<Js, Answer> {
        let (store, id) = (self.store()?, id.to_owned());
        blocking(move || store.record(&id)).await.map_err(unreadable)
    }

    /// Mark a closed or removed sandbox's chats resolved, so a chat whose
    /// folder is gone leaves the Inbox and Threads lists until it runs again.
    async fn resolve_chats(&self, record: &Js) -> Result<(), Answer> {
        let (database, workspace) = (self.store()?.database, record.prop("workspaceId"));
        let resolved = blocking(move || {
            let ids = rule(
                "chats.toResolve",
                Js::obj(vec![("chats", chat_facts(&database, &workspace)?)]),
            )?;
            let ids: Vec<String> = items(&ids).iter().map(text).collect();
            let at = iso_from_millis(now_millis());
            for id in &ids {
                resolve(&database, id, &at)?;
            }
            Ok(ids)
        });
        let resolved = resolved.await.map_err(|error| failed("resolving the chats", error))?;
        for id in resolved {
            let body = json!({ "chatId": id, "change": "updated" });
            send_event(&self.node, "chat-changed", &body).await;
        }
        Ok(())
    }
}

/// Mark one chat resolved, keeping the rest of its metadata.
fn resolve(database: &Database, id: &str, at: &str) -> Result<(), String> {
    let write = || -> Result<Result<(), String>, SqliteError> {
        let Some(head) = get_process_head_json(database, id, true)? else { return Ok(Ok(())) };
        let Some(head) = Js::parse(&head) else { return Ok(Err(format!("chat {id} is not JSON"))) };
        let mut metadata = Js::Obj(head.prop("metadata").spread_entries());
        let mark = Js::obj(vec![("resolved", Js::Bool(true)), ("at", Js::str(at))]);
        metadata.set("threadResolution", mark);
        let updates = Js::obj(vec![("metadata", metadata)]).stringify().unwrap_or_default();
        update_process_json(database, id, &updates, &["metadata".to_owned()])?;
        Ok(Ok(()))
    };
    let failed = |error: SqliteError| error.to_string();
    database.transaction_with(write).map_err(failed)?.map_err(failed)?
}
