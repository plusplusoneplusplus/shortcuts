//! Starting a Ralph session (`CreateAutomation ralph`): a goal run at once or
//! after an interview (`launch`), an interview whose goal the user approved
//! (`interview`, or `approval` when it runs elsewhere), and an Ask chat that
//! becomes an interview (`promote`). For `node` this is coc's
//! `server/ralph/ralph-launch-service.ts` and `server/routes/ralph-{start,
//! grilling-approval,promote}-ops.ts`; checks run in its order and with its
//! texts.
//!
//! Node says whether Ralph is on (`ralph-capabilities`), puts the first task in
//! its queue (`ralph-enqueue`), and brings a result that came before its owner
//! was known (`ralph-admitted`); see coc's `server/ralph/front-ralph.ts`.

use coc_api::v1::ralph_start::Kind;
use coc_api::v1::{
    RalphCapabilities, RalphExecution, RalphInterviewStart, RalphLaunch,
    RalphPromote, RalphStart, RalphStartApproval, RalphStartResult,
};
use coc_api::json::Struct;
use coc_native_core::dreams::now_millis;
use coc_native_core::forge_git::repo::{ExecOptions, RepoGit};
use coc_native_core::forge_git::safe_directory;
use coc_native_core::forge_queue::{ensure_queue_process_id, to_queue_process_id, to_task_id};
use coc_native_core::forge_utils::js_trim;
use coc_native_core::ralph::grilling::{self, is_valid_goal};
use coc_native_core::ralph::json::Js;
use coc_native_core::ralph::prompts::{
    build_ralph_synthesis_prompt, RALPH_SYNTHESIS_HINT_MAX_LENGTH,
};
use coc_native_core::ralph::tasks::build_iteration_task;
use coc_native_core::repos::rules::worktree_request;
use coc_native_core::shared_reference;
use coc_native_core::sqlite::{Database, Error as SqliteError};
use coc_native_core::store::domain::workspace_json;
use coc_native_core::store::process_ops::{append_turn, get_turns_json, update_process_json};
use coc_native_core::store::workspace::get_workspace_row;
use serde::Deserialize;
use serde_json::json;

use super::chat_queue::{head, refuse, workspace_of};
use super::chat_reads::blocking;
use super::git_worktrees;
use super::ralph_runs::{
    asked_ai, conflict, invalid, is_folder, is_phase, now, units, RalphRuns, Selection, Session,
};
use super::{failed, node_query_failed, Answer, Code, ConnectError};
use crate::chat_messages::values::{number, object, slice, string, text, Read};
use crate::json::{json_struct, struct_json};
use crate::rpc::{query_and_wait, query_as, send_event};

const TITLE_LENGTH: usize = 80;
const TARGET_LENGTH: usize = 500;
const HEAD_TIMEOUT_MS: u64 = 10_000;
const NO_START: &str = "Ralph session is not awaiting Start approval";
const OFF: &str = "Ralph is disabled (ralph.enabled)";

/// Node's answer to `ralph-capabilities`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Capabilities {
    grilling: bool,
    approved_start: bool,
    version: i32,
}

/// The first iteration of a session, before its worktree and journal exist.
struct First<'a> {
    repo: &'a str,
    session: &'a str,
    goal: &'a str,
    most: f64,
    ai: Selection,
    /// Where to run without a worktree.
    directory: Option<String>,
    folder: Option<String>,
    worktree: Option<Js>,
    context: Js,
    title: Option<String>,
}

fn filled(value: &str) -> Option<&str> {
    Some(value).filter(|value| !value.is_empty())
}

fn some(value: Option<&str>) -> Option<String> {
    value.map(str::to_owned)
}

/// `ralph-<ms>-<6 base36>`.
fn new_session() -> String {
    let mut random = uuid::Uuid::new_v4().as_u128();
    let mut digit = || {
        let digit = b"0123456789abcdefghijklmnopqrstuvwxyz"[(random % 36) as usize];
        random /= 36;
        char::from(digit)
    };
    let random: String = (0..6).map(|_| digit()).collect();
    format!("ralph-{}-{random}", now_millis())
}

/// The checked goal of a request.
fn asked_goal(goal: &str) -> Read<&str> {
    filled(js_trim(goal)).ok_or_else(|| invalid("Missing or empty field: goalSpec"))
}

fn asked_worktree(worktree: Option<&Struct>) -> Read<Option<Js>> {
    let request = worktree_request(&worktree.map_or(Js::Undef, struct_json));
    match string(&request, "error") {
        Some(error) => Err(invalid(error)),
        None => Ok(object(&request, "value").cloned()),
    }
}

/// What a launch or a start made, as its answer.
fn answer(started: &Js) -> RalphStartResult {
    RalphStartResult {
        chat_id: text(started, "processId").to_owned(),
        session_id: text(started, "sessionId").to_owned(),
        repo_id: text(started, "workspaceId").to_owned(),
        phase: text(started, "phase").to_owned(),
        worktree: object(started, "worktree").map(json_struct),
        worktree_warning: text(started, "worktreeWarning").to_owned(),
        ..Default::default()
    }
}

/// A chat's stored Ralph context.
fn ralph_of(chat: &Js) -> Option<&Js> {
    object(object(chat, "metadata")?, "ralph")
}

/// The branch name's text: the first line of the goal, without its `#`s.
fn slug(goal: &str) -> &str {
    let first = goal.split('\n').map(js_trim).find(|line| !line.is_empty()).unwrap_or_default();
    filled(js_trim(first.trim_start_matches('#'))).unwrap_or("ralph")
}

/// The stored chat `id`, also when it was stored under its task's id.
fn stored_chat(database: &Database, id: &str) -> Read<Js> {
    let mut chat = head(database, id)?;
    if let (None, Some(task)) = (&chat, to_task_id(id)) {
        chat = head(database, &task)?;
    }
    chat.ok_or_else(|| refuse(Code::NotFound, "Process not found"))
}

