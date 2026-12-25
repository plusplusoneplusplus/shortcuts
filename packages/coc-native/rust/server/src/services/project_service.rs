//! `coc.v1.ProjectService` answered by this front while it owns the chat
//! database, which holds the registered repos: the reads `GetProject`,
//! `ListRepos`, `ListContextItems` and `ListRemoteRepos` (`remote_repos.rs`),
//! the changes to projects (`project_changes.rs`, `project_pause.rs`), repos (`repo_changes.rs`)
//! and context items (`context_changes.rs`), the chat list (`chat_list.rs`)
//! the usage (`project_usage.rs`) and the saved environments (`environment_changes.rs`). Projects are read
//! from their `group.json` files on every call (`coc_native_core::repo_groups`,
//! the code the Node server runs through the addon); the rest follows coc's
//! `server/rpc/project-service.ts`, `project-context-service.ts` and
//! `workspaces/workspace-ops.ts`.
//!
//! Left to Node: every other change. What only Node knows is asked for: the
//! repos' git status while it keeps that (`repo-git-status`), whether one writer
//! per repo is on (`project-rules`), and which repos are being cloned
//! (`project-clones`).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use coc_api::v1::{
    CheckoutState, ContextItem, ContextKind, GetProjectRequest, GetProjectResponse,
    ListContextItemsRequest, ListContextItemsResponse, ListReposRequest, ListReposResponse,
    ModelChoice, Project, ProjectNotificationSettings, Repo, RepoAccess, RepoSandboxSetup,
    RepoWriter, RepoWsl, ThreadMark, ThreadPin,
};
use coc_base::paths::{get_wsl_unc_root, to_forward_slashes, to_wsl_unc_path};
use coc_base::store_owner::StoreId;
use coc_native_core::forge_tasks::ScannedTaskFolder;
use coc_native_core::ralph::json::Js;
use coc_native_core::ralph::session_store;
use coc_native_core::repo_files::locale_compare;
use coc_native_core::repo_groups::file::{group_root, read as read_group, GROUP_FILE_NAME};
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::repo_groups::{ops, order};
use coc_native_core::schedules::js_trim;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process::get_unseen_count;
use coc_native_core::store::process_ops::get_workspaces_json;
use coc_native_core::task_files::TaskRepo;
use coc_native_core::workspaces::server_fs::{discover_repos, has_git_directory};
use serde_json::json;

use super::project_changes::{invalid, Rules};
use super::{artifacts_folder, chat_list, context_changes, environment_changes, failed, linked_plans, node_query_failed, open_repos, project_changes, project_usage, remote_repos, repo_changes, Answer, Code, ConnectError, Registry, ServiceContext};
use super::repo_status::RepoStatus;
use crate::chat_database::ChatDatabase;
use crate::chat_messages::values::date_if_set;
use crate::chat_messages::{timestamp, Read};
use crate::chats::GLOBAL_WORKSPACE;
use crate::json::decode;
use crate::rpc::{query, slow_query, Upstream};

pub const SERVICE: &str = "ProjectService";
/// Works only while this process owns these stores; the start checks.
pub const STORES: &[StoreId] = &[StoreId::Sqlite];
pub const GET_PROJECT: &str = "coc.v1.ProjectService/GetProject";
pub const CREATE_REPO: &str = "coc.v1.ProjectService/CreateRepo";
pub const LIST_REPOS: &str = "coc.v1.ProjectService/ListRepos";
pub const LIST_CONTEXT_ITEMS: &str = "coc.v1.ProjectService/ListContextItems";

