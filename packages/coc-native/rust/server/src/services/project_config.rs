//! `ExportProject` and `ImportProject`: one project's settings as a JSON file
//! (`coc.v1.ProjectConfig`).
//!
//! The settings live in several services, and each may still be the Node
//! server's. So this only calls their methods, wherever they are answered, and
//! a value is checked, saved and announced as when the user changes it.
//!
//! Only answered here; Node has no such methods.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;

use coc_api::json::{Kind, Value};
use coc_api::v1::project_config_run_place::Place;
use coc_api::v1::{
    Account, AccountBindingScope, ContextItem, CreateContextItemsRequest,
    CreateContextItemsResponse, CreateProjectRequest, CreateProjectResponse, CreateRepoRequest,
    CreateRepoResponse, CreateSavedEnvironmentRequest, CreateSavedEnvironmentResponse,
    DeleteProjectRequest, DeleteProjectResponse, DeleteSavedEnvironmentRequest,
    DeleteSavedEnvironmentResponse, ExportProjectRequest, ExportProjectResponse, Extension,
    ExtensionKind, ExtensionSetting, GetProjectRequest, GetProjectResponse, ImportProjectRequest,
    ImportProjectResponse, ListAccountsRequest, ListAccountsResponse, ListContextItemsRequest,
    ListContextItemsResponse, ListExtensionsRequest, ListExtensionsResponse,
    ListRemoteServersRequest, ListRemoteServersResponse, ListReposRequest, ListReposResponse,
    ListSavedEnvironmentsRequest, ListSavedEnvironmentsResponse, NewContextRepo, Project,
    ProjectConfig, ProjectConfigAccount, ProjectConfigEnvironment, ProjectConfigNote,
    ProjectConfigNoteKind as NoteKind, ProjectConfigRepo, ProjectConfigRunPlace,
    ProjectConfigServer, RemoteServer, Repo, SavedEnvironment,
    SettingScope, SettingScopeKind, UpdateContextItemRequest, UpdateContextItemResponse,
    UpdateExtensionRequest, UpdateExtensionResponse, UpdateProjectRequest, UpdateProjectResponse,
    UpdateSettingsRequest, UpdateSettingsResponse,
};
use coc_api::{Message, Name};
use coc_native_core::repo_groups::context::parse_url;
use coc_native_core::repo_groups::values::{redact_url_credentials, url_has_credentials};
use prost_types::FieldMask;

use super::project_config_file::{self as file, tidy, VERSION};
use super::sandbox_writes::detached;
use super::{decode, encode, Answer, Code, Codec, ConnectError, Registry, ServiceContext};
use crate::rpc::{self, Upstream};

const SCHEMA_URL: &str = "https://raw.githubusercontent.com/plusplusoneplusplus/shortcuts/main/packages/coc-api/schema/project-config.v1.json";
/// `Project.run_server_id` of a sandbox on this server.
const LOCAL_SANDBOX: &str = "local";
const PLUGIN_ID: &str = "plugin:";
/// The most repos one `CreateContextItems` takes.
const REPOS_PER_ADD: usize = 50;

/// Call it after every service is registered.
pub fn register(registry: &mut Registry, context: &ServiceContext) {
    let calls = Calls { own: registry.clone(), node: context.node.clone() };
    let of = calls.clone();
    registry.register_unary("coc.v1.ProjectService/ExportProject", move |request| {
        export(of.clone(), request)
    });
    registry.register_unary("coc.v1.ProjectService/ImportProject", move |request| {
        // It saves in several steps: it ends even if the client goes away.
        detached(import(calls.clone(), request))
    });
}

pub(super) fn invalid(message: impl Into<String>) -> Answer {
    ConnectError::new(Code::InvalidArgument, message).into()
}

/// This server's methods, whichever process answers them.
#[derive(Clone)]
struct Calls {
    own: Registry,
    node: Upstream,
}

impl Calls {
    async fn call<Req: Message + Name, Res: Message + Name + Default>(
        &self,
        method: &str,
        request: Req,
    ) -> Result<Res, Answer> {
        let method = format!("coc.v1.{method}");
        if let Some(handler) = self.own.handler(&method) {
            match handler(Codec::Proto, encode(Codec::Proto, &request)).await {
                Answer::Message(body) => return Ok(decode(Codec::Proto, body)?),
                Answer::Decline => {}
                error => return Err(error),
            }
        }
        rpc::call(&self.node, &method, &request).await
    }

