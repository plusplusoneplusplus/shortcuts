//! Ralph sessions on `AutomationService`: a repo's sessions, one with its
//! journal, and the actions on one (continue, new loop, resume, answer, stop,
//! submit a pull request, change the limit). For `node` this is coc's
//! `server/rpc/ralph-automations.ts` over `server/routes/ralph-*-ops.ts`;
//! checks run in its order and with its texts.
//!
//! The list needs only the session files. The rest also needs the task queues
//! and the chat database, so it is declined while Node owns those. Node still
//! puts a task in its queue first (`ralph-enqueue`), updates the open pages
//! (`ralph-session-changed`) and tells whatever waits for a session that it
//! ended (`ralph-ended`); see coc's `server/ralph/front-ralph.ts`.
//!
//! `ralph_starts` starts a session, `ralph_follow` does what follows a task.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError, Weak};

use coc_api::v1::run_automation_request::RalphAction;
use coc_api::v1::{
    Automation, RalphActionResult, RalphAiSelection, RalphAnswer, RalphInput,
    RalphProgressSection, RalphSession, RalphSessionFile,
};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::forge_utils::js_trim;
use coc_native_core::preferences::{read_repo_preferences, ToolPolicy, Val, RALPH_DEFAULT_MAX_ITERATIONS};
use coc_native_core::queue_ops::create::PROVIDERS;
use coc_native_core::ralph::groups;
use coc_native_core::ralph::json::Js;
use coc_native_core::ralph::progress::parse_progress_sections;
use coc_native_core::ralph::session_store::{self, session_paths, StoreError, StoreErrorKind};
use coc_native_core::ralph::tasks::{build_iteration_task, build_submit_task, plan_submit};
use coc_native_core::sqlite::{Database, Error as SqliteError};
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::store::process_ops::update_process_json;
use serde_json::json;

use super::automation_service::{automation_id, not_open};
use super::chat_queue::{head, refuse, ChatQueue};
use super::chat_reads::blocking;
use super::{failed, node_query_failed, Answer, Code};
use crate::chat_messages::values::{int32, items, number, object, slice, string, text, Read};
use crate::file_store::FileStore;
use crate::json::json_struct;
use crate::rpc::{query_and_wait, send_event, Upstream};

const KEY: &str = "ralph:";
/// The most iterations a session may have.
const HARD_CAP: f64 = 500.0;
const ADDITIONAL_LIMIT: i32 = 200;
const MAX_ANSWER_LENGTH: usize = 10_000;
const NAME_LENGTH: usize = 80;
const EFFORTS: [&str; 4] = ["low", "medium", "high", "xhigh"];
const TIERS: [&str; 4] = ["very-low", "low", "medium", "high"];

/// The session the second part of an automation id names.
pub fn session_of(key: &str) -> Option<&str> {
    key.strip_prefix(KEY).filter(|session| !session.is_empty())
}

pub(super) fn invalid(message: impl Into<String>) -> Answer {
    refuse(Code::InvalidArgument, message)
}

pub(super) fn conflict(message: impl Into<String>) -> Answer {
    refuse(Code::FailedPrecondition, message)
}

fn no_session() -> Answer {
    refuse(Code::NotFound, "Ralph session not found")
}

pub(super) fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

pub(crate) fn now() -> String {
    iso_from_millis(now_millis())
}

/// Whether `id` is one folder name: both ids are part of a session's path.
pub(super) fn is_folder(id: &str) -> bool {
    !id.is_empty() && id != "." && id != ".." && !id.contains(['/', '\\', '\0'])
}

/// The AI a request asks for, or the one a session's task gets.
#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Selection {
    pub(super) provider: Option<String>,
    pub(super) model: Option<String>,
    pub(super) effort: Option<String>,
    pub(super) tier: Option<String>,
    pub(super) auto: bool,
}

/// What the last iteration's chat says of where and with what it ran.
#[derive(Debug, Default)]
struct LastRun {
    directory: Option<String>,
    ai: Selection,
}

fn one_of(value: &str, allowed: &[&str], field: &str, plural: &str) -> Read<Option<String>> {
    match value {
        "" => Ok(None),
        value if allowed.contains(&value) => Ok(Some(value.to_owned())),
        value => {
            let valid = allowed.join(", ");
            Err(invalid(format!("Invalid {field}: '{value}'. Valid {plural}: {valid}")))
        }
    }
}

pub(super) fn asked_ai(ai: Option<&RalphAiSelection>) -> Read<Selection> {
    let Some(ai) = ai else { return Ok(Selection::default()) };
    let model = js_trim(&ai.model);
    Ok(Selection {
        provider: one_of(&ai.provider, &PROVIDERS, "provider", "providers")?,
        model: Some(model.to_owned()).filter(|model| !model.is_empty()),
        effort: one_of(
            &ai.reasoning_effort,
            &EFFORTS,
            "reasoningEffort",
            "reasoningEffort values",
        )?,
        tier: one_of(&ai.effort_tier, &TIERS, "effortTier", "effortTier values")?,
        auto: ai.auto_provider_routing,
    })
}

/// The AI of a session's next task: what was asked for, then what its last
/// iteration ran with. A tier takes its own model and effort.
fn next_ai(asked: Selection, last: Selection) -> Selection {
    let auto = asked.provider.is_none() && (asked.auto || last.auto);
    let tier = asked.tier.or(last.tier.filter(|_| auto));
    let own = tier.is_none();
    Selection {
        provider: asked.provider.or(last.provider.filter(|_| !auto)),
        model: asked.model.or(last.model.filter(|_| own)),
        effort: asked.effort.or(last.effort.filter(|_| own)),
        tier,
        auto,
    }
}

