//! `CreateProject`, `UpdateProject` and `DeleteProject`: the changes of coc's
//! `server/rpc/project-service.ts`. Each reads, checks and writes under the
//! lock Node's changes take too (`repo_groups::lock`).
//!
//! Node answers `project-rules` before a change (is one writer per repo on, and
//! the registered servers) and hears of it afterwards
//! (`server/workspaces/front-projects.ts`). Pausing and resuming (`paused_at`)
//! is in `project_pause`.
//!
//! Deleting a project removes this server's sandboxes that were made for it.
//! While one has a running chat or work that is only there, nothing is deleted
//! and the error names each. Sandboxes on other servers stay.

use std::path::PathBuf;

use coc_api::v1::{
    CreateProjectRequest, CreateProjectResponse, DeleteProjectRequest, DeleteProjectResponse,
    DeleteSandboxRequest,
    ModelChoice, Project, ProjectNotificationSettings, Repo, RepoAccess, SandboxCloseCheck,
    UpdateProjectRequest, UpdateProjectResponse,
};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::identity;
use coc_native_core::repo_groups::values::{is_appearance_key, is_group_id};
use coc_native_core::repo_groups::{lock::lock, ops, order, GroupError};
use coc_native_core::saved_environments;
use coc_native_core::schedules::iso_from_ms;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::{
    get_process_head_json, register_workspace_json, update_workspace_json,
};
use coc_native_core::store::workspace::remove_workspace;
use serde::Deserialize;
use serde_json::json;

use super::project_service::{get_project, items, not_found, repo_writer, text, with_database, Known};
use super::sandbox_reads::{unreadable, Reads};
use super::sandbox_service::blocking;
use super::sandbox_writes::detached;
use super::{failed, node_query_failed, project_pause, Answer, Code, ConnectError, Registry};
use crate::chat_database::ChatDatabase;
use crate::rpc::{self, Upstream};
use crate::sandboxes::Sandboxes;

/// `LOCAL_SANDBOX_SERVER_ID`: chats run in a sandbox on this server.
const LOCAL_SANDBOX: &str = "local";

/// Fields UpdateProject may write.
const UPDATABLE: [&str; 20] = [
    "notifications",
    "sort_order",
    "adopted_at",
    "archived_at",
    "color",
    "run_server_id",
    "icon",
    "instructions",
    "member_chats_in_repos",
    "name",
    "paused_at",
    "pinned",
    "pinned_threads",
    "project_chat_model",
    "repos",
    "sandbox_setup",
    "saved_environment_id",
    "thread_marks",
    "thread_model",
    "usage_limit_auto_retry",
];

pub fn register(
    registry: &mut Registry,
    node: &Upstream,
    chats: &ChatDatabase,
    sandboxes: Option<&Sandboxes>,
) {
    let changes = Changes { node: node.clone(), chats: chats.clone() };
    let own = Reads::new(chats.clone(), node.clone(), sandboxes.cloned());
    let of = changes.clone();
    registry.register_unary("coc.v1.ProjectService/CreateProject", move |request| {
        of.clone().create(request)
    });
    let of = changes.clone();
    registry.register_unary("coc.v1.ProjectService/UpdateProject", move |request| {
        // A pause stops chats one by one: it ends even if the client goes away.
        detached(of.clone().update(request))
    });
    project_pause::register(registry, &changes);
    registry.register_unary("coc.v1.ProjectService/DeleteProject", move |request| {
        // It removes sandboxes one by one: it ends even if the client goes away.
        detached(changes.clone().delete(request, own.clone()))
    });
}

pub(super) fn invalid(message: impl Into<String>) -> Answer {
    ConnectError::new(Code::InvalidArgument, message).into()
}

/// What Node answers before a change, and before a list of who writes which
/// repo.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Rules {
    pub(super) exclusive_writer: bool,
    server_ids: Vec<String>,
}

impl Rules {
    pub(super) async fn ask(node: &Upstream) -> Result<Self, Answer> {
        let rules = rpc::query_as::<Self>(node, "project-rules", &json!({})).await;
        rules.map_err(|error| node_query_failed("the project settings", error))
    }
}