/// Changes the metadata of a chat as it is now; `change` may refuse.
fn change_metadata<T>(
    database: &Database,
    chat: &str,
    change: impl FnOnce(&Js, &mut Js) -> Read<T>,
) -> Read<T> {
    let write_failed = |error: SqliteError| failed("updating the chat", error);
    let step = || {
        let stored = stored_chat(database, chat)?;
        let mut metadata = stored.prop("metadata").spread(Vec::new());
        let done = change(&stored, &mut metadata)?;
        let updates = Js::obj(vec![("metadata", metadata)]).stringify().unwrap_or_default();
        update_process_json(database, chat, &updates, &["metadata".to_owned()])
            .map_err(write_failed)?;
        Ok(done)
    };
    database.transaction_with(step).map_err(write_failed)?
}

/// The commit checked out in `folder`, if there is one.
pub(crate) async fn head_commit(folder: String) -> Option<String> {
    let safe_directory = safe_directory::entry_for(&folder).await;
    let read = move || {
        let args = ["rev-parse", "HEAD"].map(str::to_owned);
        let options = ExecOptions { timeout_ms: HEAD_TIMEOUT_MS, ..ExecOptions::exec() };
        RepoGit::open(folder, safe_directory).exec(&args, &options).ok()
    };
    let commit = tokio::task::spawn_blocking(read).await.ok().flatten()?;
    let commit = js_trim(&commit);
    let whole = commit.len() == 40 && commit.bytes().all(|byte| byte.is_ascii_hexdigit());
    whole.then(|| commit.to_owned())
}

impl RalphRuns {
    pub async fn start(&self, asked: RalphStart) -> Read<RalphStartResult> {
        self.database()?;
        let chat = |id: String| match id.is_empty() {
            true => Err(invalid("chat_id is required")),
            false => Ok(id),
        };
        match asked.kind.ok_or_else(|| invalid("a start kind is required"))? {
            Kind::Capabilities(_) => {
                let Capabilities { grilling, approved_start, version } =
                    self.capabilities().await?;
                let capabilities = RalphCapabilities { grilling, approved_start, version };
                Ok(RalphStartResult { capabilities: Some(capabilities), ..Default::default() })
            }
            Kind::Launch(launch) => self.launch(launch).await,
            Kind::Interview(start) => self.interview(chat(start.chat_id.clone())?, start).await,
            Kind::Approval(approval) => self.approve(chat(approval.chat_id.clone())?, approval).await,
            Kind::Promote(promote) => self.promote(chat(promote.chat_id.clone())?, promote).await,
        }
    }

    async fn capabilities(&self) -> Read<Capabilities> {
        query_as(&self.node, "ralph-capabilities", &json!({}))
            .await
            .map_err(|error| node_query_failed("asking whether Ralph is on", error))
    }

    /// The folder of a registered repo.
    async fn repo_folder(&self, repo: &str) -> Read<Option<String>> {
        let (database, repo) = (self.database()?, repo.to_owned());
        blocking(move || {
            let row = get_workspace_row(&database, &repo);
            let row = row.map_err(|error| failed("reading the repos", error))?;
            let repo = row.and_then(|row| Js::parse(&workspace_json(&row)));
            Ok(repo.map(|repo| text(&repo, "rootPath").to_owned()))
        })
        .await
    }

    async fn chat(&self, id: &str) -> Read<Js> {
        let (database, id) = (self.database()?, id.to_owned());
        blocking(move || stored_chat(&database, &id)).await
    }

    /// The task as its queue has it, also once it has ended.
    async fn task(&self, id: &str) -> Read<Option<Js>> {
        let queue = self.queue()?;
        // Waits for the changes made so far.
        queue.context("", false).await?;
        Ok(queue.queues.read(None, |queue| queue.tasks.task(id).cloned()).into_iter().flatten().next())
    }

    async fn chat_changed(&self, chat: &str) {
        let body = json!({ "chatId": chat, "change": "updated" });
        send_event(&self.node, "chat-changed", &body).await;
    }