    async fn update_project(&self, project: Project, paths: &[&str]) -> Result<(), Answer> {
        let request =
            UpdateProjectRequest { project: Some(project), update_mask: Some(mask(paths)) };
        self.call::<_, UpdateProjectResponse>("ProjectService/UpdateProject", request)
            .await
            .map(drop)
    }

    async fn project(&self, id: &str) -> Result<Project, Answer> {
        let request = GetProjectRequest { id: id.to_owned() };
        let answer: GetProjectResponse = self.call("ProjectService/GetProject", request).await?;
        answer.project.ok_or_else(|| super::failed("reading the project", "no answer"))
    }

    async fn context_items(&self, project: &str) -> Result<Vec<ContextItem>, Answer> {
        let request = ListContextItemsRequest { project_id: project.to_owned() };
        let answer: ListContextItemsResponse =
            self.call("ProjectService/ListContextItems", request).await?;
        Ok(answer.items)
    }
}

fn mask(paths: &[&str]) -> FieldMask {
    FieldMask { paths: paths.iter().map(|&path| path.to_owned()).collect() }
}

pub(super) fn note(
    kind: NoteKind,
    name: impl Into<String>,
    detail: impl Into<String>,
) -> ProjectConfigNote {
    ProjectConfigNote { kind: kind.into(), name: name.into(), detail: detail.into() }
}

/// What this server has: a project, if one is asked about, and what a
/// project's settings can refer to.
struct Here {
    project: Option<Project>,
    items: Vec<ContextItem>,
    repos: Vec<Repo>,
    environments: Vec<SavedEnvironment>,
    accounts: ListAccountsResponse,
    plugins: Vec<Extension>,
    servers: Vec<RemoteServer>,
}

/// A repo or folder of the project, as the file writes it.
struct Entry {
    item: ContextItem,
    config: ProjectConfigRepo,
}

impl Here {
    async fn read(calls: &Calls, project_id: &str) -> Result<Here, Answer> {
        let (project, items) = match project_id {
            "" => (None, Vec::new()),
            id => (Some(calls.project(id).await?), calls.context_items(id).await?),
        };
        let plugins = ListExtensionsRequest {
            kinds: vec![ExtensionKind::Plugin.into()],
            project_id: project_id.to_owned(),
            ..Default::default()
        };
        let (repos, environments, accounts, plugins, servers) = tokio::try_join!(
            calls.call::<_, ListReposResponse>(
                "ProjectService/ListRepos",
                ListReposRequest::default()
            ),
            calls.call::<_, ListSavedEnvironmentsResponse>(
                "ProjectService/ListSavedEnvironments",
                ListSavedEnvironmentsRequest {}
            ),
            calls.call("SettingService/ListAccounts", ListAccountsRequest::default()),
            calls.call::<_, ListExtensionsResponse>("ExtensionService/ListExtensions", plugins),
            calls.call::<_, ListRemoteServersResponse>(
                "ServerService/ListRemoteServers",
                ListRemoteServersRequest {}
            ),
        )?;
        Ok(Here {
            project,
            items,
            repos: repos.repos,
            environments: environments.environments,
            accounts,
            plugins: plugins.extensions,
            servers: servers.servers,
        })
    }

    /// The project's repos, then its folders, each in the project's order.
    fn entries(&self) -> Vec<Entry> {
        let project = self.project.as_ref();
        let mut names: Vec<String> = Vec::new();
        let entry = |item: &ContextItem| {
            let mut config = ProjectConfigRepo {
                url: self.url_of(item).unwrap_or_default(),
                branch: item.branch.clone(),
                note: item.note.clone(),
                read_only: item.read_only,
                pinned_files: item.pinned_files.clone(),
                sandbox_setup: project.and_then(|own| own.sandbox_setup.get(&item.id)).cloned(),
                ..Default::default()
            };
            if config.url.is_empty() {
                // The file tells its folders apart by name.
                let numbered = (2..).map(|n| format!("{} ({n})", item.name));
                let mut free = std::iter::once(item.name.clone()).chain(numbered);
                config.name = free.find(|name| !names.contains(name)).unwrap_or_default();
                names.push(config.name.clone());
            }
            Entry { item: item.clone(), config }
        };
        // A folder that is no longer registered has neither a name nor a place.
        let known = self.items.iter().filter(|item| !(item.missing && item.root_path.is_empty()));
        let mut entries: Vec<Entry> = known.map(entry).collect();
        entries.sort_by_key(|entry| entry.config.url.is_empty());
        entries
    }