/// Node's query for this computer's name and the clones it runs
/// (`server/front-events.ts`).
const CLONES_QUERY: &str = "project-clones";
/// Node's query for the git status of repos (`workspaces/front-projects.ts`).
const GIT_QUERY: &str = "repo-git-status";

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    // The start refuses this service without the stores in `STORES`.
    let Some(chats) = context.stores.chats.clone() else { return };
    let of = chats.clone();
    registry.register_unary(GET_PROJECT, move |request: GetProjectRequest| {
        blocking(of.clone(), move |known| get_project(known, &request.id))
    });
    let of = chats.clone();
    let (node, status) = (context.node.clone(), context.stores.git_status.clone());
    registry.register_unary(LIST_REPOS, move |request: ListReposRequest| {
        let (of, node, status) = (of.clone(), node.clone(), status.clone());
        async move {
            let discover = !request.discover_path.is_empty();
            let asks_access = request.access && !discover;
            let one_writer = asks_access && Rules::ask(&node).await?.exclusive_writer;
            let git = (request.git && !discover).then(|| GitAsk::of(&request));
            let (mut answer, listed) = with_database(&of, move |database, data_dir| {
                let known = Known::read(database, data_dir)?;
                list_repos(database, &known, &request, one_writer)
            })
            .await?;
            if let Some(ask) = git {
                ask.fill(status, &node, &mut answer.repos[..listed]).await?;
            }
            Ok(answer)
        }
    });
    remote_repos::register(registry, &context.node, &chats);
    let sandboxes = context.stores.sandboxes.as_ref();
    project_changes::register(registry, &context.node, &chats, sandboxes);
    repo_changes::register(registry, &context.node, &chats);
    // Kept with the git status; Node answers while it keeps that.
    if let Some(status) = &context.stores.git_status {
        open_repos::register(registry, status, &chats);
    }
    context_changes::register(registry, &context.node, &chats);
    chat_list::register(registry, &context.node, &chats);
    environment_changes::register(registry, &context.node, &chats);
    project_usage::register(registry, &context.node, &chats);
    artifacts_folder::register(registry, &chats);
    if let Some(plans) = &context.stores.linked_plans {
        linked_plans::register(registry, plans);
    }
    let node = context.node.clone();
    registry.register_unary(LIST_CONTEXT_ITEMS, move |request: ListContextItemsRequest| {
        let items = context_items(chats.clone(), node.clone(), request.project_id);
        async { Ok(ListContextItemsResponse { items: items.await? }) }
    });
}

/// Runs a read on a blocking thread, with what is registered now.
async fn blocking<T: Send + 'static>(
    chats: ChatDatabase,
    read: impl FnOnce(&Known) -> Read<T> + Send + 'static,
) -> Read<T> {
    with_database(&chats, move |database, data_dir| read(&Known::read(database, data_dir)?)).await
}

/// Runs `work` on a blocking thread, with the chat database and the data
/// directory.
pub(super) async fn with_database<T: Send + 'static>(
    chats: &ChatDatabase,
    work: impl FnOnce(&Database, PathBuf) -> Read<T> + Send + 'static,
) -> Read<T> {
    let database = chats.get().ok_or(Answer::Decline)?;
    let data_dir = chats.data_dir().ok_or(Answer::Decline)?;
    let done = tokio::task::spawn_blocking(move || work(&database, data_dir)).await;
    done.unwrap_or_else(|error| Err(failed("the project service", error)))
}

pub(super) fn not_found(project: &str) -> Answer {
    ConnectError::new(Code::NotFound, format!("project {project} not found")).into()
}

/// A string field; empty when it is missing.
pub(crate) fn text(value: &Js, key: &str) -> String {
    match value.get(key) {
        Some(Js::Str(text)) => text.clone(),
        _ => String::new(),
    }
}

fn flag(value: &Js, key: &str) -> Option<bool> {
    match value.get(key) {
        Some(Js::Bool(flag)) => Some(*flag),
        _ => None,
    }
}

pub(crate) fn items(value: &Js) -> &[Js] {
    match value {
        Js::Arr(items) => items,
        _ => &[],
    }
}

pub(super) fn string_list(value: &Js, key: &str) -> Vec<String> {
    value.get(key).map_or(&[][..], items).iter().map(Js::js_string).collect()
}

pub(super) fn date(value: &Js, key: &str) -> Read<Option<prost_types::Timestamp>> {
    Ok(date_if_set(value, key)?.map(timestamp))
}

/// A map field of a project's file, each entry made by `entry`.
fn map<T>(file: &Js, key: &str, entry: impl Fn(&Js) -> Read<T>) -> Read<HashMap<String, T>> {
    let entries = file.prop(key).spread_entries();
    entries.into_iter().map(|(id, value)| Ok((id, entry(&value)?))).collect()
}