#[derive(Clone)]
pub(super) struct Changes {
    pub(super) node: Upstream,
    pub(super) chats: ChatDatabase,
}

impl Changes {
    /// Runs `change` on a blocking thread, alone among the writers of project
    /// files, with what is registered now.
    pub(super) async fn alone<T: Send + 'static>(
        &self,
        change: impl FnOnce(&Database, &Known) -> Result<T, Answer> + Send + 'static,
    ) -> Result<T, Answer> {
        with_database(&self.chats, move |database, data_dir| {
            let _held = lock(&data_dir.to_string_lossy()).map_err(refused)?;
            change(database, &Known::read(database, data_dir)?)
        })
        .await
    }

    /// The project as it is now.
    async fn load(&self, id: String) -> Result<Option<Project>, Answer> {
        self.alone(move |_, known| Ok(get_project(known, &id)?.project)).await
    }

    async fn rules(&self, run_server: &str) -> Result<Rules, Answer> {
        let rules = Rules::ask(&self.node).await?;
        let known = ["", LOCAL_SANDBOX].contains(&run_server)
            || rules.server_ids.iter().any(|id| id == run_server);
        match known {
            true => Ok(rules),
            false => Err(invalid(format!("unknown server {run_server}"))),
        }
    }

    pub(super) async fn announce(&self, id: &str, action: &str) {
        let body = json!({ "projectId": id, "action": action });
        rpc::send_event(&self.node, "project-changed", &body).await;
    }

    async fn create(self, req: CreateProjectRequest) -> Result<CreateProjectResponse, Answer> {
        for (field, value) in [("icon", &req.icon), ("color", &req.color)] {
            if !value.is_empty() && !is_appearance_key(value) {
                return Err(invalid(format!("{field} must be a short lowercase key")));
            }
        }
        if let Some(repo) = req.repos.iter().find(|repo| !req.repo_ids.contains(&repo.id)) {
            return Err(invalid(format!("repos names {}, which is not in repo_ids", repo.id)));
        }
        let rules = self.rules(&req.run_server_id).await?;
        let create = move |database: &Database, known: &Known| {
            let mut input = vec![("name", Js::str(&req.name)), ("members", strings(req.repo_ids))];
            input.extend(repo_patches(&req.repos));
            input.push(("runOn", run_on(&req.run_server_id)));
            let project =
                change(known, "create", "", &rules, vec![("input", Js::obj(input))])?;
            let saved = project.stringify().unwrap_or_default();
            register_workspace_json(database, &saved)
                .map_err(|error| failed("registering the project", error))?;
            let id = text(&project, "id");
            let look = [("icon", req.icon), ("color", req.color)];
            let look = look.into_iter().filter(|(_, value)| !value.is_empty());
            let look: Vec<_> = look.map(|(key, value)| (key, Js::Str(value))).collect();
            if !look.is_empty() {
                change(known, "update", &id, &rules, vec![("updates", Js::obj(look))])?;
            }
            Ok(id)
        };
        let id = self.alone(create).await?;
        // Node must know the project before it can hold chats and schedules.
        let body = json!({ "projectId": id, "action": "added" });
        if !rpc::send_event(&self.node, "project-changed", &body).await {
            return Err(failed("announcing the project", "the Node server did not take it"));
        }
        Ok(CreateProjectResponse { project: self.load(id).await? })
    }

    async fn update(self, req: UpdateProjectRequest) -> Result<UpdateProjectResponse, Answer> {
        let input = req.project.filter(|project| !project.id.is_empty());
        let input = input.ok_or_else(|| invalid("project.id is required"))?;
        let mask = Mask(req.update_mask.unwrap_or_default().paths);
        mask.check()?;
        let run_server = if mask.has("run_server_id") { &*input.run_server_id } else { "" };
        let rules = self.rules(run_server).await?;
        if mask.has("sort_order") && input.sort_order < 0 {
            return Err(invalid("sort_order must be 0 or more"));
        }
        let marks = thread_marks(&mask, &input)?;
        let (id, pins) = (input.id.clone(), mask.has("pinned_threads"));
        let pause = mask.has("paused_at").then_some(input.paused_at.is_some());
        let ordered = self
            .alone(move |database, known| {
                let id = &input.id;
                let current = known.group(id).ok_or_else(|| not_found(id))?;
                let environment = &*input.saved_environment_id;
                if mask.has("saved_environment_id") && !environment.is_empty() {
                    let saved = saved_environments::get(&known.data_dir(), environment);
                    let saved = saved
                        .map_err(|error| failed("reading the environments", error.message))?;
                    if saved.is_none() {
                        return Err(invalid(format!("environment {environment} not found")));
                    }
                }
                if mask.0.iter().any(|path| path != "sort_order") {
                    let updates = vec![("updates", updates(&mask, &input))];
                    let next = change(known, "update", id, &rules, updates)?;
                    if text(&next, "name") != text(&current, "name") {
                        let name = Js::obj(vec![("name", next.prop("name"))]);
                        let name = name.stringify().unwrap_or_default();
                        update_workspace_json(database, id, &name, &["name".into()])
                            .map_err(|error| failed("renaming the project", error))?;
                    }
                }
                for mark in marks {
                    change(known, "threads", id, &rules, vec![("input", mark)])?;
                }
                if mask.has("pinned_threads") {
                    let pins = input.pinned_threads.iter();
                    let pins = pins.map(|(id, pin)| (&**id, Js::Bool(pin.pinned_at.is_some())));
                    let pins = Js::obj(by_key(pins.collect()));
                    change(known, "threadPins", id, &rules, vec![("pins", pins)])?;
                }
                let was_pinned = current.prop("pinnedAt").truthy();
                reorder(known, id, &mask, &input, was_pinned)
            })
            .await?;
        if pins {
            let body = json!({ "projectId": id });
            rpc::send_event(&self.node, "project-pins-changed", &body).await;
        }
        match pause {
            Some(true) => self.pause(&id).await?,
            Some(false) => self.resume(&id).await?,
            None => {}
        }
        if ordered {
            rpc::send_event(&self.node, "project-order-changed", &json!({})).await;
        }
        self.announce(&id, "updated").await;
        Ok(UpdateProjectResponse { project: self.load(id).await? })
    }

    async fn delete(
        self,
        req: DeleteProjectRequest,
        sandboxes: Reads,
    ) -> Result<DeleteProjectResponse, Answer> {
        let id = req.id.clone();
        let of = id.clone();
        let origin = self.alone(move |_, known| {
            if !is_group_id(&of) || known.get(&of).is_none() {
                return Err(not_found(&of));
            }
            // Other servers may have a project with the same id.
            let server = identity::get_or_create(&known.data_dir());
            let server = server.map_err(|error| failed("reading this server's identity", error))?;
            Ok(format!("{server}:{of}"))
        });
        remove_sandboxes(&sandboxes, origin.await?).await?;
        self.alone(move |database, _| {
            // Its folder stays: notes, files and the membership file.
            let removed = remove_workspace(database, &req.id)
                .map_err(|error| failed("removing the project", error))?;
            if removed == 0 { Err(not_found(&req.id)) } else { Ok(()) }
        })
        .await?;
        self.announce(&id, "removed").await;
        Ok(DeleteProjectResponse {})
    }
}