    /// The item's repo URL without a password; `None` for a folder. A remote
    /// that is a path on this computer is no URL.
    fn url_of(&self, item: &ContextItem) -> Option<String> {
        if !item.url.is_empty() {
            return Some(item.url.clone());
        }
        let repo = self.repos.iter().find(|repo| repo.id == item.workspace_id)?;
        let url = Some(&repo.remote_url).filter(|url| url_has_credentials(url))?;
        let url = redact_url_credentials(url).replace("***@", "");
        parse_url(&url).is_ok().then_some(url)
    }

    fn environment(&self) -> Option<&SavedEnvironment> {
        let id = &self.project.as_ref()?.saved_environment_id;
        self.environments.iter().find(|environment| environment.id == *id)
    }

    /// The accounts the project uses, by host.
    fn accounts(&self) -> Vec<ProjectConfigAccount> {
        let Some(project) = &self.project else { return Vec::new() };
        let own = self.accounts.bindings.iter().filter(|binding| {
            binding.scope() == AccountBindingScope::Project && binding.key == project.id
        });
        own.map(|binding| ProjectConfigAccount {
            host: binding.host.clone(),
            login: binding.login.clone(),
        })
        .collect()
    }

    /// The project's own plugin switches, by plugin id.
    fn plugins(&self) -> HashMap<String, bool> {
        let set = self.plugins.iter().filter_map(|plugin| {
            let on = match plugin.project_setting() {
                ExtensionSetting::On => true,
                ExtensionSetting::Off => false,
                ExtensionSetting::Unspecified => return None,
            };
            Some((plugin.id.strip_prefix(PLUGIN_ID)?.to_owned(), on))
        });
        set.collect()
    }

    /// The project's settings, and what they can't carry.
    fn config(&self, entries: &[Entry]) -> (ProjectConfig, Vec<ProjectConfigNote>) {
        let Some(project) = self.project.clone() else { return Default::default() };
        let mut notes = Vec::new();
        for entry in entries.iter().filter(|entry| entry.config.url.is_empty()) {
            notes.push(note(NoteKind::Folder, &entry.config.name, ""));
        }
        let environment = self.environment().map(environment_config);
        if let Some(environment) = &environment {
            let secrets = environment.secret_names.iter();
            notes.extend(secrets.map(|name| note(NoteKind::Secret, name, &environment.name)));
        }
        let place = match &*project.run_server_id {
            "" => None,
            LOCAL_SANDBOX => Some(Place::LocalSandbox(true)),
            id => {
                let server = self.servers.iter().find(|server| server.id == id);
                match server.filter(|server| !server.server_identity.is_empty()) {
                    Some(server) => Some(Place::Server(ProjectConfigServer {
                        name: server.label.clone(),
                        identity: server.server_identity.clone(),
                    })),
                    None => {
                        let name = server.map_or(id, |server| &server.label);
                        notes.push(note(NoteKind::Server, name, ""));
                        None
                    }
                }
            }
        };
        let mut config = ProjectConfig {
            schema: SCHEMA_URL.to_owned(),
            version: VERSION,
            name: project.name,
            icon: project.icon,
            color: project.color,
            instructions: project.instructions,
            project_chat_model: project.project_chat_model,
            thread_model: project.thread_model,
            usage_limit_auto_retry: project.usage_limit_auto_retry,
            member_chats_in_repos: project.member_chats_in_repos,
            notifications: project.notifications,
            repos: entries.iter().map(|entry| entry.config.clone()).collect(),
            environment,
            run_place: place.map(|place| ProjectConfigRunPlace { place: Some(place) }),
            accounts: self.accounts(),
            plugins: self.plugins(),
        };
        tidy(&mut config);
        (config, notes)
    }

    /// The folder here of a repo with this URL.
    fn checkout(&self, key: &str) -> Option<&str> {
        let same = |repo: &&Repo| {
            !repo.missing && parse_url(&repo.remote_url).is_ok_and(|found| found.key == key)
        };
        self.repos.iter().find(same).map(|repo| &*repo.root_path)
    }
}