/// The registered workspaces, projects included, and the data directory.
pub(super) struct Known {
    data_dir: PathBuf,
    /// As `ProcessStore.getWorkspaces()` answers them.
    pub(super) workspaces: Js,
}

/// A project's id and file.
pub(super) type Group = (String, Js);

impl Known {
    pub(super) fn read(database: &Database, data_dir: PathBuf) -> Read<Self> {
        let workspaces = get_workspaces_json(database)
            .map_err(|error| failed("reading the workspaces", error))?;
        let workspaces =
            Js::parse(&workspaces).ok_or_else(|| failed("reading the workspaces", "not JSON"))?;
        Ok(Self { data_dir, workspaces })
    }

    pub(super) fn data_dir(&self) -> String {
        self.data_dir.to_string_lossy().into_owned()
    }

    pub(super) fn all(&self) -> &[Js] {
        items(&self.workspaces)
    }

    pub(super) fn get(&self, id: &str) -> Option<&Js> {
        self.all().iter().find(|workspace| text(workspace, "id") == id)
    }

    pub(super) fn group(&self, id: &str) -> Option<Js> {
        read_group(&self.data_dir(), id, false)
    }

    /// Every project, archived ones too, in the user's order.
    pub(super) fn groups(&self) -> Vec<Group> {
        let ids = self.all().iter().map(|workspace| text(workspace, "id"));
        let groups = ids.filter(|id| is_group_id(id));
        let mut groups: Vec<Group> =
            groups.filter_map(|id| self.group(&id).map(|file| (id, file))).collect();
        sort_projects(&mut groups, &order::read(&self.data_dir()));
        groups
    }

    /// One of `repo_groups`'s operations on a project.
    pub(super) fn run(&self, op: &str, project: &str, more: Vec<(&str, Js)>) -> Read<Js> {
        let mut input = vec![
            ("op", Js::str(op)),
            ("groupId", Js::str(project)),
            ("workspaces", self.workspaces.clone()),
        ];
        input.extend(more);
        ops::run(&self.data_dir(), &Js::obj(input), "").map_err(|error| {
            failed("reading the project", error.to_js().prop("message").js_string())
        })
    }
}

// ---------------------------------------------------------------- order

/// `a.localeCompare(b, undefined, { sensitivity: 'base' }) === 0`: the same
/// letters, whatever their case and accents.
fn same_letters(a: &str, b: &str) -> bool {
    // Case and accents count only when all letters are equal, so what follows
    // equal letters decides. A tab sorts before every letter: a name that
    // starts with the other one still differs from it.
    let with = |a_end: &str, b_end: &str| {
        locale_compare(&format!("{a}\t\t{a_end}"), &format!("{b}\t\t{b_end}"))
    };
    with("a", "b").is_lt() && with("b", "a").is_gt()
}

/// `sortProjectsByOrder` (coc-api's `project-order.ts`): pinned ones first,
/// then those missing from the saved order by name, then the saved order.
fn sort_projects(groups: &mut [Group], saved: &[String]) {
    let mut places: HashMap<&str, usize> = HashMap::new();
    for (place, id) in saved.iter().enumerate() {
        places.entry(id).or_insert(place);
    }
    let unpinned = |file: &Js| !file.prop("pinnedAt").truthy();
    let by_name = |(a_id, a): &Group, (b_id, b): &Group| {
        let (a, b) = (text(a, "name"), text(b, "name"));
        match same_letters(&a, &b) {
            true => locale_compare(a_id, b_id),
            false => locale_compare(&a, &b),
        }
    };
    groups.sort_by(|a, b| {
        let place = |group: &Group| places.get(group.0.as_str()).copied();
        // `None`, a project the order does not have, comes first.
        let saved = || match (place(a), place(b)) {
            (None, None) => by_name(a, b),
            (a, b) => a.cmp(&b),
        };
        unpinned(&a.1).cmp(&unpinned(&b.1)).then_with(saved)
    });
}

/// A project's place in the order, or -1 as `findIndex` answers.
fn place_of(groups: &[Group], id: &str) -> i32 {
    groups.iter().position(|(group, _)| group == id).map_or(-1, |place| place as i32)
}