/// The checked answers and note of an input, one answer per question sent.
fn given(input: &RalphInput) -> Read<(Vec<Js>, Option<String>)> {
    if input.answers.is_empty() {
        return Err(invalid("answers must be a non-empty array"));
    }
    let answer = |answer: &RalphAnswer| {
        let values: &[String] = match answer.multi {
            true => &answer.values,
            false => &answer.values[..answer.values.len().min(1)],
        };
        if values.iter().map(|value| units(value)).sum::<usize>() > MAX_ANSWER_LENGTH {
            let most = format!("each answer must be at most {MAX_ANSWER_LENGTH} characters");
            return Err(invalid(most));
        }
        Ok(match answer.multi {
            true => Js::Arr(values.iter().map(Js::str).collect()),
            false => Js::str(values.first().map_or("", String::as_str)),
        })
    };
    let answers = input.answers.iter().map(answer).collect::<Read<_>>()?;
    if units(&input.note) > MAX_ANSWER_LENGTH {
        return Err(invalid(format!("note must be at most {MAX_ANSWER_LENGTH} characters")));
    }
    let note = js_trim(&input.note);
    Ok((answers, Some(note.to_owned()).filter(|note| !note.is_empty())))
}

fn count(record: &Js, key: &str) -> Read<f64> {
    number(record, key).ok_or_else(|| {
        failed("reading the Ralph session", format!("its stored `{key}` is not a number"))
    })
}

pub(super) fn is_phase(record: &Js, phase: &str) -> bool {
    text(record, "phase") == phase
}

/// The loop a session's next iteration belongs to.
fn loop_index(record: &Js) -> Read<f64> {
    let last = |list: &[Js]| list.last().and_then(|item| number(item, "loopIndex"));
    let known = last(items(record, "loops")?).or(last(items(record, "iterations")?));
    Ok(known.unwrap_or(1.0))
}

fn summary(record: &Js, repo: &str, busy: bool) -> Read<RalphSession> {
    let whole = |key: &str| int32(key, number(record, key).unwrap_or_default());
    Ok(RalphSession {
        id: text(record, "sessionId").to_owned(),
        repo_id: repo.to_owned(),
        phase: text(record, "phase").to_owned(),
        current_iteration: whole("currentIteration")?,
        max_iterations: whole("maxIterations")?,
        original_goal: text(record, "originalGoal").to_owned(),
        terminal_reason: text(record, "terminalReason").to_owned(),
        has_in_flight_task: busy,
        ..Default::default()
    })
}

fn automation(session: RalphSession) -> Automation {
    let goal = js_trim(&session.original_goal).split('\n').next().unwrap_or_default();
    let name = match units(goal) > NAME_LENGTH {
        true => format!("{}…", slice(goal, NAME_LENGTH - 1)),
        false => goal.to_owned(),
    };
    Automation {
        id: automation_id(&session.repo_id, &format!("{KEY}{}", session.id)),
        name,
        repo_id: session.repo_id.clone(),
        running: session.has_in_flight_task,
        ralph: Some(session),
        ..Default::default()
    }
}

/// Where and with what the last iteration of a session ran. A session with a
/// worktree of its own stays in it. The chat of another repo says nothing.
fn last_run(database: &Database, record: &Js, repo: &str) -> Read<LastRun> {
    let worktree = object(record, "worktree").filter(|tree| text(tree, "status") == "active");
    let worktree = worktree.and_then(|tree| string(tree, "path")).map(str::to_owned);
    let mut last: Option<(f64, &Js)> = None;
    for item in items(record, "iterations")? {
        let at = number(item, "iteration").unwrap_or(f64::NEG_INFINITY);
        if last.is_none_or(|(latest, _)| at > latest) {
            last = Some((at, item));
        }
    }
    let chat = last.map_or("", |(_, item)| text(item, "processId"));
    let stored = match chat {
        "" => None,
        chat => head(database, chat)?,
    };
    let Some(chat) = stored else {
        return Ok(LastRun { directory: worktree, ..Default::default() });
    };
    let empty = Js::obj(vec![]);
    let metadata = object(&chat, "metadata").unwrap_or(&empty);
    let owner = metadata.prop("workspaceId");
    if !matches!(owner, Js::Undef) && owner != Js::str(repo) {
        return Ok(LastRun { directory: worktree, ..Default::default() });
    }
    let known = |key: &str, allowed: &[&str]| {
        string(metadata, key).filter(|value| allowed.contains(value)).map(str::to_owned)
    };
    Ok(LastRun {
        directory: worktree.or_else(|| string(&chat, "workingDirectory").map(str::to_owned)),
        ai: Selection {
            provider: known("provider", &PROVIDERS),
            model: string(metadata, "model").map(str::to_owned),
            effort: known("reasoningEffort", &EFFORTS),
            tier: known("afterEffortTier", &TIERS),
            auto: metadata.prop("autoProviderRouting").prop("requested") == Js::Bool(true),
        },
    })
}