/// Remove the sandboxes made for `origin`; none of them while one still has
/// something to lose.
async fn remove_sandboxes(sandboxes: &Reads, origin: String) -> Result<(), Answer> {
    let store = sandboxes.store()?;
    let records = blocking(move || store.of_origin(&origin)).await.map_err(unreadable)?;
    let records: Vec<Js> =
        records.into_iter().filter(|record| record.prop("status") != Js::str("removed")).collect();
    if records.is_empty() {
        return Ok(());
    }
    sandboxes.writable()?;
    let mut held = Vec::new();
    for record in &records {
        let check = sandboxes.close_check(record.clone(), sandboxes.store()?.database).await?;
        if let Some(what) = holds(&check) {
            held.push(format!("\"{}\" {what}", text(record, "title")));
        }
    }
    if !held.is_empty() {
        let message = format!(
            "The project can't be deleted while its sandboxes hold work: {}. Finish or discard it first.",
            held.join("; ")
        );
        return Err(ConnectError::new(Code::FailedPrecondition, message).into());
    }
    for record in &records {
        let request = DeleteSandboxRequest { id: text(record, "id"), ..Default::default() };
        sandboxes.clone().delete(request).await?;
    }
    Ok(())
}

/// What removing a sandbox would lose, as in "has 2 commits never pushed".
fn holds(check: &SandboxCloseCheck) -> Option<String> {
    let mut what = Vec::new();
    if !check.running.is_empty() {
        what.push("a running chat".to_owned());
    }
    match check.repos.iter().map(|repo| repo.unpushed_commits).sum::<i32>() {
        0 => {}
        1 => what.push("1 commit never pushed".to_owned()),
        count => what.push(format!("{count} commits never pushed")),
    }
    if check.repos.iter().any(|repo| repo.unreadable) {
        what.push("a repo that Git can't read".to_owned());
    } else if check.repos.iter().any(|repo| repo.uncommitted) {
        what.push("uncommitted changes".to_owned());
    }
    (!what.is_empty()).then(|| format!("has {}", what.join(" and ")))
}