// ---------------------------------------------------------------- GetProject

pub(super) fn get_project(known: &Known, id: &str) -> Read<GetProjectResponse> {
    let file = known.group(id).filter(|_| known.get(id).is_some()).ok_or_else(|| not_found(id))?;
    let place = place_of(&known.groups(), id);
    Ok(GetProjectResponse { project: Some(project(known, id, &file, place)?) })
}

/// Every project in the user's order, with or without the archived ones.
pub(super) async fn list_projects(
    chats: &ChatDatabase,
    include_archived: bool,
) -> Read<Vec<Project>> {
    let list = move |known: &Known| {
        let groups = known.groups();
        let placed = groups.iter().zip(0..);
        placed
            .filter(|((_, file), _)| include_archived || !file.prop("archivedAt").truthy())
            .map(|((id, file), place)| project(known, id, file, place))
            .collect()
    };
    blocking(chats.clone(), list).await
}

fn project(known: &Known, id: &str, file: &Js, place: i32) -> Read<Project> {
    let members = known.run("resolveMembers", id, vec![])?;
    let repos = items(&members).iter().map(|member| member_repo(known, member)).collect();
    let models = file.prop("models");
    Ok(Project {
        id: id.to_owned(),
        name: text(file, "name"),
        icon: text(file, "icon"),
        color: text(file, "color"),
        pinned: file.prop("pinnedAt").truthy(),
        archived_at: date(file, "archivedAt")?,
        repos,
        instructions: text(file, "instructions"),
        project_chat_model: model_choice(&models.prop("orchestrator")),
        thread_model: model_choice(&models.prop("threads")),
        project_chat_id: text(file, "orchestratorProcessId"),
        updated_at: changed_at(&known.data_dir(), id),
        needs_you_count: 0,
        usage_limit_auto_retry: flag(file, "usageLimitAutoRetry"),
        run_server_id: text(&file.prop("runOn"), "serverId"),
        saved_environment_id: text(file, "environmentId"),
        sort_order: place,
        adopted_at: date(file, "adoptedAt")?,
        thread_marks: map(file, "threadMarks", |mark| {
            Ok(ThreadMark {
                resolved: mark.prop("resolved").truthy(),
                marked_at: date(mark, "at")?,
                remind_at: date(mark, "remindAt")?,
            })
        })?,
        sandbox_setup: map(file, "sandboxSetup", |setup| {
            Ok(RepoSandboxSetup { command: text(setup, "command"), copy: string_list(setup, "copy") })
        })?,
        member_chats_in_repos: file.prop("memberChatsInRepos") == Js::Bool(true),
        pinned_files: string_list(file, "pinnedFiles"),
        paused_at: date(file, "pausedAt")?,
        paused_chat_ids: string_list(file, "pausedChats"),
        notifications: file.get("notifications").filter(|set| set.truthy()).map(|set| {
            ProjectNotificationSettings {
                needs_input: flag(set, "needsInput"),
                project_chat: flag(set, "projectChat"),
                threads: flag(set, "threads"),
            }
        }),
        pinned_threads: map(file, "pinnedThreads", |at| {
            let pin = Js::obj(vec![("at", at.clone())]);
            Ok(ThreadPin { pinned_at: date(&pin, "at")? })
        })?,
    })
}

/// A project's repo, from `resolveMembers`.
fn member_repo(known: &Known, member: &Js) -> Repo {
    let id = text(member, "workspaceId");
    Repo {
        name: if member.get("name").is_some() { text(member, "name") } else { id.clone() },
        root_path: text(member, "rootPath"),
        remote_url: known.get(&id).map_or(String::new(), |own| text(own, "remoteUrl")),
        description: Some(text(member, "description")),
        read_only: flag(member, "readOnly"),
        missing: member.prop("stale").truthy(),
        missing_reason: text(member, "staleReason"),
        id,
        ..Default::default()
    }
}

fn model_choice(choice: &Js) -> Option<ModelChoice> {
    choice.truthy().then(|| ModelChoice {
        provider: text(choice, "provider"),
        model: text(choice, "model"),
        effort: text(choice, "reasoningEffort"),
        auto: choice.prop("autoProviderRouting") == Js::Bool(true),
        effort_tier: text(choice, "effortTier"),
    })
}