/// Shows `phase` on the chat that asked, so the chat list drops its marker.
/// Answers whether it changed.
pub(super) fn show_phase(database: &Database, chat: &str, phase: &str) -> Read<bool> {
    let write_failed = |error: SqliteError| failed("updating the chat that asked", error);
    let step = || {
        let Some(stored) = head(database, chat)? else { return Ok(false) };
        let Some(metadata) = object(&stored, "metadata") else { return Ok(false) };
        let Some(ralph) = object(metadata, "ralph") else { return Ok(false) };
        if is_phase(ralph, phase) {
            return Ok(false);
        }
        let ralph = ralph.spread(vec![("phase", Js::str(phase))]);
        let metadata = metadata.spread(vec![("ralph", ralph)]);
        let updates = Js::obj(vec![("metadata", metadata)]).stringify().unwrap_or_default();
        update_process_json(database, chat, &updates, &["metadata".to_owned()])
            .map_err(write_failed)
    };
    database.transaction_with(step).map_err(write_failed)?
}

/// Groups the session's chats in the chat list. The session goes on without
/// it, so a failure is only logged.
pub(crate) fn group_chats(database: &Database, data_dir: &str, repo: &str, session: &str) {
    let op = Js::obj(vec![
        ("op", Js::str("readSessionRecord")),
        ("ws", Js::str(repo)),
        ("sid", Js::str(session)),
    ]);
    let grouped = match session_store::run(data_dir, &op, &now()) {
        Ok(record) if record.truthy() => {
            groups::sync(database, &record, &now()).map_err(|error| error.to_string())
        }
        Ok(_) => Ok(()),
        Err(error) => Err(error.message),
    };
    if let Err(error) = grouped {
        eprintln!("[Ralph] grouping the chats of {session} failed: {error}");
    }
}

/// How many iterations a loop in `repo` may have.
pub(crate) fn repo_limit(data_dir: &str, repo: &str) -> f64 {
    let default = f64::from(RALPH_DEFAULT_MAX_ITERATIONS);
    if repo.is_empty() {
        return default;
    }
    let file = repo_data_path(data_dir, repo, "preferences.json");
    let preferences = read_repo_preferences(&file, &ToolPolicy::current());
    let own = preferences.get("maxRalphIterations").and_then(Val::stringify);
    own.and_then(|own| own.parse().ok()).unwrap_or(default)
}

/// One session of one repo.
#[derive(Clone)]
pub(super) struct Session {
    pub(super) data_dir: String,
    pub(super) repo: String,
    pub(super) id: String,
}

impl Session {
    /// One operation on the session's files.
    pub(super) async fn store(
        &self,
        op: &'static str,
        args: Vec<(&'static str, Js)>,
    ) -> Read<Result<Js, StoreError>> {
        let mut entries =
            vec![("op", Js::str(op)), ("ws", Js::str(&self.repo)), ("sid", Js::str(&self.id))];
        entries.extend(args);
        let (data_dir, op) = (self.data_dir.clone(), Js::obj(entries));
        blocking(move || Ok(session_store::run(&data_dir, &op, &now()))).await
    }

    pub(super) async fn read(&self, op: &'static str) -> Read<Js> {
        let read = self.store(op, Vec::new()).await?;
        read.map_err(|error| failed("reading the Ralph session", error.message))
    }

    async fn record(&self) -> Read<Js> {
        let record = self.read("readSessionRecord").await?;
        Some(record).filter(Js::truthy).ok_or_else(no_session)
    }

    /// A line in the journal that the action does not depend on.
    pub(super) async fn mark(&self, op: &'static str, args: Vec<(&'static str, Js)>) -> Read<()> {
        if let Err(error) = self.store(op, args).await? {
            eprintln!("[Ralph] {op} failed for {}: {}", self.id, error.message);
        }
        Ok(())
    }
}

/// What an action did, for its answer.
#[derive(Default)]
struct Done {
    task: String,
    next_iteration: f64,
    max_iterations: f64,
    loop_index: f64,
    submit_index: f64,
}

type Turn = tokio::sync::Mutex<()>;
type Turns = HashMap<(String, String), Weak<Turn>>;

#[derive(Clone)]
pub struct RalphRuns {
    pub(super) node: Upstream,
    store: FileStore,
    pub(super) queue: Arc<ChatQueue>,
    /// Actions on one session take turns, so the second sees what the first did.
    turns: Arc<Mutex<Turns>>,
}

impl RalphRuns {
    pub fn new(node: Upstream, store: FileStore, queue: Arc<ChatQueue>) -> Self {
        Self { node, store, queue, turns: Arc::default() }
    }

    pub(super) fn data_dir(&self) -> Read<String> {
        self.store.data_dir().map(str::to_owned).ok_or_else(not_open)
    }

    pub(super) fn database(&self) -> Read<Database> {
        Ok(self.queue.reads.store()?.database)
    }

    pub(super) fn session(&self, repo: &str, id: &str) -> Read<Session> {
        if !is_folder(repo) || !is_folder(id) {
            return Err(no_session());
        }
        Ok(Session { data_dir: self.data_dir()?, repo: repo.to_owned(), id: id.to_owned() })
    }

    pub(super) fn turn(&self, repo: &str, id: &str) -> Arc<Turn> {
        let mut turns = self.turns.lock().unwrap_or_else(PoisonError::into_inner);
        turns.retain(|_, turn| turn.strong_count() > 0);
        let turn = turns.entry((repo.to_owned(), id.to_owned())).or_default();
        turn.upgrade().unwrap_or_else(|| {
            let new = Arc::new(Turn::default());
            *turn = Arc::downgrade(&new);
            new
        })
    }