fn environment_config(environment: &SavedEnvironment) -> ProjectConfigEnvironment {
    ProjectConfigEnvironment {
        name: environment.name.clone(),
        repos: environment.repos.clone(),
        variables: environment.variables.clone(),
        secret_names: environment.secret_names.clone(),
    }
}

async fn export(
    calls: Calls,
    req: ExportProjectRequest,
) -> Result<ExportProjectResponse, Answer> {
    if req.project_id.is_empty() {
        return Err(invalid("project_id is required"));
    }
    let here = Here::read(&calls, &req.project_id).await?;
    let (config, notes) = here.config(&here.entries());
    let name: String = config
        .name
        .chars()
        .map(|c| if c.is_control() || r#"\/:*?"<>|"#.contains(c) { '-' } else { c })
        .collect();
    Ok(ExportProjectResponse {
        file_name: format!("{name}.project.json"),
        json: file::write(&config),
        notes,
    })
}

// ---------------------------------------------------------------- importing

/// What an import does here.
struct Plan {
    /// The file without what this server lacks.
    config: ProjectConfig,
    notes: Vec<ProjectConfigNote>,
    /// The project's item for each of `config.repos`; `None` for a new one.
    items: Vec<Option<ContextItem>>,
    /// Where the new folders are, by name.
    folders: HashMap<String, String>,
    /// The saved environment to use; `None` with `config.environment` set
    /// makes a new one.
    environment_id: Option<String>,
    run_server_id: String,
}

async fn import(
    calls: Calls,
    req: ImportProjectRequest,
) -> Result<ImportProjectResponse, Answer> {
    let config = file::read(&req.json)?;
    let here = Here::read(&calls, &req.project_id).await?;
    let entries = here.entries();
    let (before, _) = here.config(&entries);
    let plan = plan(&here, &entries, config, req.folders)?;
    let changes = file::changes(&before, &plan.config);
    let setup_commands = file::setup_commands(&before, &plan.config);
    let project = match req.validate_only {
        true => None,
        false => Some(save(&calls, &here, &before, &plan).await?),
    };
    Ok(ImportProjectResponse { project, changes, notes: plan.notes, setup_commands })
}

/// Fits a checked file to this server.
fn plan(
    here: &Here,
    entries: &[Entry],
    mut config: ProjectConfig,
    folders: HashMap<String, String>,
) -> Result<Plan, Answer> {
    let mut notes = Vec::new();
    for (name, path) in &folders {
        if !config.repos.iter().any(|repo| repo.url.is_empty() && repo.name == *name) {
            return Err(invalid(format!("the file has no folder \"{name}\"")));
        }
        if !Path::new(path).is_absolute() || !Path::new(path).is_dir() {
            return Err(invalid(format!("{path} is not a folder on this computer")));
        }
    }

    let (mut repos, mut items) = (Vec::new(), Vec::new());
    for mut repo in std::mem::take(&mut config.repos) {
        let key = parse_url(&repo.url).ok().map(|repo| repo.key);
        let same = |entry: &&Entry| match &key {
            Some(key) => parse_url(&entry.config.url).is_ok_and(|own| own.key == *key),
            None => entry.config.url.is_empty() && entry.config.name == repo.name,
        };
        // A folder the caller places is that one, whatever the project has.
        let own = entries.iter().find(same).filter(|_| !folders.contains_key(&repo.name));
        if own.is_none() && key.is_none() && !folders.contains_key(&repo.name) {
            notes.push(note(NoteKind::Folder, &repo.name, ""));
            continue;
        }
        let root = match (own, &key) {
            (Some(own), _) => Some(&*own.item.root_path),
            (None, Some(key)) => here.checkout(key),
            (None, None) => folders.get(&repo.name).map(String::as_str),
        };
        let pinned = own.map_or(&[][..], |own| &own.config.pinned_files);
        if let Some(root) = root.filter(|root| !root.is_empty()) {
            let of = if repo.url.is_empty() { &repo.name } else { &repo.url };
            repo.pinned_files.retain(|pin| {
                let found = pinned.contains(pin) || Path::new(root).join(pin).is_file();
                if !found {
                    notes.push(note(NoteKind::PinnedFile, pin, of));
                }
                found
            });
        }
        if let Some(own) = own {
            repo.url.clone_from(&own.config.url);
        }
        items.push(own.map(|own| own.item.clone()));
        repos.push(repo);
    }
    config.repos = repos;

    let mut environment_id = None;
    if let Some(wanted) = &mut config.environment {
        // The project's own first, so that a second import changes nothing.
        let mut known = here.environment().into_iter().chain(&here.environments);
        let found = known.find(|saved| {
            let mut own = environment_config(saved);
            file::tidy_environment(&mut own);
            (&own.name, &own.repos, &own.variables)
                == (&wanted.name, &wanted.repos, &wanted.variables)
                && own.secret_names.iter().all(|name| wanted.secret_names.contains(name))
        });
        let saved = found.map_or(&[][..], |found| &found.secret_names);
        let missing = wanted.secret_names.iter().filter(|name| !saved.contains(name));
        notes.extend(missing.map(|name| note(NoteKind::Secret, name, &wanted.name)));
        wanted.secret_names.retain(|name| saved.contains(name));
        environment_id = found.map(|found| found.id.clone());
    }

    let mut run_server_id = String::new();
    match config.run_place.as_ref().and_then(|place| place.place.as_ref()) {
        Some(Place::LocalSandbox(_)) => run_server_id = LOCAL_SANDBOX.to_owned(),
        Some(Place::Server(wanted)) => {
            let same = |server: &&RemoteServer| server.server_identity == wanted.identity;
            match here.servers.iter().find(same) {
                Some(server) => run_server_id.clone_from(&server.id),
                None => {
                    notes.push(note(NoteKind::Server, &wanted.name, ""));
                    config.run_place = None;
                }
            }
        }
        None => config.run_place = None,
    }

    config.accounts.retain(|wanted| {
        let same = |account: &Account| {
            account.host.eq_ignore_ascii_case(&wanted.host)
                && account.login.eq_ignore_ascii_case(&wanted.login)
        };
        let known = here.accounts.accounts.iter().any(same);
        if !known {
            notes.push(note(NoteKind::Account, &wanted.login, &wanted.host));
        }
        known
    });

    let plugins: BTreeMap<String, bool> = std::mem::take(&mut config.plugins).into_iter().collect();
    for (id, on) in plugins {
        if here.plugins.iter().any(|plugin| plugin.id.strip_prefix(PLUGIN_ID) == Some(&*id)) {
            config.plugins.insert(id, on);
        } else {
            notes.push(note(NoteKind::Plugin, id, ""));
        }
    }
    Ok(Plan { config, notes, items, folders, environment_id, run_server_id })
}

/// Saves the plan. A new project that can't be saved whole is removed again.
async fn save(
    calls: &Calls,
    here: &Here,
    before: &ProjectConfig,
    plan: &Plan,
) -> Result<Project, Answer> {
    // First, because it can be refused before the project changes.
    let mut environment_id = plan.environment_id.clone();
    let mut made_environment = None;
    if let (None, Some(environment)) = (&environment_id, &plan.config.environment) {
        let environment = SavedEnvironment {
            name: environment.name.clone(),
            repos: environment.repos.clone(),
            variables: environment.variables.clone(),
            ..Default::default()
        };
        let request = CreateSavedEnvironmentRequest {
            environment: Some(environment),
            ..Default::default()
        };
        let made: CreateSavedEnvironmentResponse =
            calls.call("ProjectService/CreateSavedEnvironment", request).await?;
        made_environment = made.environment.map(|made| made.id);
        environment_id.clone_from(&made_environment);
    }
    let environment_id = environment_id.unwrap_or_default();
    if let Some(project) = &here.project {
        return fill(calls, here, before, plan, &project.id, environment_id).await;
    }

    let request = CreateProjectRequest { name: plan.config.name.clone(), ..Default::default() };
    let made = calls.call::<_, CreateProjectResponse>("ProjectService/CreateProject", request);
    let mut made_project = None;
    let saved = match made.await {
        Ok(made) => {
            let id = made.project.unwrap_or_default().id;
            made_project = Some(id.clone());
            fill(calls, here, before, plan, &id, environment_id).await
        }
        Err(error) => Err(error),
    };
    if saved.is_err() {
        // The caller hears of the first error; these are logged.
        if let Some(id) = made_project {
            let request = DeleteProjectRequest { id };
            let method = "ProjectService/DeleteProject";
            log_failed(method, calls.call::<_, DeleteProjectResponse>(method, request).await);
        }
        if let Some(id) = made_environment {
            let request = DeleteSavedEnvironmentRequest { id };
            let method = "ProjectService/DeleteSavedEnvironment";
            let deleted = calls.call::<_, DeleteSavedEnvironmentResponse>(method, request).await;
            log_failed(method, deleted);
        }
    }
    saved
}

fn log_failed<T>(method: &str, done: Result<T, Answer>) {
    if let Err(Answer::Error(error)) = done {
        eprintln!("[coc-server] undoing a project import: {method} failed: {}", error.message);
    }
}

/// Writes the plan's settings into the project.
async fn fill(
    calls: &Calls,
    here: &Here,
    before: &ProjectConfig,
    plan: &Plan,
    id: &str,
    saved_environment_id: String,
) -> Result<Project, Answer> {
    let config = &plan.config;
    let settings = Project {
        id: id.to_owned(),
        name: config.name.clone(),
        icon: config.icon.clone(),
        color: config.color.clone(),
        instructions: config.instructions.clone(),
        project_chat_model: config.project_chat_model.clone(),
        thread_model: config.thread_model.clone(),
        usage_limit_auto_retry: config.usage_limit_auto_retry,
        member_chats_in_repos: config.member_chats_in_repos,
        notifications: config.notifications,
        run_server_id: plan.run_server_id.clone(),
        saved_environment_id,
        ..Default::default()
    };
    let fields = [
        "name",
        "icon",
        "color",
        "instructions",
        "project_chat_model",
        "thread_model",
        "usage_limit_auto_retry",
        "member_chats_in_repos",
        "notifications",
        "run_server_id",
        "saved_environment_id",
    ];
    calls.update_project(settings, &fields).await?;

    let ids = add_repos(calls, here, plan, id).await?;
    let mut setups = HashMap::new();
    let items = calls.context_items(id).await?;
    for (repo, item_id) in config.repos.iter().zip(&ids) {
        let item = items.iter().find(|item| item.id == *item_id);
        let item = item.ok_or_else(|| super::failed("adding the repos", "one is missing"))?;
        update_item(calls, id, item, repo).await?;
        let setup = repo.sandbox_setup.clone().unwrap_or_default();
        let had = here.project.as_ref().and_then(|project| project.sandbox_setup.get(item_id));
        if had.cloned().unwrap_or_default() != setup {
            setups.insert(item_id.clone(), setup);
        }
    }
    if !setups.is_empty() {
        let project =
            Project { id: id.to_owned(), sandbox_setup: setups, ..Default::default() };
        calls.update_project(project, &["sandbox_setup"]).await?;
    }
    choose_accounts(calls, id, &before.accounts, &config.accounts).await?;
    switch_plugins(calls, id, &before.plugins, &config.plugins).await?;
    calls.project(id).await
}

/// Adds the plan's new folders and repos; the item id of each of its repos.
async fn add_repos(
    calls: &Calls,
    here: &Here,
    plan: &Plan,
    project_id: &str,
) -> Result<Vec<String>, Answer> {
    let mut ids: Vec<String> = Vec::new();
    let mut folders = Vec::new();
    for (repo, item) in plan.config.repos.iter().zip(&plan.items) {
        let mut id = item.as_ref().map(|item| item.id.clone()).unwrap_or_default();
        if let (None, Some(path)) = (item, plan.folders.get(&repo.name)) {
            let request = CreateRepoRequest {
                root_path: path.clone(),
                name: repo.name.clone(),
                ..Default::default()
            };
            let made: CreateRepoResponse =
                calls.call("ProjectService/CreateRepo", request).await?;
            id = made.repo.unwrap_or_default().id;
            // Read-only is said outright: a second writer is refused, not
            // changed to a reader.
            let read_only = Some(repo.read_only);
            folders.push(Repo { id: id.clone(), read_only, ..Default::default() });
        }
        ids.push(id);
    }
    if !folders.is_empty() {
        let own = here.project.iter().flat_map(|project| &project.repos);
        let own = own.map(|repo| Repo { id: repo.id.clone(), ..Default::default() });
        let repos = own.chain(folders).collect();
        let project = Project { id: project_id.to_owned(), repos, ..Default::default() };
        calls.update_project(project, &["repos"]).await?;
    }

    let new: Vec<&ProjectConfigRepo> =
        plan.config.repos.iter().zip(&ids).filter(|(_, id)| id.is_empty()).map(|(r, _)| r).collect();
    let mut items = Vec::new();
    for some in new.chunks(REPOS_PER_ADD) {
        let repos = some.iter().map(|repo| NewContextRepo {
            url: repo.url.clone(),
            branch: repo.branch.clone(),
            read_only: repo.read_only,
            note: repo.note.clone(),
        });
        let request =
            CreateContextItemsRequest { project_id: project_id.to_owned(), repos: repos.collect() };
        let answer: CreateContextItemsResponse =
            calls.call("ProjectService/CreateContextItems", request).await?;
        items = answer.items;
    }
    let key = |url: &str| parse_url(url).ok().map(|repo| repo.key);
    for (repo, id) in plan.config.repos.iter().zip(&mut ids).filter(|(_, id)| id.is_empty()) {
        let item = items.iter().find(|item| key(&item.url) == key(&repo.url));
        *id = item.map(|item| item.id.clone()).unwrap_or_default();
    }
    Ok(ids)
}

/// Brings one item of the project to what the file says.
async fn update_item(
    calls: &Calls,
    project_id: &str,
    item: &ContextItem,
    repo: &ProjectConfigRepo,
) -> Result<(), Answer> {
    let changed = [
        ("branch", item.branch != repo.branch),
        ("note", item.note != repo.note),
        ("read_only", item.read_only != repo.read_only),
        ("pinned_files", item.pinned_files != repo.pinned_files),
    ];
    let paths: Vec<&str> = changed.iter().filter(|(_, set)| *set).map(|(path, _)| *path).collect();
    if paths.is_empty() {
        return Ok(());
    }
    let item = ContextItem {
        id: item.id.clone(),
        branch: repo.branch.clone(),
        note: repo.note.clone(),
        read_only: repo.read_only,
        pinned_files: repo.pinned_files.clone(),
        ..Default::default()
    };
    let request = UpdateContextItemRequest {
        project_id: project_id.to_owned(),
        item: Some(item),
        update_mask: Some(mask(&paths)),
    };
    calls
        .call::<_, UpdateContextItemResponse>("ProjectService/UpdateContextItem", request)
        .await
        .map(drop)
}

async fn choose_accounts(
    calls: &Calls,
    project_id: &str,
    before: &[ProjectConfigAccount],
    after: &[ProjectConfigAccount],
) -> Result<(), Answer> {
    let key = |account: &ProjectConfigAccount| format!("accounts.bindings.{}", account.host);
    let changed = after.iter().filter(|account| !before.contains(account));
    let values: HashMap<String, Value> = changed
        .map(|account| {
            (key(account), Value { kind: Some(Kind::Text(account.login.clone())) })
        })
        .collect();
    let gone =
        before.iter().filter(|account| !after.iter().any(|other| other.host == account.host));
    let remove_keys: Vec<String> = gone.map(key).collect();
    if values.is_empty() && remove_keys.is_empty() {
        return Ok(());
    }
    let scope = SettingScope { kind: SettingScopeKind::Project.into(), id: project_id.to_owned() };
    let request = UpdateSettingsRequest { scope: Some(scope), values, remove_keys };
    calls
        .call::<_, UpdateSettingsResponse>("SettingService/UpdateSettings", request)
        .await
        .map(drop)
}

async fn switch_plugins(
    calls: &Calls,
    project_id: &str,
    before: &HashMap<String, bool>,
    after: &HashMap<String, bool>,
) -> Result<(), Answer> {
    let mut ids: Vec<&String> = before.keys().chain(after.keys()).collect();
    ids.sort();
    ids.dedup();
    for id in ids.into_iter().filter(|id| before.get(*id) != after.get(*id)) {
        let setting = match after.get(id) {
            Some(true) => ExtensionSetting::On,
            Some(false) => ExtensionSetting::Off,
            None => ExtensionSetting::Unspecified,
        };
        let extension = Extension {
            id: format!("{PLUGIN_ID}{id}"),
            project_setting: setting.into(),
            ..Default::default()
        };
        let request = UpdateExtensionRequest {
            extension: Some(extension),
            update_mask: Some(mask(&["project_setting"])),
            project_id: project_id.to_owned(),
            ..Default::default()
        };
        calls
            .call::<_, UpdateExtensionResponse>("ExtensionService/UpdateExtension", request)
            .await?;
    }
    Ok(())
}