/// When the project's file last changed, in the whole milliseconds of
/// `fs.Stats.mtime`.
fn changed_at(data_dir: &str, id: &str) -> Option<prost_types::Timestamp> {
    let file = Path::new(&group_root(data_dir, id)).join(GROUP_FILE_NAME);
    let changed = std::fs::metadata(file).ok()?.modified().ok()?;
    let since = changed.duration_since(UNIX_EPOCH).ok()?;
    let ms = since.as_secs() as f64 * 1000.0 + f64::from(since.subsec_nanos()) / 1e6;
    Some(timestamp(ms.round()))
}

// ---------------------------------------------------------------- ListRepos

/// The most ids one call with `badges` may name.
const MAX_BADGE_SCOPES: usize = 500;

/// The repos of `ids` as registered now, or every one, projects included.
pub(crate) async fn registered_repos(chats: &ChatDatabase, ids: Vec<String>) -> Read<Vec<Repo>> {
    let request = ListReposRequest { ids, all: true, ..Default::default() };
    let listed = with_database(chats, move |database, data_dir| {
        list_repos(database, &Known::read(database, data_dir)?, &request, false)
    });
    Ok(listed.await?.0.repos)
}

/// How a request wants the repos' git status read.
struct GitAsk {
    refresh: bool,
    trigger: String,
}

impl GitAsk {
    fn of(request: &ListReposRequest) -> Self {
        Self { refresh: request.refresh, trigger: request.trigger.clone() }
    }

    /// Fills `Repo.git` from what is kept here, or by Node while that is its.
    async fn fill(
        self,
        status: Option<RepoStatus>,
        node: &Upstream,
        repos: &mut [Repo],
    ) -> Read<()> {
        let what = "reading the repos' git status";
        let ids: Vec<&str> = repos.iter().map(|repo| repo.id.as_str()).collect();
        if let Some(status) = status {
            let read = status.read_all(&ids, self.refresh).await;
            repos.iter_mut().zip(read).for_each(|(repo, git)| repo.git = Some(git));
            return Ok(());
        }
        let ask = json!({ "ids": ids, "refresh": self.refresh, "trigger": self.trigger });
        let answer = slow_query(node, GIT_QUERY, &ask).await;
        let answer = answer.map_err(|error| node_query_failed(what, error))?;
        for repo in repos {
            let git = answer.get(&repo.id).and_then(|git| decode(git.to_string().as_bytes()).ok());
            repo.git = Some(git.ok_or_else(|| failed(what, format!("no status of {}", repo.id)))?);
        }
        Ok(())
    }
}