    /// The sessions of `repos`, or of `repo` when there are none.
    pub async fn list(
        &self,
        repo: String,
        repos: Vec<String>,
        awaiting_input_only: bool,
    ) -> Read<Vec<Automation>> {
        let mut scopes: Vec<String> = Vec::new();
        for repo in if repos.is_empty() { vec![repo] } else { repos } {
            if !scopes.contains(&repo) {
                scopes.push(repo);
            }
        }
        if scopes.iter().any(String::is_empty) {
            return Err(invalid("repo_id is required"));
        }
        let data_dir = self.data_dir()?;
        blocking(move || {
            let unreadable = |error: StoreError| failed("reading the Ralph sessions", error.message);
            let mut found = Vec::new();
            for repo in scopes.iter().filter(|repo| is_folder(repo)) {
                let of = |op: &str, id: &str| {
                    let op = vec![("op", Js::str(op)), ("ws", Js::str(repo)), ("sid", Js::str(id))];
                    session_store::run(&data_dir, &Js::obj(op), "").map_err(unreadable)
                };
                let Js::Arr(ids) = of("listSessionIds", "")? else { continue };
                for id in ids {
                    let record = of("readSessionRecord", &id.js_string())?;
                    if record.truthy() && (!awaiting_input_only || is_phase(&record, "awaiting-input"))
                    {
                        found.push(automation(summary(&record, repo, false)?));
                    }
                }
            }
            Ok(found)
        })
        .await
    }

    /// The session with its journal.
    pub async fn get(&self, repo: &str, id: &str) -> Read<Automation> {
        let session = self.session(repo, id)?;
        let database = self.database()?;
        let record = session.record().await?;
        let progress = session.read("readProgress").await?.js_string();
        let sections = parse_progress_sections(&progress).into_iter().map(|section| {
            Ok(RalphProgressSection {
                iteration: int32("iteration", section.iteration)?,
                signal: section.signal,
                timestamp: section.timestamp,
                body: section.body,
            })
        });
        let sections = sections.collect::<Read<_>>()?;
        let files = Js::obj(vec![("files", session.read("readSessionFiles").await?)]);
        let files = items(&files, "files")?.iter().map(|file| RalphSessionFile {
            name: text(file, "name").to_owned(),
            content: text(file, "content").to_owned(),
        });
        let files = files.collect();
        let (of, scope) = (record.clone(), repo.to_owned());
        let ai = blocking(move || Ok(last_run(&database, &of, &scope)?.ai)).await?;
        let defaults = RalphAiSelection {
            provider: ai.provider.unwrap_or_default(),
            model: ai.model.unwrap_or_default(),
            reasoning_effort: ai.effort.unwrap_or_default(),
            ..Default::default()
        };
        let busy = self.in_flight(id).await?.is_some();
        Ok(automation(RalphSession {
            sections,
            files,
            resume_defaults: Some(defaults).filter(|ai| *ai != RalphAiSelection::default()),
            record: Some(json_struct(&record)),
            ..summary(&record, repo, busy)?
        }))
    }