/// The fields a request changes.
struct Mask(Vec<String>);

impl Mask {
    fn has(&self, field: &str) -> bool {
        self.0.iter().any(|path| path == field)
    }

    fn check(&self) -> Result<(), Answer> {
        let paths = self.0.iter().map(String::as_str);
        let unknown: Vec<&str> = paths.filter(|path| !UPDATABLE.contains(path)).collect();
        match (self.0.is_empty(), unknown.is_empty()) {
            (true, _) => Err(invalid("can't update nothing")),
            (_, false) => Err(invalid(format!("can't update {}", unknown.join(", ")))),
            _ => Ok(()),
        }
    }
}

/// A change checked against `rules`.
fn change(
    known: &Known,
    op: &str,
    id: &str,
    rules: &Rules,
    more: Vec<(&str, Js)>,
) -> Result<Js, Answer> {
    let mut input = vec![("exclusiveWriter", Js::Bool(rules.exclusive_writer))];
    input.extend(more);
    run_op(known, op, id, input)
}

/// Record `chat` as the orchestrator of `project`, unless that has a live one:
/// a stored chat, or one that is `queued`.
pub(crate) fn claim_orchestrator(
    database: &Database,
    data_dir: PathBuf,
    project: String,
    chat: &str,
    queued: impl Fn(&str) -> bool,
) -> Result<(), String> {
    let claim = || {
        let _held = lock(&data_dir.to_string_lossy()).map_err(refused)?;
        let known = Known::read(database, data_dir.clone())?;
        let current = known.group(&project).map(|group| text(&group, "orchestratorProcessId"));
        if let Some(other) = current.filter(|other| !other.is_empty() && other != chat) {
            let stored = get_process_head_json(database, &other, false)
                .map_err(|error| failed("reading the project's chat", error))?;
            if queued(&other) || stored.is_some() {
                return Ok(());
            }
        }
        run_op(&known, "claimOrchestrator", &project, vec![("processId", Js::str(chat))]).map(drop)
    };
    claim().map_err(|answer| match answer {
        Answer::Error(error) => error.message,
        _ => "the project can't be changed".into(),
    })
}

/// One of `repo_groups`'s operations on a project, stamped now.
pub(super) fn run_op(
    known: &Known,
    op: &str,
    id: &str,
    more: Vec<(&str, Js)>,
) -> Result<Js, Answer> {
    let mut input = vec![
        ("op", Js::str(op)),
        ("groupId", Js::str(id)),
        ("workspaces", known.workspaces.clone()),
    ];
    input.extend(more);
    ops::run(&known.data_dir(), &Js::obj(input), &iso_from_millis(now_millis())).map_err(refused)
}