/// The answer without git status, and how many of its repos the request asked
/// for: the ones after them are only there for their access. `one_writer`: the
/// setting that lets one project at a time write a repo.
fn list_repos(
    database: &Database,
    known: &Known,
    request: &ListReposRequest,
    one_writer: bool,
) -> Read<(ListReposResponse, usize)> {
    if !request.discover_path.is_empty() {
        let roots: Vec<String> = known.all().iter().map(|own| text(own, "rootPath")).collect();
        let found = discover_repos(&request.discover_path, &roots);
        let found = found.map_err(|e| ConnectError::new(Code::InvalidArgument, e.message))?;
        let repo = |repo: &Js| Repo {
            name: text(repo, "name"),
            root_path: text(repo, "path"),
            ..Default::default()
        };
        let repos: Vec<Repo> = items(&found).iter().map(repo).collect();
        let listed = repos.len();
        return Ok((ListReposResponse { repos, exclusive_writer: false }, listed));
    }
    if request.badges && request.ids.len() > MAX_BADGE_SCOPES {
        return Err(invalid(format!("at most {MAX_BADGE_SCOPES} ids with badges")));
    }
    let project = js_trim(&request.access_project_id);
    if request.access && !project.is_empty() && known.group(project).is_none() {
        return Err(not_found(project));
    }
    let mut picked: Vec<&Js> = match request.ids.is_empty() {
        true => known.all().iter().collect(),
        false => request.ids.iter().filter_map(|id| known.get(id)).collect(),
    };
    let mut repos: Vec<Repo> = if request.all {
        let groups = known.groups();
        let host = WslHost::of_this_process();
        picked.into_iter().map(|own| full_repo(own, &groups, &host)).collect::<Read<_>>()?
    } else {
        if request.ids.is_empty() {
            picked.retain(|own| {
                let id = text(own, "id");
                !own.prop("virtual").truthy() && !is_group_id(&id) && id != GLOBAL_WORKSPACE
            });
        }
        picked.into_iter().map(plain_repo).collect()
    };
    if !request.all && request.ids.is_empty() {
        repos.sort_by(|a, b| locale_compare(&a.name, &b.name));
    }
    if request.tasks {
        let data_dir = known.data_dir();
        for repo in repos.iter_mut().filter(|repo| !repo.r#virtual) {
            let files =
                TaskRepo::new(data_dir.clone(), repo.id.clone(), repo.root_path.clone(), vec![]);
            repo.task_count = count_plans(&files.tree());
        }
    }
    if request.badges {
        for repo in &mut repos {
            let unread = get_unseen_count(database, &repo.id);
            let unread = unread.map_err(|error| failed("counting the unread chats", error))?;
            repo.unread_count = unread as i32;
            repo.ralph_awaiting_input = count_ralph_awaiting_input(&known.data_dir(), &repo.id)?;
        }
    }
    let listed = repos.len();
    if one_writer {
        add_access(known, project, &mut repos)?;
    }
    Ok((ListReposResponse { repos, exclusive_writer: one_writer }, listed))
}

/// `countRalphAwaitingInput`: the repo's Ralph sessions that wait for the user.
fn count_ralph_awaiting_input(data_dir: &str, repo: &str) -> Read<i32> {
    let run = |op: &str, session: &str| {
        let op = [("op", op), ("ws", repo), ("sid", session)];
        let op = Js::obj(op.into_iter().map(|(key, value)| (key, Js::str(value))).collect());
        session_store::run(data_dir, &op, "")
            .map_err(|error| failed("reading the Ralph sessions", error.message))
    };
    let mut waiting = 0;
    for session in items(&run("listSessionIds", "")?) {
        let record = run("readSessionRecord", &session.js_string())?;
        waiting += i32::from(text(&record, "phase") == "awaiting-input");
    }
    Ok(waiting)
}

/// Fills who writes each repo. The members of `project`, if there is one, are
/// listed even when the request leaves them out.
fn add_access(known: &Known, project: &str, repos: &mut Vec<Repo>) -> Read<()> {
    let access = known.run("access", project, vec![])?;
    let access = access.prop("members");
    if let Some(file) = known.group(project) {
        for id in string_list(&file, "members") {
            if !repos.iter().any(|repo| repo.id == id) {
                repos.push(Repo { name: id.clone(), id, ..Default::default() });
            }
        }
    }
    for repo in repos {
        let own = items(&access).iter().find(|member| text(member, "workspaceId") == repo.id);
        repo.access = own.map(|member| RepoAccess {
            repo_id: repo.id.clone(),
            shared: member.prop("shared").truthy(),
            unresolved: member.prop("unresolved").truthy(),
            writers: items(&member.prop("writers")).iter().map(repo_writer).collect(),
        });
    }
    Ok(())
}

/// A `RepoGroupWriterConflict`.
pub(super) fn repo_writer(writer: &Js) -> RepoWriter {
    RepoWriter {
        repo_id: text(writer, "writerWorkspaceId"),
        project_id: text(writer, "writerGroupId"),
        project_name: text(writer, "writerGroupName"),
        reason: text(writer, "reason"),
    }
}

fn plain_repo(own: &Js) -> Repo {
    let (id, name) = (text(own, "id"), text(own, "name"));
    Repo {
        name: if name.is_empty() { id.clone() } else { name },
        id,
        root_path: text(own, "rootPath"),
        remote_url: text(own, "remoteUrl"),
        ..Default::default()
    }
}