    /// Whether a task of the session is `queued` or `running`.
    async fn in_flight(&self, id: &str) -> Read<Option<&'static str>> {
        let queue = &self.queue;
        // Waits for the changes made so far.
        queue.context("", false).await?;
        let of_session = |task: &Js| {
            let ralph = task.prop("payload").prop("context").prop("ralph");
            string(&ralph, "sessionId") == Some(id)
        };
        let found = queue.queues.read(None, |queue| {
            let running = queue.tasks.running().any(of_session).then_some("running");
            running.or_else(|| queue.tasks.items().any(of_session).then_some("queued"))
        });
        Ok(found.into_iter().flatten().next())
    }

    async fn check_idle(&self, id: &str) -> Read<()> {
        match self.in_flight(id).await? {
            Some(state) => {
                Err(conflict(format!("A Ralph task for this session is still {state}")))
            }
            None => Ok(()),
        }
    }

    async fn last_run(&self, record: &Js, repo: &str) -> Read<LastRun> {
        let (database, record, repo) = (self.database()?, record.clone(), repo.to_owned());
        blocking(move || last_run(&database, &record, &repo)).await
    }

    /// Do `action` on the session; answers it as it is then.
    pub async fn act(
        &self,
        repo: &str,
        id: &str,
        action: Option<RalphAction>,
    ) -> Read<(Automation, RalphActionResult)> {
        if repo.is_empty() {
            return Err(invalid("repo_id is required"));
        }
        self.database()?;
        let action = action.ok_or_else(|| invalid("a Ralph action is required"))?;
        // What the request itself has wrong comes before a missing session.
        let request = Request::of(action)?;
        let session = self.session(repo, id)?;
        let turn = self.turn(repo, id);
        let _held = turn.lock().await;
        let record = session.record().await?;
        let done = match request {
            Request::Continue { add, ai } => self.extend(&session, record, add, ai).await,
            Request::NewLoop { goal, add } => self.new_loop(&session, record, goal, add).await,
            Request::Resume(ai) => self.resume(&session, record, ai).await,
            Request::Input { answers, note, ai } => {
                self.answer(&session, record, answers, note, ai).await
            }
            Request::Stop => self.stop(&session, record).await,
            Request::SubmitPr => self.submit(&session, record).await,
            Request::SetMaxIterations(most) => self.set_most(&session, record, most).await,
        }?;
        let after = summary(&session.record().await?, repo, false)?;
        let result = RalphActionResult {
            task_id: done.task,
            next_iteration: int32("nextIteration", done.next_iteration)?,
            max_iterations: int32("maxIterations", done.max_iterations)?,
            loop_index: int32("loopIndex", done.loop_index)?,
            submit_index: int32("submitIndex", done.submit_index)?,
            session: Some(after.clone()),
        };
        Ok((automation(after), result))
    }

    /// How many iterations a session of the repo has by default.
    pub(super) async fn own_limit(&self, repo: &str) -> Read<f64> {
        let (data_dir, repo) = (self.data_dir()?, repo.to_owned());
        blocking(move || Ok(repo_limit(&data_dir, &repo))).await
    }

    /// The session's limit with `add` more iterations, or the repo's number.
    async fn raised(&self, session: &Session, record: &Js, add: Option<f64>) -> Read<(f64, f64)> {
        let add = match add {
            Some(add) => add,
            None => self.own_limit(&session.repo).await?,
        };
        let most = count(record, "maxIterations")? + add;
        if most > HARD_CAP {
            return Err(invalid(format!(
                "Resulting maxIterations ({most}) exceeds hard cap of {HARD_CAP}"
            )));
        }
        Ok((add, most))
    }

    pub(super) async fn changed(&self, session: &Session) {
        if let Ok(database) = self.database() {
            let of = session.clone();
            let _ = blocking(move || {
                group_chats(&database, &of.data_dir, &of.repo, &of.id);
                Ok(())
            })
            .await;
        }
        let body = json!({ "workspaceId": session.repo, "sessionId": session.id });
        send_event(&self.node, "ralph-session-changed", &body).await;
    }

    /// Puts `task` in the queue; answers its id, or why Node refused it.
    pub(super) async fn queue_task(&self, task: &Js) -> Read<Result<String, String>> {
        let body = json!({ "task": task.stringify() });
        let queued = query_and_wait(&self.node, "ralph-enqueue", &body).await;
        let queued = queued.map_err(|error| node_query_failed("queueing a Ralph task", error))?;
        if let Some(why) = queued["refused"].as_str() {
            return Ok(Err(why.to_owned()));
        }
        let id = queued["id"].as_str().map(str::to_owned);
        id.map(Ok).ok_or_else(|| failed("queueing a Ralph task", "Node named no task"))
    }

    pub(super) async fn enqueue(
        &self,
        task: Result<Js, String>,
        why: &'static str,
    ) -> Read<String> {
        let refused = |error: String| {
            eprintln!("[Ralph] {why}: {error}");
            refuse(Code::Internal, why)
        };
        // `queue_task` has logged its own errors.
        let queued = self.queue_task(&task.map_err(refused)?).await;
        queued.map_err(|_| refuse(Code::Internal, why))?.map_err(refused)
    }

    /// Queue iteration `iteration` of a session, whose limit is `most`.
    async fn next(
        &self,
        session: &Session,
        next: Iteration<'_>,
        why: &'static str,
    ) -> Read<Done> {
        let Iteration { goal, iteration, most, loop_index, last, asked, human_input } = next;
        let ai = next_ai(asked, last.ai);
        let some = |value: &Option<String>| Js::opt_str(value.as_deref());
        let ralph = Js::obj(vec![("loopIndex", Js::Num(loop_index))]);
        let task = build_iteration_task(&Js::obj(vec![
            ("workspaceId", Js::str(&session.repo)),
            ("workingDirectory", some(&last.directory)),
            ("sessionId", Js::str(&session.id)),
            ("originalGoal", Js::str(goal)),
            ("iteration", Js::Num(iteration)),
            ("maxIterations", Js::Num(most)),
            ("dataDir", Js::str(&session.data_dir)),
            ("extraContext", Js::obj(vec![("ralph", ralph)])),
            ("provider", some(&ai.provider)),
            ("model", some(&ai.model)),
            ("reasoningEffort", some(&ai.effort)),
            ("effortTier", some(&ai.tier)),
            ("autoProviderRouting", Js::Bool(ai.auto)),
            ("humanInput", human_input),
        ]));
        Ok(Done {
            task: self.enqueue(task, why).await?,
            next_iteration: iteration,
            max_iterations: most,
            ..Default::default()
        })
    }

    async fn extend(
        &self,
        session: &Session,
        record: Js,
        add: Option<f64>,
        asked: Selection,
    ) -> Read<Done> {
        let (phase, reason) = (text(&record, "phase"), text(&record, "terminalReason"));
        if phase != "complete" {
            return Err(conflict(format!(
                "Session phase is \"{phase}\"; can only continue completed sessions"
            )));
        }
        if !matches!(reason, "CAP_REACHED" | "NO_SIGNAL") {
            return Err(conflict(match reason {
                "RALPH_COMPLETE" => "Session was marked RALPH_COMPLETE; start a new loop instead",
                "MANUAL_VERIFICATION_ONLY" => {
                    "Session has only manual verification remaining; \
                     start a new session if more autonomous work is needed"
                }
                "CANCELLED" => "Session was cancelled; start a new loop instead",
                _ => "Session is not in a resumable terminal state",
            }));
        }
        self.check_idle(&session.id).await?;
        let (add, most) = self.raised(session, &record, add).await?;
        let last = self.last_run(&record, &session.repo).await?;
        let at = Js::Str(now());
        let args = vec![("addBy", Js::Num(add)), ("nowIso", at.clone())];
        let extended = session.store("extendSession", args).await?.map_err(|error| {
            eprintln!("[Ralph] extendSession failed for {}: {}", session.id, error.message);
            refuse(Code::Internal, "Failed to extend Ralph session")
        })?;
        self.changed(session).await;
        let args = vec![("newMax", Js::Num(most)), ("nowIso", at)];
        session.mark("appendContinuationMarker", args).await?;
        let next = Iteration {
            goal: text(&record, "originalGoal"),
            iteration: count(&record, "currentIteration")? + 1.0,
            most: count(&extended, "maxIterations")?,
            loop_index: loop_index(&record)?,
            last,
            asked,
            human_input: Js::Undef,
        };
        self.next(session, next, "Failed to enqueue next iteration").await
    }

    async fn new_loop(
        &self,
        session: &Session,
        record: Js,
        goal: String,
        add: Option<f64>,
    ) -> Read<Done> {
        let (phase, reason) = (text(&record, "phase"), text(&record, "terminalReason"));
        if phase != "complete" {
            return Err(conflict(format!(
                "Session phase is \"{phase}\"; new-loop requires RALPH_COMPLETE"
            )));
        }
        if reason != "RALPH_COMPLETE" {
            return Err(conflict(match reason {
                "MANUAL_VERIFICATION_ONLY" => {
                    "Session has manual verification pending; \
                     start a new session if more autonomous work is needed"
                }
                _ => {
                    "Session was not marked RALPH_COMPLETE; \
                     use /continue or start a new session"
                }
            }));
        }
        self.check_idle(&session.id).await?;
        let (add, _) = self.raised(session, &record, add).await?;
        let last = self.last_run(&record, &session.repo).await?;
        let args = vec![
            ("goal", Js::str(&goal)),
            ("additionalIterations", Js::Num(add)),
            ("nowIso", Js::Str(now())),
        ];
        let started = session.store("startNewLoop", args).await?;
        let started = started.map_err(|error| match error.kind {
            StoreErrorKind::Status(404) => refuse(Code::NotFound, error.message),
            StoreErrorKind::Status(409) => conflict(error.message),
            _ => {
                eprintln!("[Ralph] startNewLoop failed for {}: {}", session.id, error.message);
                refuse(Code::Internal, "Failed to start new loop")
            }
        })?;
        self.changed(session).await;
        let newest = items(&started, "loops")?.last().and_then(|of| number(of, "loopIndex"));
        let loop_index = newest.unwrap_or(2.0);
        let next = Iteration {
            goal: &goal,
            iteration: count(&started, "currentIteration")? + 1.0,
            most: count(&started, "maxIterations")?,
            loop_index,
            last,
            asked: Selection::default(),
            human_input: Js::Undef,
        };
        let done = self.next(session, next, "Failed to enqueue next iteration").await?;
        Ok(Done { loop_index, ..done })
    }

    async fn resume(&self, session: &Session, record: Js, asked: Selection) -> Read<Done> {
        if !is_phase(&record, "executing") {
            return Err(conflict(format!(
                "Session phase is \"{}\"; resume is only for stuck executing sessions",
                text(&record, "phase")
            )));
        }
        let (current, most) = (count(&record, "currentIteration")?, count(&record, "maxIterations")?);
        if current >= most {
            return Err(conflict(
                "Session has reached its iteration cap; use /continue instead to extend the cap",
            ));
        }
        self.check_idle(&session.id).await?;
        let last = self.last_run(&record, &session.repo).await?;
        let args = vec![("lastIteration", Js::Num(current)), ("nowIso", Js::Str(now()))];
        session.mark("appendResumeMarker", args).await?;
        let answered = |input: &&Js| number(input, "iteration") == Some(current);
        let human_input = items(&record, "humanInputs")?.iter().find(answered);
        let next = Iteration {
            goal: text(&record, "originalGoal"),
            iteration: current + 1.0,
            most,
            loop_index: loop_index(&record)?,
            last,
            asked,
            human_input: human_input.cloned().unwrap_or(Js::Undef),
        };
        let why = "Failed to enqueue next iteration";
        let completion = record.prop("completion");
        if !completion.truthy() {
            return self.next(session, next, why).await;
        }
        session.store("clearCompletion", Vec::new()).await?.map_err(|error| {
            eprintln!("[Ralph] clearCompletion failed for {}: {}", session.id, error.message);
            refuse(Code::Internal, why)
        })?;
        let queued = self.next(session, next, why).await;
        if queued.is_err() {
            session.mark("recordCompletion", vec![("completion", completion)]).await?;
        }
        self.changed(session).await;
        queued
    }

    async fn answer(
        &self,
        session: &Session,
        record: Js,
        answers: Vec<Js>,
        note: Option<String>,
        asked: Selection,
    ) -> Read<Done> {
        let pending = record.prop("pendingInput");
        if !is_phase(&record, "awaiting-input") || !pending.truthy() {
            return Err(conflict(format!(
                "Session phase is \"{}\"; input is only accepted while awaiting input",
                text(&record, "phase")
            )));
        }
        let request = pending.prop("request");
        let questions = items(&request, "questions")?;
        if answers.len() != questions.len() {
            let ending = if questions.len() == 1 { "y" } else { "ies" };
            let wanted = format!("answers must have exactly {} entr{ending}", questions.len());
            return Err(invalid(wanted));
        }
        let answers = questions.iter().zip(answers).map(|(asked, answer)| {
            Js::obj(vec![("question", asked.prop("question")), ("answer", answer)])
        });
        let mut input = Js::obj(vec![
            ("iteration", pending.prop("iteration")),
            ("answeredAt", Js::Str(now())),
            ("answers", Js::Arr(answers.collect())),
        ]);
        if let Some(note) = note {
            input.set("note", Js::Str(note));
        }
        let last = self.last_run(&record, &session.repo).await?;
        let args = vec![("input", input.clone()), ("request", request.clone())];
        session.store("appendHumanInputSection", args).await?.map_err(|error| {
            let id = &session.id;
            eprintln!("[Ralph] appendHumanInputSection failed for {id}: {}", error.message);
            let why = "Failed to save the answer in the progress journal; retry the submission";
            refuse(Code::Internal, why)
        })?;
        let args = vec![("input", input.clone())];
        let updated = session.store("resolvePendingInput", args).await?;
        let updated =
            updated.map_err(|error| failed("saving the answer in the session", error.message))?;
        if !updated.truthy() {
            return Err(conflict("Session is no longer awaiting input"));
        }
        self.changed(session).await;
        self.show_phase(string(&pending, "processId"), "executing").await;
        let next = Iteration {
            goal: text(&updated, "originalGoal"),
            iteration: count(&updated, "currentIteration")? + 1.0,
            most: count(&updated, "maxIterations")?,
            loop_index: loop_index(&updated)?,
            last,
            asked,
            human_input: input,
        };
        // The answer is saved and the phase is `executing`, so resuming can retry.
        let why = "Answer saved, but failed to enqueue the next iteration; use resume to retry";
        self.next(session, next, why).await
    }

    /// The action is done without it, so a failure is only logged.
    async fn show_phase(&self, chat: Option<&str>, phase: &'static str) {
        let Some(chat) = chat.filter(|chat| !chat.is_empty()).map(str::to_owned) else { return };
        let Ok(database) = self.database() else { return };
        let of = chat.clone();
        // `failed` has logged the error.
        if let Ok(true) = blocking(move || show_phase(&database, &of, phase)).await {
            let body = json!({ "chatId": chat, "change": "updated" });
            send_event(&self.node, "chat-changed", &body).await;
        }
    }

    async fn stop(&self, session: &Session, record: Js) -> Read<Done> {
        let pending = record.prop("pendingInput");
        let args = vec![("nowIso", Js::Str(now()))];
        let updated = session.store("stopAwaitingSession", args).await?;
        let updated = updated.map_err(|error| failed("stopping the session", error.message))?;
        if !updated.truthy() {
            return Err(conflict(format!(
                "Session phase is \"{}\"; stop is only for sessions awaiting input",
                text(&record, "phase")
            )));
        }
        self.changed(session).await;
        let asking = string(&pending, "processId");
        let last = items(&updated, "iterations")?.last().and_then(|last| string(last, "processId"));
        self.show_phase(asking, "complete").await;
        let body = json!({
            "workspaceId": session.repo,
            "sessionId": session.id,
            "processId": asking.or(last).unwrap_or_default(),
            "totalIterations": count(&updated, "currentIteration")?,
            "reason": "user-stopped",
        });
        // What waits for the session would wait forever.
        query_and_wait(&self.node, "ralph-ended", &body)
            .await
            .map_err(|error| node_query_failed("telling Node that the session stopped", error))?;
        Ok(Done::default())
    }

    async fn submit(&self, session: &Session, record: Js) -> Read<Done> {
        if !is_phase(&record, "complete") {
            return Err(conflict(format!(
                "Session phase is \"{}\"; can only submit a PR for completed sessions",
                text(&record, "phase")
            )));
        }
        self.check_idle(&session.id).await?;
        let plan = plan_submit(&record);
        let active = plan.prop("activeSubmit");
        if active.truthy() {
            return Err(conflict(format!(
                "A PR submit for this session is already {} (submit {})",
                active.prop("status").js_string(),
                active.prop("submitIndex").js_string()
            )));
        }
        let index = plan.prop("submitIndex");
        let last = self.last_run(&record, &session.repo).await?;
        let paths = session_paths(&session.data_dir, &session.repo, &session.id);
        let task = build_submit_task(&Js::obj(vec![
            ("workspaceId", Js::str(&session.repo)),
            ("sessionId", Js::str(&session.id)),
            ("originalGoal", record.prop("originalGoal")),
            ("submitIndex", index.clone()),
            ("progressPath", Js::Str(paths.progress_path)),
            ("baselineSha", record.prop("baselineSha")),
            ("endSha", plan.prop("endSha")),
            ("excludeShas", plan.prop("excludeShas")),
            ("sessionStartedAt", record.prop("startedAt")),
            ("sessionCompletedAt", record.prop("completedAt")),
            ("workingDirectory", Js::opt_str(last.directory.as_deref())),
        ]));
        let task = self.enqueue(task, "Failed to enqueue PR submit").await?;
        let partial = Js::obj(vec![
            ("status", Js::str("queued")),
            ("taskId", Js::str(&task)),
            ("startedAt", Js::Str(now())),
        ]);
        let args = vec![("submitIndex", index.clone()), ("partial", partial)];
        session.store("upsertSubmitRecord", args).await?.map_err(|error| {
            eprintln!("[Ralph] submit-pr record failed for {}: {}", session.id, error.message);
            refuse(Code::Internal, "PR submit enqueued but failed to persist its record")
        })?;
        self.changed(session).await;
        Ok(Done { task, submit_index: index.to_number(), ..Default::default() })
    }

    async fn set_most(&self, session: &Session, record: Js, most: i32) -> Read<Done> {
        if is_phase(&record, "complete") {
            return Err(conflict(
                "Session is already complete; use the continue action to add iterations",
            ));
        }
        let (most, at) = (Js::Num(f64::from(most)), Js::Str(now()));
        let args = vec![("value", most.clone()), ("nowIso", at.clone())];
        let updated = session.store("setMaxIterations", args).await?.map_err(|error| {
            eprintln!("[Ralph] setMaxIterations failed for {}: {}", session.id, error.message);
            refuse(Code::Internal, "Failed to update Ralph session iteration cap")
        })?;
        self.changed(session).await;
        let before = record.prop("maxIterations");
        let args = vec![("previousMax", before), ("newMax", most), ("nowIso", at)];
        session.mark("appendMaxIterationsMarker", args).await?;
        Ok(Done { max_iterations: count(&updated, "maxIterations")?, ..Default::default() })
    }
}