/// `rethrow` in `project-service.ts`: a refused writer names, per repo, the
/// projects that already write it.
pub(super) fn refused(error: GroupError) -> Answer {
    let (message, details) = match error {
        GroupError::Validation(message) => return invalid(message),
        GroupError::Conflict { message, details, .. } => (message, details),
        error => {
            return failed("changing the project", error.to_js().prop("message").js_string());
        }
    };
    let mut repos: Vec<RepoAccess> = Vec::new();
    for conflict in items(&details.prop("conflicts")) {
        let repo_id = text(conflict, "workspaceId");
        let writer = repo_writer(conflict);
        match repos.iter_mut().find(|repo| repo.repo_id == repo_id) {
            Some(repo) => repo.writers.push(writer),
            None => repos.push(RepoAccess {
                repo_id,
                shared: true,
                writers: vec![writer],
                ..Default::default()
            }),
        }
    }
    let error = ConnectError::new(Code::FailedPrecondition, message);
    repos.iter().fold(error, ConnectError::with_detail).into()
}

// ---------------------------------------------------------------- request to patch

pub(super) fn strings(items: Vec<String>) -> Js {
    Js::Arr(items.into_iter().map(Js::Str).collect())
}

/// The entries of a `map` field, which arrive in no order, by key.
fn by_key(mut entries: Vec<(&str, Js)>) -> Vec<(&str, Js)> {
    entries.sort_by(|a, b| a.0.cmp(b.0));
    entries
}

/// `value`, or null, which clears the field.
pub(super) fn or_null(value: &str) -> Js {
    if value.is_empty() { Js::Null } else { Js::str(value) }
}

fn run_on(server: &str) -> Js {
    match server {
        "" => Js::Null,
        id => Js::obj(vec![("serverId", Js::str(id))]),
    }
}

/// The notes and read-only flags the request sets, by repo.
fn repo_patches(repos: &[Repo]) -> Vec<(&'static str, Js)> {
    let (mut descriptions, mut read_only) = (Js::obj(vec![]), Js::obj(vec![]));
    for repo in repos {
        if let Some(description) = &repo.description {
            descriptions.set(&repo.id, Js::str(description));
        }
        if let Some(flag) = repo.read_only {
            read_only.set(&repo.id, Js::Bool(flag));
        }
    }
    let patches = [("descriptions", descriptions), ("readOnly", read_only)];
    patches.into_iter().filter(|(_, patch)| !patch.spread_entries().is_empty()).collect()
}

/// Null clears the role.
fn model_choice(choice: &Option<ModelChoice>) -> Js {
    let Some(choice) = choice.as_ref().filter(|c| c.auto || !c.provider.is_empty()) else {
        return Js::Null;
    };
    if choice.auto {
        return Js::obj(vec![("autoProviderRouting", Js::Bool(true))]);
    }
    let set = [
        ("provider", &choice.provider),
        ("model", &choice.model),
        ("reasoningEffort", &choice.effort),
        ("effortTier", &choice.effort_tier),
    ];
    let set = set.into_iter().filter(|(_, value)| !value.is_empty());
    Js::obj(set.map(|(key, value)| (key, Js::str(value))).collect())
}

/// The switches that are set; null, the defaults, when none is.
fn notifications(settings: &Option<ProjectNotificationSettings>) -> Js {
    let settings = settings.unwrap_or_default();
    let switches = [
        ("needsInput", settings.needs_input),
        ("projectChat", settings.project_chat),
        ("threads", settings.threads),
    ];
    let set = switches.into_iter().filter_map(|(key, on)| Some((key, Js::Bool(on?))));
    let set: Vec<_> = set.collect();
    if set.is_empty() { Js::Null } else { Js::obj(set) }
}

fn sandbox_setup(project: &Project) -> Js {
    let entries = project.sandbox_setup.iter().map(|(repo, setup)| {
        let mut set = Vec::new();
        if !setup.command.is_empty() {
            set.push(("command", Js::str(&setup.command)));
        }
        if !setup.copy.is_empty() {
            set.push(("copy", strings(setup.copy.clone())));
        }
        (&**repo, if set.is_empty() { Js::Null } else { Js::obj(set) })
    });
    Js::obj(by_key(entries.collect()))
}