/// A workspace with every display field (`all`).
pub(super) fn full_repo(own: &Js, groups: &[Group], host: &WslHost) -> Read<Repo> {
    let plain = plain_repo(own);
    let project = groups.iter().find(|(id, _)| *id == plain.id).map(|(_, file)| file);
    let shown = |key: &str| project.map_or(String::new(), |file| text(file, key));
    Ok(Repo {
        description: Some(text(own, "description")),
        color: text(own, "color"),
        copy_path: host.copy_path(&plain.root_path),
        wsl: host.marker(&plain.root_path),
        r#virtual: own.prop("virtual") == Js::Bool(true),
        is_git_repo: has_git_directory(&plain.root_path),
        project_icon: shown("icon"),
        project_color: shown("color"),
        archived_at: project.map_or(Ok(None), |file| date(file, "archivedAt"))?,
        project_pinned: project.map(|file| file.prop("pinnedAt").truthy()),
        project_sort_order: project.map(|_| place_of(groups, &plain.id)),
        ..plain
    })
}

/// The plans in a task tree (`countPlans`): documents and document groups,
/// archived ones and archive folders left out.
fn count_plans(folder: &ScannedTaskFolder) -> i32 {
    let path = folder.relative_path.to_lowercase();
    let archive = folder.name.to_lowercase() == "archive"
        || path == "archive"
        || path.starts_with("archive/");
    if folder.is_archived || archive {
        return 0;
    }
    let documents = folder.single_documents.iter().filter(|document| !document.is_archived);
    let groups = folder.document_groups.iter().filter(|group| !group.is_archived);
    let own = documents.count() + groups.count();
    own as i32 + folder.children.iter().map(count_plans).sum::<i32>()
}

/// Whether this server runs inside WSL, and in which distro: coc's
/// `host-copy-path.ts` and `wsl-workspace.ts`.
pub(super) struct WslHost {
    native: bool,
    distro: Option<String>,
}

impl WslHost {
    pub(super) fn of_this_process() -> Self {
        let set = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
        let distro = set("WSL_DISTRO_NAME");
        let kernel = || {
            let version = std::fs::read_to_string("/proc/version").unwrap_or_default();
            let version = version.to_lowercase();
            version.contains("microsoft") || version.contains("wsl")
        };
        let native = cfg!(target_os = "linux")
            && (distro.is_some() || set("WSL_INTEROP").is_some() || kernel());
        Self { native, distro }
    }

    /// The path to paste into the user's own apps.
    fn copy_path(&self, root: &str) -> String {
        match self.native && !root.is_empty() {
            true => to_wsl_unc_path(root, self.distro.as_deref()),
            false => root.to_owned(),
        }
    }

    /// Set when the checkout is inside WSL.
    fn marker(&self, root: &str) -> Option<RepoWsl> {
        if let Some(share) = get_wsl_unc_root(root) {
            let distro = share.rsplit('/').next().unwrap_or_default().to_owned();
            return Some(RepoWsl { distro });
        }
        let root = to_forward_slashes(root);
        // A Windows drive, mounted as `/mnt/c/`.
        let drive = root.strip_prefix("/mnt/").is_some_and(|rest| {
            let rest = rest.as_bytes();
            rest.len() > 1 && rest[0].is_ascii_alphabetic() && rest[1] == b'/'
        });
        let linux = root.starts_with('/') && !root.starts_with("//") && !drive;
        (self.native && linux).then(|| RepoWsl { distro: self.distro.clone().unwrap_or_default() })
    }
}

// ---------------------------------------------------------------- ListContextItems

pub(super) async fn context_items(
    chats: ChatDatabase,
    node: Upstream,
    id: String,
) -> Read<Vec<ContextItem>> {
    let answer = query(&node, CLONES_QUERY, &json!({}))
        .await
        .map_err(|error| node_query_failed("asking Node which repos it clones", error))?;
    let answer = Js::parse(&answer.to_string())
        .ok_or_else(|| failed("reading Node's clones", "not JSON"))?;
    blocking(chats, move |known| {
        let node = vec![("hostname", answer.prop("hostname")), ("clones", answer.prop("clones"))];
        let listed = known.run("contextItems", &id, node)?;
        if listed.is_nullish() {
            return Err(not_found(&id));
        }
        items(&listed).iter().map(context_item).collect()
    })
    .await
}