    /// One operation on an interview's state.
    async fn grill(
        &self,
        session: &Session,
        op: &'static str,
        args: Vec<(&'static str, Js)>,
    ) -> Read<Result<Js, String>> {
        let mut entries =
            vec![("op", Js::str(op)), ("ws", Js::str(&session.repo)), ("sid", Js::str(&session.id))];
        entries.extend(args);
        let (data_dir, op) = (session.data_dir.clone(), Js::obj(entries));
        blocking(move || Ok(grilling::run(&data_dir, &op).map_err(|error| error.to_string()))).await
    }

    async fn interview_state(&self, session: &Session) -> Read<Js> {
        let state = self.grill(session, "read", Vec::new()).await?;
        state.map_err(|error| failed("reading the interview's state", error))
    }

    async fn store_interview(&self, session: &Session, state: &Js) -> Read<()> {
        let stored = self.grill(session, "write", vec![("state", state.clone())]).await?;
        stored.map(drop).map_err(|error| failed("storing the interview's state", error))
    }

    /// Whether the goal the user reviewed is still the interview's.
    async fn is_reviewed(&self, session: &Session, state: &Js, revision: &str) -> Read<bool> {
        let goal = state.prop("goal");
        if !goal.truthy() || string(&goal, "revision") != Some(revision) {
            return Ok(false);
        }
        let intact = self.grill(session, "validatedGoal", vec![("state", state.clone())]).await?;
        Ok(intact.map_err(|error| failed("reading the interview's goal", error))?.truthy())
    }

    async fn launch(&self, asked: RalphLaunch) -> Read<RalphStartResult> {
        if !asked.repo_id.is_empty() && !is_folder(&asked.repo_id) {
            return Err(invalid("Invalid repo_id"));
        }
        let started = match asked.request_id.as_str() {
            "" => self.launch_once(&asked, new_session()).await,
            _ => self.launch_approved(&asked).await,
        };
        started.map(|started| answer(&started))
    }

    /// A launch that is asked for with an id of its own happens once, however
    /// often it is asked for: what became of it is kept beside the session.
    async fn launch_approved(&self, asked: &RalphLaunch) -> Read<Js> {
        let id = &asked.request_id;
        if id.len() != 36 || uuid::Uuid::try_parse(id).is_err() || asked.repo_id.is_empty() {
            return Err(invalid("Invalid or unavailable Ralph admission identity"));
        }
        let session = self.session(&asked.repo_id, &format!("ralph-approved-{id}"))?;
        let turn = self.turn(&session.repo, &session.id);
        let _held = turn.lock().await;
        let of = session.clone();
        let prior = blocking(move || {
            grilling::read_admission(&of.data_dir, &of.repo, &of.id)
                .map_err(|error| failed("reading what became of the launch", error))
        });
        let prior = prior.await?;
        let goal = Js::str(&asked.goal_spec);
        let entry = Js::opt_str(filled(&asked.entry_point));
        if prior.truthy() && (prior.prop("goalSpec") != goal || prior.prop("entryPoint") != entry) {
            let why = "Ralph admission identity already belongs to another goal or entry point";
            return Err(invalid(why));
        }
        let result = prior.prop("result");
        if result.prop("ok").truthy() {
            return Ok(result);
        }
        let grills = asked.entry_point == "grill";
        let phase = if grills { "grilling" } else { "executing" };
        let accepted = Js::obj(vec![
            ("ok", Js::Bool(true)),
            ("processId", Js::Str(to_queue_process_id(id))),
            ("sessionId", Js::str(&session.id)),
            ("phase", Js::str(phase)),
            ("workspaceId", Js::str(&session.repo)),
        ]);
        let store = async |status: &str, result: Js| {
            let admission = Js::obj(vec![
                ("goalSpec", goal.clone()),
                ("entryPoint", entry.clone()),
                ("status", Js::str(status)),
                ("result", result),
            ]);
            let of = session.clone();
            blocking(move || {
                grilling::write_admission(&of.data_dir, &of.repo, &of.id, &admission)
                    .map_err(|error| failed("storing what became of the launch", error))
            })
            .await
        };
        match text(&prior, "status") {
            "rejected" if grills => {
                let why = "The native grilling request was rejected; \
                           create a new delegation to retry.";
                return Err(invalid(string(&result, "error").unwrap_or(why)));
            }
            "admitting" if self.task(id).await?.is_some() => {
                store("admitted", accepted.clone()).await?;
                return Ok(accepted);
            }
            "admitting" => {
                return Err(invalid(
                    "Ralph admission is uncertain; inspect the target session before retrying. \
                     No new launch was attempted.",
                ));
            }
            _ => {}
        }
        if !self.capabilities().await?.grilling {
            return Err(invalid("Native Ralph admission is disabled (ralph.enabled)"));
        }
        if self.repo_folder(&session.repo).await?.is_none() {
            return Err(invalid("Native Ralph admission requires a registered owning workspace"));
        }
        store("admitting", Js::Undef).await?;
        let mut started = self.launch_once(asked, session.id.clone()).await;
        // The queue can have the task although telling so failed.
        if started.is_err() && self.task(id).await?.is_some() {
            started = Ok(accepted);
        }
        match &started {
            Ok(started) => store("admitted", started.clone()).await?,
            Err(Answer::Error(ConnectError { code: Code::InvalidArgument, message, .. })) => {
                let refused = vec![("ok", Js::Bool(false)), ("error", Js::str(message))];
                store("rejected", Js::obj(refused)).await?;
            }
            Err(_) => store("rejected", Js::Undef).await?,
        }
        started
    }

    async fn launch_once(&self, asked: &RalphLaunch, id: String) -> Read<Js> {
        if !matches!(asked.entry_point.as_str(), "" | "grill" | "execute") {
            return Err(invalid("Invalid entryPoint: expected grill or execute"));
        }
        let goal = asked_goal(&asked.goal_spec)?;
        let ai = asked_ai(asked.ai.as_ref())?;
        let title = slice(js_trim(&asked.title), TITLE_LENGTH).into_owned();
        let title = Some(title).filter(|title| !title.is_empty());
        let own = filled(&asked.request_id);
        // Only an approved launch says which chat it comes from.
        let from = own.and(filled(&asked.spawned_from_chat_id));
        if asked.entry_point == "grill" {
            return self.open_interview(asked, id, goal, ai, title, from).await;
        }
        let worktree = asked_worktree(asked.worktree.as_ref())?;
        let first = First {
            repo: &asked.repo_id,
            session: &id,
            goal,
            most: self.own_limit(&asked.repo_id).await?,
            ai,
            directory: some(filled(&asked.working_directory)),
            folder: some(filled(&asked.folder_path)),
            worktree,
            context: match from {
                Some(chat) => Js::obj(vec![("spawnedFromProcessId", Js::str(chat))]),
                None => Js::obj(Vec::new()),
            },
            title: title.clone(),
        };
        let (mut task, worktree) = self.prepare(first).await?;
        if let Some(title) = title {
            let payload = task.prop("payload").spread(vec![("customTitle", Js::Str(title))]);
            task.set("payload", payload);
        }
        if let Some(own) = own {
            task.set("id", Js::str(own));
        }
        let task = self.queue_first(&task).await?;
        Ok(started(&task, &id, worktree))
    }

    async fn queue_first(&self, task: &Js) -> Read<String> {
        self.queue_task(task).await?.map_err(|why| {
            refuse(Code::Internal, format!("Failed to enqueue the first iteration: {why}"))
        })
    }

    /// A new interview chat, whose goal is what was asked for so far.
    async fn open_interview(
        &self,
        asked: &RalphLaunch,
        id: String,
        goal: &str,
        ai: Selection,
        title: Option<String>,
        from: Option<&str>,
    ) -> Read<Js> {
        if asked.repo_id.is_empty() {
            return Err(invalid("Native Ralph grilling admission is unavailable"));
        }
        if asked.worktree.is_some() {
            return Err(invalid("Worktree execution requires Start Ralph approval"));
        }
        if !self.capabilities().await?.grilling {
            return Err(invalid("Ralph grilling is disabled (ralph.enabled)"));
        }
        if self.repo_folder(&asked.repo_id).await?.is_none() {
            return Err(invalid("Ralph grilling requires a registered local workspace"));
        }
        let task = match filled(&asked.request_id) {
            Some(own) => own.to_owned(),
            None => uuid::Uuid::new_v4().to_string(),
        };
        let session = self.session(&asked.repo_id, &id)?;
        let chat = Js::Str(to_queue_process_id(&task));
        let admitted = self.grill(&session, "admit", vec![("processId", chat.clone())]).await?;
        let admitted = admitted.map_err(invalid)?;
        if admitted.prop("fresh").truthy() {
            let most = self.own_limit(&session.repo).await?;
            let init = Js::obj(vec![
                ("originalGoal", Js::str("")),
                ("phase", Js::str("grilling")),
                ("maxIterations", Js::Num(most)),
            ]);
            let made = session.store("initSession", vec![("init", init)]).await?;
            made.map_err(|error| failed("creating the Ralph session", error.message))?;
            self.store_interview(&session, &interview(&session, chat)).await?;
            self.changed(&session).await;
        }
        let units: Vec<u16> = goal.encode_utf16().collect();
        let (prompt, skills) = shared_reference::grilling(&units, Vec::new());
        let prompt = String::from_utf16_lossy(&prompt);
        let prompt = format!("{prompt}\n\n{}", text(&admitted, "directive"));
        let skills = skills.iter().map(|skill| Js::Str(String::from_utf16_lossy(skill)));
        let mut context = Js::obj(vec![
            ("skills", Js::Arr(skills.collect())),
            ("ralph", grilling_context(&session.id)),
        ]);
        if ai.auto {
            context.set("autoProviderRouting", Js::obj(vec![("requested", Js::Bool(true))]));
        }
        context.set("spawnedFromProcessId", Js::opt_str(from));
        let some = |value: &Option<String>| Js::opt_str(value.as_deref());
        let task = Js::obj(vec![
            ("id", Js::Str(task)),
            ("type", Js::str("chat")),
            ("priority", Js::str("normal")),
            ("displayName", Js::str(title.as_deref().unwrap_or("Ralph interview"))),
            (
                "payload",
                Js::obj(vec![
                    ("kind", Js::str("chat")),
                    ("workspaceId", Js::str(&session.repo)),
                    ("mode", Js::str("ask")),
                    ("prompt", Js::Str(prompt)),
                    ("provider", some(&ai.provider)),
                    ("customTitle", some(&title)),
                    ("context", context),
                ]),
            ),
            (
                "config",
                Js::obj(vec![
                    ("model", some(&ai.model)),
                    ("reasoningEffort", some(&ai.effort)),
                    ("effortTier", some(&ai.tier)),
                ]),
            ),
        ]);
        let task = self.queue_task(&task).await?.map_err(invalid)?;
        Ok(Js::obj(vec![
            ("ok", Js::Bool(true)),
            ("processId", Js::Str(to_queue_process_id(&task))),
            ("sessionId", Js::str(&session.id)),
            ("phase", Js::str("grilling")),
            ("workspaceId", Js::str(&session.repo)),
        ]))
    }

    /// Makes the worktree and the journal of a session's first iteration;
    /// answers its task and the worktree. Without the worktree asked for,
    /// nothing is started.
    async fn prepare(&self, first: First<'_>) -> Read<(Js, Option<Js>)> {
        let worktree = match &first.worktree {
            Some(request) => Some(self.make_worktree(&first, request).await?),
            None => None,
        };
        if !first.repo.is_empty() {
            let session = self.session(first.repo, first.session)?;
            // The iteration makes what is missing.
            if let Err(error) = self.open_journal(&session, &first, worktree.as_ref()).await? {
                eprintln!("[Ralph] initSession failed for {}: {error}", session.id);
            }
            self.changed(&session).await;
        }
        let path = worktree.as_ref().map(|tree| text(tree, "path").to_owned());
        let some = |value: &Option<String>| Js::opt_str(value.as_deref());
        let task = build_iteration_task(&Js::obj(vec![
            ("workspaceId", Js::opt_str(filled(first.repo))),
            ("workingDirectory", some(&path.clone().or(first.directory))),
            ("folderPath", some(&path.or(first.folder))),
            ("sessionId", Js::str(first.session)),
            ("originalGoal", Js::str(first.goal)),
            ("iteration", Js::Num(1.0)),
            ("maxIterations", Js::Num(first.most)),
            ("dataDir", Js::Str(self.data_dir()?)),
            ("extraContext", first.context),
            ("displayName", some(&first.title)),
            ("provider", some(&first.ai.provider)),
            ("model", some(&first.ai.model)),
            ("reasoningEffort", some(&first.ai.effort)),
            ("effortTier", some(&first.ai.tier)),
            ("autoProviderRouting", Js::Bool(first.ai.auto)),
        ]));
        Ok((task.map_err(|error| failed("building the first iteration", error))?, worktree))
    }

    async fn make_worktree(&self, first: &First<'_>, request: &Js) -> Read<Js> {
        let worktrees = git_worktrees::open(self.database()?, &self.node).await?;
        let worktrees =
            worktrees.ok_or_else(|| invalid("Git worktree execution is not enabled"))?;
        if first.repo.is_empty() {
            return Err(invalid("workspaceId is required for worktree execution"));
        }
        let root = self.repo_folder(first.repo).await?.filter(|root| !root.is_empty());
        let root = root.ok_or_else(|| {
            invalid("Workspace root is not available for worktree execution")
        })?;
        let input = Js::obj(vec![
            ("workspaceId", Js::str(first.repo)),
            ("runId", Js::str(first.session)),
            ("baseRef", request.prop("baseRef")),
            ("slug", Js::str(slug(first.goal))),
            ("ralphSessionId", Js::str(first.session)),
        ]);
        let safe_directory = safe_directory::entry_for(&root).await;
        // Runs to its end also when the client goes away.
        let made = blocking(move || {
            worktrees
                .create(&RepoGit::open(root, safe_directory), &input)
                .map_err(|error| invalid(error.message))
        });
        let made = made.await?;
        let worktree = made.prop("worktree");
        if let Some(error) = string(&made, "submoduleError") {
            let path = text(&worktree, "path");
            eprintln!("[Git] Submodule update failed in {path}; continuing without it: {error}");
        }
        Ok(worktree)
    }

    /// The session's files, with the commit its work starts from: its
    /// worktree's, or the one that is checked out.
    async fn open_journal(
        &self,
        session: &Session,
        first: &First<'_>,
        worktree: Option<&Js>,
    ) -> Read<Result<(), String>> {
        let commit = match worktree {
            Some(_) => None,
            None => self.checked_out(session, first.directory.clone().or(first.folder.clone())).await?,
        };
        let commit = Js::opt_str(commit.as_deref());
        let init = Js::obj(vec![
            ("originalGoal", Js::str(first.goal)),
            ("maxIterations", Js::Num(first.most)),
            ("baselineSha", commit.clone()),
        ]);
        if let Err(error) = session.store("initSession", vec![("init", init)]).await? {
            return Ok(Err(error.message));
        }
        // An interview made the record before.
        let record = session.read("readSessionRecord").await?;
        let mut fields = Vec::new();
        if commit.truthy() && !record.prop("baselineSha").truthy() {
            fields.push(("baselineSha", commit));
        }
        if let Some(worktree) = worktree {
            fields.push(("worktree", worktree.clone()));
        }
        if fields.is_empty() {
            return Ok(Ok(()));
        }
        Ok(self.patch(session, fields).await?.map(drop))
    }

    async fn checked_out(&self, session: &Session, folder: Option<String>) -> Read<Option<String>> {
        let folder = match folder {
            Some(folder) => Some(folder),
            None => self.repo_folder(&session.repo).await?.filter(|folder| !folder.is_empty()),
        };
        Ok(match folder {
            Some(folder) => head_commit(folder).await,
            None => None,
        })
    }

    async fn patch(
        &self,
        session: &Session,
        fields: Vec<(&'static str, Js)>,
    ) -> Read<Result<Js, String>> {
        let patched = session.store("patchSessionRecord", vec![("fields", Js::obj(fields))]).await?;
        Ok(patched.map_err(|error| error.message))
    }

    /// Start the goal of a finished interview.
    async fn interview(&self, id: String, asked: RalphInterviewStart) -> Read<RalphStartResult> {
        let turn = self.turn("chat", &ensure_queue_process_id(&id));
        let _held = turn.lock().await;
        let goal = asked_goal(&asked.goal_spec)?;
        let ai = asked_ai(asked.ai.as_ref())?;
        let worktree = asked_worktree(asked.worktree.as_ref())?;
        let chat = self.chat(&id).await?;
        if text(&chat, "status") != "completed" {
            return Err(invalid("Process is not completed"));
        }
        let ralph = ralph_of(&chat).filter(|ralph| is_phase(ralph, "grilling"));
        let ralph = ralph.ok_or_else(|| invalid("Process is not in grilling phase"))?;
        let id = filled(text(ralph, "sessionId"));
        let id = id.ok_or_else(|| invalid("Process is missing Ralph session ID"))?;
        let owner = workspace_of(&chat);
        if !owner.is_empty() && !asked.repo_id.is_empty() && asked.repo_id != owner {
            return Err(conflict("Ralph grilling workspace owner mismatch"));
        }
        let repo = if owner.is_empty() { asked.repo_id } else { owner };
        let session = match repo.is_empty() {
            true => None,
            false => Some(self.session(&repo, id)?),
        };
        // An interview of an old version has no state of its own.
        let mut stored = None;
        if let Some(session) = &session {
            let state = self.interview_state(session).await?;
            if state.truthy() {
                if let Some(started) = self.earlier_start(session, &chat, &state).await? {
                    return Ok(started);
                }
                if !self.is_reviewed(session, &state, &asked.goal_revision).await? {
                    return Err(conflict(
                        "Goal spec is missing, invalid or stale; \
                         synthesize and review the current goal before Start",
                    ));
                }
                if !is_valid_goal(goal) {
                    return Err(invalid("Reviewed spec requires a non-empty ## Goal section"));
                }
                if chat.prop("pendingAskUser").truthy() {
                    return Err(conflict("Answer the pending interview questions before Start"));
                }
                if !is_phase(&session.read("readSessionRecord").await?, "grilling") {
                    return Err(conflict(NO_START));
                }
                stored = Some((session, state));
            }
        }
        let most = match number(ralph, "maxIterations") {
            Some(most) => most,
            None => self.own_limit(&repo).await?,
        };
        let first = First {
            repo: &repo,
            session: id,
            goal,
            most,
            ai,
            directory: some(string(&chat, "workingDirectory")),
            folder: None,
            worktree,
            context: Js::Undef,
            title: None,
        };
        let (mut task, worktree) = self.prepare(first).await?;
        let own = uuid::Uuid::new_v4().to_string();
        task.set("id", Js::str(&own));
        let Some((session, state)) = stored else {
            let task = self.queue_first(&task).await?;
            return Ok(answer(&started(&task, id, worktree)));
        };
        // Stored first: whatever happens next, the goal is started once.
        let start = Js::obj(vec![
            ("taskId", Js::str(&own)),
            ("goalSpec", Js::str(goal)),
            ("status", Js::str("admitting")),
        ]);
        let mut state = self.reserve(session, state, start).await?;
        let fields = vec![
            ("phase", Js::str("executing")),
            ("originalGoal", Js::str(goal)),
            ("maxIterations", Js::Num(most)),
        ];
        let executing = self.patch(session, fields).await?;
        let mut queued = match executing {
            Ok(_) => self.queue_first(&task).await,
            Err(error) => Err(failed("starting the Ralph session", error)),
        };
        if queued.is_err() && self.task(&own).await?.is_some() {
            queued = Ok(own);
        }
        let status = if queued.is_ok() { "admitted" } else { "rejected" };
        let mut start = state.prop("start").spread(vec![("status", Js::str(status))]);
        if let Ok(task) = &queued {
            start.set("taskId", Js::str(task));
        }
        state.set("start", start);
        self.store_interview(session, &state).await?;
        if queued.is_err() {
            let back = self.patch(session, vec![("phase", Js::str("grilling"))]).await?;
            back.map_err(|error| failed("taking the start back", error))?;
        }
        self.changed(session).await;
        Ok(answer(&started(&queued?, id, worktree)))
    }

    /// What an interview that was started before began; `None` when it was not,
    /// or its start failed.
    async fn earlier_start(
        &self,
        session: &Session,
        chat: &Js,
        state: &Js,
    ) -> Read<Option<RalphStartResult>> {
        let start = state.prop("start");
        if !start.truthy() && !self.capabilities().await?.grilling {
            return Err(refuse(Code::Internal, OFF));
        }
        if state.prop("processId") != chat.prop("id") {
            return Err(conflict("Ralph grilling conversation owner mismatch"));
        }
        if !start.truthy() || text(&start, "status") == "rejected" {
            return Ok(None);
        }
        if start.prop("targetKey").truthy() {
            let execution = start.prop("execution");
            if execution.truthy() {
                return Ok(Some(answer(&execution)));
            }
            return Err(conflict(
                "Start approval belongs to another target; \
                 recover admission on that approved target",
            ));
        }
        let task = text(&start, "taskId");
        if text(&start, "status") != "admitted" {
            if self.task(task).await?.is_none() {
                return Err(conflict(
                    "Start admission is uncertain; inspect the session before retrying",
                ));
            }
            let start = start.spread(vec![("status", Js::str("admitted"))]);
            self.store_interview(session, &state.spread(vec![("start", start)])).await?;
        }
        Ok(Some(answer(&started(task, &session.id, None))))
    }

    /// Stores the user's approval of the goal in `state`, unless it changed.
    async fn reserve(&self, session: &Session, state: Js, start: Js) -> Read<Js> {
        let next = self.grill(session, "start", vec![("state", state), ("start", start)]).await?;
        let next = next.map_err(|error| failed("storing the approval", error))?;
        Some(next).filter(Js::truthy).ok_or_else(|| {
            conflict("The interview changed meanwhile; review the current goal before Start")
        })
    }

    /// Reserve the start of an interview's goal in another repo or on another
    /// server, then keep what was started there.
    async fn approve(&self, id: String, asked: RalphStartApproval) -> Read<RalphStartResult> {
        let turn = self.turn("chat", &ensure_queue_process_id(&id));
        let _held = turn.lock().await;
        let (database, of) = (self.database()?, id.clone());
        let chat = blocking(move || head(&database, &of)).await?;
        let chat =
            chat.ok_or_else(|| refuse(Code::NotFound, "Grilling process not found"))?;
        let ralph = ralph_of(&chat).filter(|ralph| is_phase(ralph, "grilling"));
        let session = ralph.and_then(|ralph| filled(text(ralph, "sessionId")));
        let repo = workspace_of(&chat);
        let session = session.filter(|_| !repo.is_empty());
        let session =
            session.ok_or_else(|| conflict("Process is not a native grilling interview"))?;
        let session = self.session(&repo, session)?;
        let state = self.interview_state(&session).await?;
        if !state.truthy() || state.prop("processId") != chat.prop("id") {
            return Err(conflict("Grilling owner mismatch"));
        }
        if let Some(execution) = asked.execution {
            return self.keep_execution(&id, &session, state, &asked.request_id, execution).await;
        }
        let target = asked.target_key;
        if target.is_empty() || units(&target) > TARGET_LENGTH {
            return Err(invalid("Missing execution target identity"));
        }
        let start = state.prop("start");
        let waits =
            text(&chat, "status") == "completed" && !chat.prop("pendingAskUser").truthy();
        if !start.prop("execution").truthy() && !waits {
            return Err(conflict("Interview is no longer awaiting Start approval"));
        }
        if start.truthy() {
            if string(&start, "targetKey") != Some(&target)
                || text(&start, "goalSpec") != asked.goal_spec
            {
                return Err(conflict(
                    "This interview already has a Start approval for another target or goal",
                ));
            }
            return Ok(RalphStartResult {
                request_id: text(&start, "taskId").to_owned(),
                execution: object(&start, "execution").map(execution_of),
                ..Default::default()
            });
        }
        if !self.capabilities().await?.grilling {
            return Err(refuse(Code::Internal, OFF));
        }
        if !self.is_reviewed(&session, &state, &asked.goal_revision).await? {
            return Err(conflict(
                "Goal spec is missing, invalid or stale; \
                 review the current synthesis before Start",
            ));
        }
        if !is_valid_goal(&asked.goal_spec) {
            return Err(invalid("Reviewed spec requires ## Goal"));
        }
        let request_id = uuid::Uuid::new_v4().to_string();
        let start = Js::obj(vec![
            ("taskId", Js::str(&request_id)),
            ("goalSpec", Js::str(js_trim(&asked.goal_spec))),
            ("status", Js::str("admitting")),
            ("targetKey", Js::Str(target)),
        ]);
        self.reserve(&session, state, start).await?;
        Ok(RalphStartResult { request_id, ..Default::default() })
    }

    /// The approved goal runs: `execution` says where.
    async fn keep_execution(
        &self,
        chat: &str,
        session: &Session,
        state: Js,
        request: &str,
        execution: RalphExecution,
    ) -> Read<RalphStartResult> {
        let start = state.prop("start");
        let target = string(&start, "targetKey").filter(|target| !target.is_empty());
        let Some(target) = target.filter(|_| string(&start, "taskId") == Some(request)) else {
            return Err(conflict("Approval receipt mismatch"));
        };
        if !target.ends_with(&format!(":{}", execution.repo_id)) {
            return Err(conflict("Execution workspace does not match the approved target"));
        }
        let kept = Js::obj(vec![
            ("workspaceId", Js::str(&execution.repo_id)),
            ("sessionId", Js::str(&execution.session_id)),
            ("processId", Js::str(&execution.chat_id)),
            ("remote", Js::Bool(execution.remote)),
        ]);
        let earlier = start.prop("execution");
        if earlier.truthy() && earlier != kept {
            return Err(conflict("Approval already belongs to another execution"));
        }
        if !execution.remote && !self.runs_here(&execution).await? {
            return Err(conflict("Local execution admission identity cannot be verified"));
        }
        let start =
            start.spread(vec![("status", Js::str("admitted")), ("execution", kept.clone())]);
        self.store_interview(session, &state.spread(vec![("start", start)])).await?;
        let launched = kept.spread(vec![
            ("executionProcessId", Js::str(&execution.chat_id)),
            ("launchedAt", Js::Str(now())),
        ]);
        let (database, of) = (self.database()?, chat.to_owned());
        blocking(move || {
            change_metadata(&database, &of, |_, metadata| {
                metadata.set("ralphLaunchedSession", launched);
                Ok(())
            })
        })
        .await?;
        self.chat_changed(chat).await;
        // Its result can have come before this.
        let body = json!({ "workspaceId": session.repo, "processId": chat });
        query_and_wait(&self.node, "ralph-admitted", &body)
            .await
            .map_err(|error| node_query_failed("telling Node where the goal runs", error))?;
        Ok(RalphStartResult { admitted: true, ..Default::default() })
    }

    /// Whether the named chat or its task is the named session's in that repo.
    async fn runs_here(&self, execution: &RalphExecution) -> Read<bool> {
        let (database, id) = (self.database()?, execution.chat_id.clone());
        let chat = blocking(move || head(&database, &id)).await?;
        let task = match to_task_id(&execution.chat_id) {
            Some(task) => self.task(&task).await?,
            None => None,
        };
        let queued = task.map(|task| task.prop("payload"));
        let of_chat = chat.as_ref().map(workspace_of).filter(|repo| !repo.is_empty());
        let of_task = || queued.as_ref().map(|task| text(task, "workspaceId").to_owned());
        let ralph = match (&chat, &queued) {
            (Some(chat), _) => ralph_of(chat).cloned(),
            (None, Some(task)) => Some(task.prop("context").prop("ralph")),
            (None, None) => None,
        };
        Ok(of_chat.or_else(of_task).as_ref() == Some(&execution.repo_id)
            && ralph.is_some_and(|ralph| text(&ralph, "sessionId") == execution.session_id))
    }

    /// Turn a finished Ask chat into an interview that already has its
    /// answers: its next turn writes the goal.
    async fn promote(&self, id: String, asked: RalphPromote) -> Read<RalphStartResult> {
        let guidance = js_trim(&asked.extra_guidance).to_owned();
        if units(&guidance) > RALPH_SYNTHESIS_HINT_MAX_LENGTH {
            return Err(invalid(format!(
                "extraGuidance exceeds {RALPH_SYNTHESIS_HINT_MAX_LENGTH} characters"
            )));
        }
        let turn = self.turn("chat", &ensure_queue_process_id(&id));
        let _held = turn.lock().await;
        let (database, of, session_id) = (self.database()?, id, new_session());
        let ralph = grilling_context(&session_id);
        let (writes, context) = (database.clone(), ralph.clone());
        let promoted = blocking(move || {
            let id = text(&stored_chat(&writes, &of)?, "id").to_owned();
            let turns = get_turns_json(&writes, &id);
            let turns = turns.map_err(|error| failed("reading the chat's messages", error))?;
            change_metadata(&writes, &id, |chat, metadata| {
                let seed = promotable(chat, &Js::parse(&turns).unwrap_or(Js::Undef))?;
                metadata.set("ralph", context);
                Ok((chat.clone(), seed))
            })
        });
        let (chat, seed) = promoted.await?;
        let id = text(&chat, "id");
        self.chat_changed(id).await;
        let folder = object(&chat, "metadata").and_then(|metadata| string(metadata, "folderPath"));
        let directory = string(&chat, "workingDirectory").or(folder);
        let owner = workspace_of(&chat);
        let repo = filled(&asked.repo_id).or(filled(&owner));
        if let Some(repo) = repo {
            let session = self.session(repo, &session_id)?;
            self.store_interview(&session, &interview(&session, Js::str(id))).await?;
            let commit = self.checked_out(&session, some(directory)).await?;
            let init = Js::obj(vec![
                ("originalGoal", Js::str("")),
                ("phase", Js::str("grilling")),
                ("maxIterations", Js::Num(self.own_limit(repo).await?)),
                ("baselineSha", Js::opt_str(commit.as_deref())),
            ]);
            session.mark("initSession", vec![("init", init)]).await?;
            self.changed(&session).await;
        }
        if !guidance.is_empty() {
            self.show_guidance(id, &guidance).await;
        }
        let some = |value: Option<&str>| Js::opt_str(value);
        let prompt = build_ralph_synthesis_prompt(filled(&guidance), seed.as_deref());
        let context =
            Js::obj(vec![("ralph", ralph), ("skills", Js::Arr(vec![Js::str("grill-me")]))]);
        let task = Js::obj(vec![
            ("id", Js::opt_str(to_task_id(id).as_deref())),
            ("processId", Js::str(id)),
            ("type", Js::str("chat")),
            ("priority", Js::str("normal")),
            ("repoId", some(repo)),
            ("folderPath", some(folder)),
            (
                "payload",
                Js::obj(vec![
                    ("kind", Js::str("chat")),
                    ("mode", Js::str("ask")),
                    ("prompt", Js::Str(prompt)),
                    ("processId", Js::str(id)),
                    ("workspaceId", some(repo)),
                    ("workingDirectory", some(directory)),
                    ("folderPath", some(folder)),
                    ("context", context),
                ]),
            ),
            ("config", Js::obj(Vec::new())),
        ]);
        let queued = self.enqueue(Ok(task), "Failed to enqueue Ralph synthesis turn").await;
        if queued.is_err() {
            // An Ask chat again, which can be promoted once more.
            let of = id.to_owned();
            let back = blocking(move || {
                change_metadata(&database, &of, |_, metadata| {
                    metadata.remove("ralph");
                    Ok(())
                })
            });
            // `failed` has logged the error.
            if back.await.is_ok() {
                self.chat_changed(id).await;
            }
        }
        Ok(RalphStartResult {
            chat_id: ensure_queue_process_id(id),
            session_id,
            synthesis_chat_id: to_queue_process_id(&queued?),
            ..Default::default()
        })
    }

    /// The user's guidance as a message of their own in the chat. The model is
    /// not told of it (`displayOnly`): the prompt has it.
    async fn show_guidance(&self, chat: &str, guidance: &str) {
        let Ok(database) = self.database() else { return };
        let turn = Js::obj(vec![
            ("role", Js::str("user")),
            ("content", Js::str(guidance)),
            ("timestamp", Js::Str(now())),
            ("turnIndex", Js::Num(0.0)),
            ("timeline", Js::Arr(Vec::new())),
            ("displayOnly", Js::Bool(true)),
        ]);
        let of = chat.to_owned();
        let shown = blocking(move || {
            append_turn(&database, &of, turn, &now())
                .map_err(|error| failed("showing the guidance", error))
        });
        // `failed` has logged the error.
        if shown.await.is_ok() {
            self.chat_changed(chat).await;
        }
    }
}

fn grilling_context(session: &str) -> Js {
    Js::obj(vec![("phase", Js::str("grilling")), ("sessionId", Js::str(session))])
}

/// The state of an interview that begins.
fn interview(session: &Session, chat: Js) -> Js {
    Js::obj(vec![
        ("workspaceId", Js::str(&session.repo)),
        ("sessionId", Js::str(&session.id)),
        ("processId", chat),
    ])
}

fn started(task: &str, session: &str, worktree: Option<Js>) -> Js {
    let mut started = Js::obj(vec![
        ("ok", Js::Bool(true)),
        ("processId", Js::Str(to_queue_process_id(task))),
        ("sessionId", Js::str(session)),
    ]);
    if let Some(worktree) = worktree {
        let warning = worktree.prop("sourceDirtyWarning");
        started.set("worktree", worktree);
        if warning.truthy() {
            started.set("worktreeWarning", warning);
        }
    }
    started
}

fn execution_of(execution: &Js) -> RalphExecution {
    RalphExecution {
        repo_id: text(execution, "workspaceId").to_owned(),
        session_id: text(execution, "sessionId").to_owned(),
        chat_id: text(execution, "processId").to_owned(),
        remote: execution.prop("remote") == Js::Bool(true),
    }
}

/// Refuses a chat that can't become an interview; answers the goal its last
/// reply already has.
fn promotable(chat: &Js, turns: &Js) -> Read<Option<String>> {
    if text(chat, "status") != "completed" {
        return Err(invalid("Process is not completed"));
    }
    let of = |key: &str| object(chat, "metadata").map_or("", |metadata| text(metadata, key));
    if (of("type"), of("mode")) != ("chat", "ask") {
        return Err(invalid("Only completed ask-mode chats can be promoted to Ralph"));
    }
    if ralph_of(chat).is_some() {
        return Err(invalid("Process already has a Ralph context"));
    }
    let Js::Arr(turns) = turns else { return Err(failed("reading the chat's messages", "no list")) };
    let last = turns.iter().rfind(|turn| text(turn, "role") == "assistant");
    let last = last.ok_or_else(|| invalid("Process has no assistant turns to synthesize"))?;
    Ok(goal_section(text(last, "content")).map(str::to_owned))
}

/// From the first `## Goal` of a reply on.
fn goal_section(reply: &str) -> Option<&str> {
    // Not `match_indices`, which skips the second `##` of a `###`.
    let from = reply.char_indices().map(|(at, _)| &reply[at..]).find(|from| {
        from.strip_prefix("##").is_some_and(|rest| {
            let word = js_trim_start(rest);
            word.len() < rest.len() && word.starts_with("Goal")
        })
    });
    from.map(js_trim)
}

fn js_trim_start(text: &str) -> &str {
    let end = js_trim(text);
    match end.is_empty() {
        true => end,
        false => &text[text.find(end).unwrap_or_default()..],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_goal_names_its_branch() {
        assert_eq!(slug("\n  \r\n ## Fix  it \nmore"), "Fix  it");
        assert_eq!(slug("plain"), "plain");
        assert_eq!(slug("###"), "ralph");
    }

    #[test]
    fn a_reply_gives_its_goal() {
        assert_eq!(goal_section("Text\n## Goal\nDo it\n"), Some("## Goal\nDo it"));
        assert_eq!(goal_section("### \n Goal x"), Some("## \n Goal x"));
        assert_eq!(goal_section("##Goal"), None);
        assert_eq!(goal_section("## Goals"), Some("## Goals"));
        assert_eq!(goal_section("none"), None);
    }

    #[test]
    fn sessions_have_ids_of_their_own() {
        let (one, two) = (new_session(), new_session());
        assert_ne!(one, two);
        assert_eq!(one.rsplit('-').next().map(str::len), Some(6));
    }
}