/// `RepoGroupUpdate`: only what the mask names.
fn updates(mask: &Mask, input: &Project) -> Js {
    let mut updates = Vec::new();
    let mut set = |field: &str, key: &'static str, value: &dyn Fn() -> Js| {
        if mask.has(field) {
            updates.push((key, value()));
        }
    };
    set("name", "name", &|| Js::str(&input.name));
    set("repos", "members", &|| strings(input.repos.iter().map(|repo| repo.id.clone()).collect()));
    set("sandbox_setup", "sandboxSetup", &|| sandbox_setup(input));
    set("member_chats_in_repos", "memberChatsInRepos", &|| Js::Bool(input.member_chats_in_repos));
    set("icon", "icon", &|| or_null(&input.icon));
    set("color", "color", &|| or_null(&input.color));
    set("pinned", "pinned", &|| Js::Bool(input.pinned));
    set("archived_at", "archived", &|| Js::Bool(input.archived_at.is_some()));
    set("instructions", "instructions", &|| or_null(&input.instructions));
    set("usage_limit_auto_retry", "usageLimitAutoRetry", &|| {
        input.usage_limit_auto_retry.map_or(Js::Null, Js::Bool)
    });
    set("run_server_id", "runOn", &|| run_on(&input.run_server_id));
    set("notifications", "notifications", &|| notifications(&input.notifications));
    set("saved_environment_id", "environmentId", &|| or_null(&input.saved_environment_id));
    if mask.has("repos") {
        updates.extend(repo_patches(&input.repos));
    }
    let mut models = Vec::new();
    if mask.has("project_chat_model") {
        models.push(("orchestrator", model_choice(&input.project_chat_model)));
    }
    if mask.has("thread_model") {
        models.push(("threads", model_choice(&input.thread_model)));
    }
    if !models.is_empty() {
        updates.push(("models", Js::obj(models)));
    }
    Js::obj(updates)
}

/// The `threads` operations for `adopted_at` and `thread_marks`.
fn thread_marks(mask: &Mask, input: &Project) -> Result<Vec<Js>, Answer> {
    let adopt = ("adopt", Js::Bool(mask.has("adopted_at")));
    let mut marks = Vec::new();
    if mask.has("thread_marks") {
        for (thread, mark) in &input.thread_marks {
            let mut entry =
                vec![("threadId", Js::str(thread)), ("resolved", Js::Bool(mark.resolved))];
            if let Some(at) = &mark.remind_at {
                let ms = at.seconds as f64 * 1000.0 + (f64::from(at.nanos) / 1e6).round();
                let at = iso_from_ms(ms).map_err(|_| invalid("remind_at is not a valid time"))?;
                entry.push(("remindAt", Js::Str(at)));
            }
            marks.push((&**thread, Js::obj(vec![adopt.clone(), ("mark", Js::obj(entry))])));
        }
    }
    if marks.is_empty() && mask.has("adopted_at") {
        return Ok(vec![Js::obj(vec![adopt])]);
    }
    Ok(by_key(marks).into_iter().map(|(_, mark)| mark).collect())
}

/// Saves the project's new place; false when it keeps its place. A pin or
/// unpin lands it on top of its new section.
fn reorder(
    known: &Known,
    id: &str,
    mask: &Mask,
    input: &Project,
    was_pinned: bool,
) -> Result<bool, Answer> {
    let to_front = mask.has("pinned") && input.pinned != was_pinned;
    if !to_front && !mask.has("sort_order") {
        return Ok(false);
    }
    let mut places = Vec::new();
    if to_front {
        places.push(0);
    }
    if mask.has("sort_order") {
        places.push(usize::try_from(input.sort_order).unwrap_or(0));
    }
    for place in places {
        let mut ids: Vec<String> = known.groups().into_iter().map(|(id, _)| id).collect();
        ids.retain(|other| other != id);
        ids.insert(place.min(ids.len()), id.to_owned());
        order::write(&known.data_dir(), ids).map_err(refused)?;
    }
    Ok(true)
}