fn context_item(item: &Js) -> Read<ContextItem> {
    let kind = match text(item, "kind").as_str() {
        "folder" => ContextKind::Folder,
        "github" => ContextKind::Github,
        "ado" => ContextKind::Ado,
        "git" => ContextKind::Git,
        other => return Err(failed("reading the project's context", format!("kind {other}"))),
    };
    let checkout = match text(item, "checkout").as_str() {
        "own" => CheckoutState::Own,
        "managed" => CheckoutState::Managed,
        "none" => CheckoutState::None,
        "cloning" => CheckoutState::Cloning,
        "failed" => CheckoutState::Failed,
        other => return Err(failed("reading the project's context", format!("checkout {other}"))),
    };
    Ok(ContextItem {
        id: text(item, "id"),
        kind: kind.into(),
        name: text(item, "name"),
        url: text(item, "url"),
        web_url: text(item, "webUrl"),
        branch: text(item, "branch"),
        workspace_id: text(item, "workspaceId"),
        root_path: text(item, "rootPath"),
        read_only: item.prop("readOnly").truthy(),
        note: text(item, "note"),
        checkout: checkout.into(),
        checkout_error: text(item, "checkoutError"),
        missing: item.prop("missing").truthy(),
        machine: text(item, "machine"),
        pinned_files: string_list(item, "pinnedFiles"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn group(id: &str, name: &str, pinned: bool) -> Group {
        let pinned = if pinned { Js::str("2026-01-01T00:00:00.000Z") } else { Js::Undef };
        (id.to_owned(), Js::obj(vec![("name", Js::str(name)), ("pinnedAt", pinned)]))
    }

    #[test]
    fn sorts_pinned_then_new_by_name_then_the_saved_order() {
        let mut groups = vec![
            group("group-x", "Aaa", false),
            group("group-c", "zeta", false),
            group("group-b", "Éclair", false),
            group("group-a", "eclair", false),
            group("group-y", "Bbb", false),
            group("group-p", "Pinned", true),
        ];
        let saved = ["group-y", "group-gone", "group-x", "group-y"].map(str::to_owned);
        sort_projects(&mut groups, &saved);
        let ids: Vec<&str> = groups.iter().map(|(id, _)| id.as_str()).collect();
        assert_eq!(ids, ["group-p", "group-a", "group-b", "group-c", "group-y", "group-x"]);
        assert_eq!((place_of(&groups, "group-c"), place_of(&groups, "none")), (3, -1));
    }

    #[test]
    fn compares_letters_without_case_and_accents() {
        for (a, b) in [("Eclair", "éclair"), ("Straße", "strasse"), ("O’Neil", "o'neil"), ("", "")]
        {
            assert!(same_letters(a, b), "{a} {b}");
        }
        for (a, b) in [("a", "ab"), ("ab", "a"), ("a", "b"), ("item 2", "item 10"), ("a b", "ab")] {
            assert!(!same_letters(a, b), "{a} {b}");
        }
    }

    #[test]
    fn marks_checkouts_inside_wsl() {
        let distro = |host: &WslHost, root: &str| host.marker(root).map(|wsl| wsl.distro);
        let outside = WslHost { native: false, distro: None };
        assert_eq!(distro(&outside, r"\\WSL$\Ubuntu\home\u"), Some("Ubuntu".into()));
        assert_eq!(distro(&outside, "//wsl.localhost/Debian"), Some("Debian".into()));
        for root in ["/home/u/repo", r"C:\repo", "", "//server/share"] {
            assert_eq!(distro(&outside, root), None, "{root}");
            assert_eq!(outside.copy_path(root), root);
        }
        let inside = WslHost { native: true, distro: Some("Ubuntu".into()) };
        assert_eq!(distro(&inside, "/home/u/repo"), Some("Ubuntu".into()));
        assert_eq!(distro(&inside, "/mnt/c/repo"), None);
        assert_eq!(inside.copy_path("/home/u"), to_wsl_unc_path("/home/u", Some("Ubuntu")));
        assert_eq!(distro(&WslHost { native: true, distro: None }, "/home"), Some(String::new()));
    }
}