/// The next iteration of a session.
struct Iteration<'a> {
    goal: &'a str,
    iteration: f64,
    most: f64,
    loop_index: f64,
    last: LastRun,
    asked: Selection,
    human_input: Js,
}

/// An action with its fields checked.
enum Request {
    Continue { add: Option<f64>, ai: Selection },
    NewLoop { goal: String, add: Option<f64> },
    Resume(Selection),
    Input { answers: Vec<Js>, note: Option<String>, ai: Selection },
    Stop,
    SubmitPr,
    SetMaxIterations(i32),
}

impl Request {
    fn of(action: RalphAction) -> Read<Self> {
        // Not above 0: the repo's number.
        let additional = |add: i32| match add {
            ..=0 => Ok(None),
            1..=ADDITIONAL_LIMIT => Ok(Some(f64::from(add))),
            _ => Err(invalid(format!(
                "additionalIterations must be an integer between 1 and {ADDITIONAL_LIMIT}"
            ))),
        };
        Ok(match action {
            RalphAction::RalphContinue(asked) => {
                let add = additional(asked.additional_iterations)?;
                Self::Continue { add, ai: asked_ai(asked.ai.as_ref())? }
            }
            RalphAction::RalphNewLoop(asked) if js_trim(&asked.new_goal).is_empty() => {
                return Err(invalid("Missing or empty field: newGoal"));
            }
            RalphAction::RalphNewLoop(asked) => {
                let add = additional(asked.additional_iterations)?;
                Self::NewLoop { goal: asked.new_goal, add }
            }
            RalphAction::RalphResume(asked) => Self::Resume(asked_ai(asked.ai.as_ref())?),
            RalphAction::RalphInput(asked) => {
                let ai = asked_ai(asked.ai.as_ref())?;
                let (answers, note) = given(&asked)?;
                Self::Input { answers, note, ai }
            }
            RalphAction::RalphStop(_) => Self::Stop,
            RalphAction::RalphSubmitPr(_) => Self::SubmitPr,
            RalphAction::RalphSetMaxIterations(asked) => match asked.max_iterations {
                most if most >= 1 && f64::from(most) <= HARD_CAP => Self::SetMaxIterations(most),
                _ => {
                    return Err(invalid(format!(
                        "maxIterations must be an integer between 1 and {HARD_CAP}"
                    )));
                }
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ai(model: &str, tier: &str, auto: bool) -> Selection {
        let some = |text: &str| Some(text.to_owned()).filter(|text| !text.is_empty());
        Selection { model: some(model), tier: some(tier), auto, ..Default::default() }
    }

    #[test]
    fn the_next_task_keeps_the_ai_of_the_last() {
        let last = Selection { provider: Some("claude".into()), ..ai("opus", "", false) };
        assert_eq!(next_ai(Selection::default(), last.clone()), last);
        // A tier picks its own model.
        let tier = next_ai(ai("", "high", false), last.clone());
        assert_eq!(tier, Selection { provider: Some("claude".into()), ..ai("", "high", false) });
        // Auto picks the provider again, with the tier it had.
        let auto = Selection { provider: Some("codex".into()), ..ai("gpt", "low", true) };
        assert_eq!(next_ai(Selection::default(), auto.clone()), ai("", "low", true));
        // Auto without a tier keeps the model picked for it.
        let model = Selection { provider: Some("codex".into()), ..ai("gpt", "", true) };
        assert_eq!(next_ai(Selection::default(), model), ai("gpt", "", true));
        assert_eq!(next_ai(ai("", "", true), last.clone()), ai("opus", "", true));
        // What is asked for wins, each on its own.
        let effort = |effort: &str, model: &str, tier: &str| Selection {
            provider: Some("claude".into()),
            effort: Some(effort.to_owned()),
            ..ai(model, tier, false)
        };
        let asked = Selection { effort: Some("xhigh".into()), ..ai("sonnet", "high", false) };
        assert_eq!(next_ai(asked, last), effort("xhigh", "sonnet", "high"));
        assert_eq!(
            next_ai(ai("sonnet", "", false), effort("high", "opus", "")),
            effort("high", "sonnet", "")
        );
        // A provider asked for turns Auto off.
        let named = Selection { provider: Some("claude".into()), ..Default::default() };
        let next = next_ai(named, auto);
        assert_eq!(next, Selection { provider: Some("claude".into()), ..ai("gpt", "", false) });
    }

    #[test]
    fn a_session_is_one_folder() {
        for id in ["", ".", "..", "../x", "a/b", "a\\b"] {
            assert!(!is_folder(id), "{id}");
        }
        assert!(is_folder("ralph-1.2_a"));
    }
}
