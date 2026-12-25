//! ExtensionService's skills and the folders they are read from
//! (`EXTENSION_KIND_SKILL`, `EXTENSION_KIND_SKILL_FOLDER`), as coc's
//! `server/skills/skill-ops.ts` answers them. Without a repo id a call is about
//! this server's Global skills.
//!
//! Node says on every call which folders and settings apply (`skill-context`,
//! coc's `server/skills/front-registration.ts`). The folders are read here
//! each time, where Node keeps a repo's list for up to a minute. Node hears of
//! every installed or deleted skill and of changed folders (`skills-changed`),
//! since its chats go by that list.
//!
//! Skill folders have no owner, like the plugin store. A repo's own settings
//! are in the chat database and the Global ones in the settings files, so the
//! changes to them are Node's while it owns those stores.

use std::collections::HashSet;
use std::fs;
use std::future::Future;
use std::io::ErrorKind;
use std::path::Path;

use coc_api::v1::{
    DeleteExtensionRequest, Extension, ExtensionKind, ExtensionSetting, GetExtensionResponse,
    InstallAction, InstallExtensionRequest, InstallExtensionResponse, InstallResult,
    ListExtensionsRequest, ListExtensionsResponse, SkillConflict, SkillFolderStatus, SkillOrigin,
    UpdateExtensionRequest, UpdateExtensionResponse,
};
use coc_base::workspace::Host;
use coc_native_core::config_file;
use coc_native_core::executors::skill_config::{
    default_onedrive_skill_dirs, effective_skill_paths, expand_home_path,
    expand_skill_folder_candidates, unified_skills, SkillPathsArgs, REPO_SKILLS_INSTALL_PATH,
};
use coc_native_core::executors::skill_sources::{global_disabled_skills, unified_layers};
use coc_native_core::forge_skills::bundled::{bundled_skills, perform_installation, Conflict};
use coc_native_core::forge_skills::installer::install_skills;
use coc_native_core::forge_skills::node_fs::{
    ensure_directory, exists, read_dir, read_text, remove_all,
};
use coc_native_core::forge_skills::node_path::{basename, dirname, is_absolute, join, resolve};
use coc_native_core::forge_skills::remote::NodeRemote;
use coc_native_core::forge_skills::resolver::resolve_skill;
use coc_native_core::forge_skills::scanner::{scan_for_skills, DiscoveredSkill};
use coc_native_core::forge_skills::source::{
    detect_source, resolve_clawhub_to_github, ParsedSource,
};
use coc_native_core::plugins::manifest::skill_directories;
use coc_native_core::plugins::spec::GLOBAL_SKILLS_PLUGIN_ID;
use coc_native_core::plugins::state::{is_enabled, read_state};
use coc_native_core::preferences::store::update_preferences;
use coc_native_core::preferences::Val;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::schedules::js_trim;
use coc_native_core::settings_files;
use coc_native_core::skills::inspect::inspect_skill;
use coc_native_core::skills::lists::{
    global_skills, workspace_skills, MemberRepo, SkillListRequest,
};
use coc_native_core::skills::{read_skill_directory, read_skill_folder, SkillEntry};
use coc_native_core::store::process_ops::update_workspace_json;
use coc_native_core::transcripts::json::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::extension_service::{not_found, setting};
use super::git_service::{invalid, items, string, text};
use super::project_service::{string_list, with_database, Known};
use super::{failed, node_query_failed, Answer, Code, ConnectError};
use crate::chat_database::ChatDatabase;
use crate::chat_skills::{Picked, Place};
use crate::rpc::{self, Upstream};
use crate::stores::Stores;

const CONTEXT_QUERY: &str = "skill-context";
const ASKING: &str = "asking Node for the skill folders";
/// Shown only in repos the EnDev tool works for.
const EN_DEV_SKILL: &str = "EnDev-xDpu";
/// The largest file of a skill that is read.
const MAX_FILE_BYTES: u64 = 1024 * 1024;

pub(super) fn is_kind(kind: i32) -> bool {
    kind == ExtensionKind::Skill as i32 || kind == ExtensionKind::SkillFolder as i32
}

/// The skill, or the folder, an extension id names.
fn parse_id(id: &str) -> Option<(ExtensionKind, &str)> {
    let (kind, key) = id.split_once(':').filter(|(_, key)| !key.is_empty())?;
    match kind {
        "skill" => Some((ExtensionKind::Skill, key)),
        "skill-folder" => Some((ExtensionKind::SkillFolder, key)),
        _ => None,
    }
}

pub(super) fn is_id(id: &str) -> bool {
    parse_id(id).is_some()
}

fn changes_auto_detect(req: &UpdateExtensionRequest) -> bool {
    req.extension.as_ref().is_none_or(|extension| extension.id.is_empty())
        && req.update_mask.as_ref().is_some_and(|mask| mask.paths == ["auto_detect"])
}

/// Whether an update is about a skill, a folder, or finding folders.
pub(super) fn is_update(req: &UpdateExtensionRequest) -> bool {
    changes_auto_detect(req) || req.extension.as_ref().is_some_and(|named| is_id(&named.id))
}

// ── What Node knows ─────────────────────────────────────────────────────────

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Context {
    data_dir: String,
    cwd: String,
    home: String,
    bundled_dir: String,
    config_file: String,
    plugins_enabled: bool,
    global_extra_folders: Vec<String>,
    auto_detect_default_folders: bool,
    /// The repo asked about.
    repo: Option<Repo>,
    /// For a chat in a sandbox that another server started: what it brought.
    sandbox_plugins: Option<SandboxPlugins>,
    /// Why Node could not get those ready.
    sandbox_plugins_error: Option<String>,
}

/// The plugins and Global skills of a sandbox, which has none of this server's.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SandboxPlugins {
    global_enabled: bool,
    global_disabled_skills: Vec<String>,
    global_skills_dir: String,
    /// Those that are on in the chat.
    plugins: Vec<SandboxPlugin>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SandboxPlugin {
    dir: String,
    has_skills: bool,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Repo {
    id: String,
    root_path: String,
    disabled_skills: Vec<String>,
    /// The extra folders the user added.
    configured: Vec<String>,
    /// Those and the ones CoC adds by itself.
    extra_folders: Vec<String>,
    en_dev_visible: bool,
    members: Vec<Member>,
    project_skills_dir: Option<String>,
    project_skills_off: Vec<String>,
    workspaces: Vec<Workspace>,
}

/// A repo of the project, whose skills the project's own workspace has too.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Member {
    workspace_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    root_path: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Workspace {
    id: String,
    root_path: String,
}

/// The folders a chat reads skills from, first to win a name first.
#[derive(Default)]
struct FoldersRead {
    /// All of them, for a provider that reads the folders itself.
    all: Vec<String>,
    project: Vec<String>,
    global: Vec<String>,
}

struct PutTogether {
    directories: Vec<String>,
    /// The skills that lost their name.
    shadowed: Value,
}

/// A skill and the folder it was read from.
struct Found {
    skill: SkillEntry,
    origin: SkillOrigin,
    /// What the list calls that folder.
    source: String,
    folder: String,
    repo_id: String,
}

/// The names turned off, by where.
struct Off {
    global: Vec<String>,
    repo: Vec<String>,
}

impl Off {
    /// `extension` with whether its skill is on.
    fn mark(&self, extension: Extension) -> Extension {
        let global = self.global.contains(&extension.name);
        let repo = self.repo.contains(&extension.name);
        let off = |off: bool| setting(off.then_some(false));
        Extension {
            enabled: !global && !repo,
            global_setting: off(global),
            repo_setting: off(repo),
            ..extension
        }
    }

    /// A name turned off that no folder has.
    fn missing(&self, name: &str) -> Extension {
        self.mark(Extension { supported: true, ..named(name) })
    }
}

fn named(name: &str) -> Extension {
    Extension {
        id: format!("skill:{name}"),
        kind: ExtensionKind::Skill as i32,
        name: name.to_owned(),
        ..Default::default()
    }
}

impl Found {
    fn global(skill: SkillEntry, folder: String) -> Self {
        let (origin, source) = (SkillOrigin::Global, "global".to_owned());
        Self { skill, origin, source, folder, repo_id: String::new() }
    }

    fn extension(&self, off: &Off) -> Extension {
        let js = |text: &Vec<u16>| String::from_utf16_lossy(text);
        let list = |texts: &Option<Vec<Vec<u16>>>| texts.iter().flatten().map(js).collect();
        let parsed = self.skill.parsed.clone().unwrap_or_default();
        off.mark(Extension {
            description: parsed.description.as_ref().map(js).unwrap_or_default(),
            version: parsed.version.as_ref().map(js).unwrap_or_default(),
            installed: true,
            supported: true,
            origin: self.origin as i32,
            origin_repo_id: self.repo_id.clone(),
            source: self.source.clone(),
            path: self.folder.clone(),
            skill_read_error: self.skill.read_error.clone().unwrap_or_default(),
            variables: list(&parsed.variables),
            output: list(&parsed.output),
            references: self.skill.references.clone(),
            scripts: self.skill.scripts.clone(),
            ..named(&self.skill.name)
        })
    }
}

/// A skill that can be installed.
fn offered(skill: &DiscoveredSkill, origin: SkillOrigin, source: &str) -> Extension {
    Extension {
        description: skill.description.clone().unwrap_or_default(),
        installed: skill.already_exists == Some(true),
        supported: true,
        origin: origin as i32,
        source: source.to_owned(),
        path: skill.path.clone(),
        ..named(&skill.name)
    }
}

/// Runs `work` on a blocking thread.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, Answer> + Send + 'static,
) -> Result<T, Answer> {
    let done = tokio::task::spawn_blocking(work).await;
    done.unwrap_or_else(|error| Err(failed("reading the skills", error)))
}

/// A name that is one folder's (no separators, not `.` or `..`).
fn check_name(name: &str) -> Result<(), Answer> {
    if name != basename(name) || name.contains(['/', '\\']) || name == "." || name == ".." {
        return Err(invalid(&format!("invalid skill name: {name}")));
    }
    Ok(())
}

impl Context {
    async fn ask(node: &Upstream, repo_id: &str) -> Result<Self, Answer> {
        Self::ask_with(node, repo_id, false).await
    }

    /// `project`: also a sandbox's own project, when the repo is one.
    async fn ask_with(node: &Upstream, repo_id: &str, project: bool) -> Result<Self, Answer> {
        let query = json!({ "repoId": repo_id, "project": project });
        let context: Self = rpc::query_as(node, CONTEXT_QUERY, &query)
            .await
            .map_err(|error| node_query_failed(ASKING, error))?;
        if !repo_id.is_empty() && context.repo.is_none() {
            return Err(not_found(format!("repo {repo_id} not found")));
        }
        Ok(context)
    }

    fn global_dir(&self) -> String {
        join(&[&self.data_dir, "skills"])
    }

    fn preferences_file(&self) -> String {
        join(&[&self.data_dir, "preferences.json"])
    }

    /// Where skills are installed.
    fn install_dir(&self) -> Result<String, Answer> {
        let Some(repo) = &self.repo else { return Ok(self.global_dir()) };
        repo_skills(&repo.root_path).map_err(|error| failed("finding the repo's skills", error))
    }

    fn off(&self) -> Off {
        let text = read_text(&self.preferences_file()).ok();
        let saved = text.and_then(|text| Val::parse(&text));
        let global = match saved.as_ref().and_then(|saved| saved.get("globalDisabledSkills")) {
            Some(Val::Arr(names)) => {
                names.iter().filter_map(Val::as_str).map(str::to_owned).collect()
            }
            _ => Vec::new(),
        };
        let repo = self.repo.as_ref().map(|repo| repo.disabled_skills.clone());
        Off { global, repo: repo.unwrap_or_default() }
    }

    fn one_drive_dirs(&self) -> Vec<String> {
        match self.auto_detect_default_folders {
            true => default_onedrive_skill_dirs(&self.home),
            false => Vec::new(),
        }
    }

    /// Every skill the repo's chats see, or those in the Global folder.
    fn installed(&self) -> Result<Vec<Found>, Answer> {
        let Some(repo) = &self.repo else {
            // The list doesn't name the folder.
            let found = global_skills(&self.data_dir).into_iter();
            return Ok(found.map(|skill| Found::global(skill, String::new())).collect());
        };
        let request = SkillListRequest {
            workspace_id: repo.id.clone(),
            root_path: repo.root_path.clone(),
            data_dir: Some(self.data_dir.clone()),
            home_dir: self.home.clone(),
            members: repo
                .members
                .iter()
                .cloned()
                .map(|Member { workspace_id, name, root_path }| MemberRepo {
                    workspace_id,
                    name,
                    root_path,
                })
                .collect(),
            extra_folders: repo.extra_folders.clone(),
            global_extra_folders: self.global_extra_folders.clone(),
            one_drive_dirs: self.one_drive_dirs(),
            workspaces: (repo.workspaces.iter().cloned()).map(|w| (w.id, w.root_path)).collect(),
        };
        let listed = workspace_skills(&Host::current(), &request)
            .map_err(|error| failed("listing the skills", error.0))?;
        let found = listed.into_iter().map(|listed| Found {
            origin: match listed.source {
                "repo" => SkillOrigin::Repo,
                "repo-group-member" => SkillOrigin::ProjectRepo,
                "global-extra-folder" => SkillOrigin::GlobalExtraFolder,
                "linked-repo" => SkillOrigin::LinkedRepo,
                "extra-folder" => SkillOrigin::ExtraFolder,
                _ => SkillOrigin::Global,
            },
            source: listed.folder_label.unwrap_or_else(|| listed.source.to_owned()),
            folder: listed.folder_path,
            repo_id: listed.source_repo_id.unwrap_or_default(),
            skill: listed.skill,
        });
        Ok(found.collect())
    }

    /// [`Self::installed`] without what the repo has no use for.
    fn visible(&self) -> Result<Vec<Found>, Answer> {
        let mut found = self.installed()?;
        if self.repo.as_ref().is_some_and(|repo| !repo.en_dev_visible) {
            found.retain(|found| found.skill.name != EN_DEV_SKILL);
        }
        Ok(found)
    }

    /// The folders a chat in `folder` reads skills from, that exist: those of
    /// `resolveSkillConfig` in coc's `skill-config-resolver.ts`.
    fn folders_read(&self, folder: &str) -> FoldersRead {
        let existing = |mut dirs: Vec<String>| {
            dirs.retain(|dir| exists(dir));
            dirs
        };
        let read = self.folders_named(folder);
        FoldersRead {
            all: existing(read.all),
            project: existing(read.project),
            global: existing(read.global),
        }
    }

    /// [`Self::folders_read`], whether they exist or not.
    fn folders_named(&self, folder: &str) -> FoldersRead {
        let host = Host::current();
        let mut read = FoldersRead::default();
        let mut extra = Vec::new();
        let roots = self.repo.iter().flat_map(|repo| &repo.members);
        let roots = roots.map(|member| &*member.root_path).chain([folder]);
        let roots = roots.filter(|root| !root.is_empty());
        read.project = roots.filter_map(|root| repo_skills(root).ok()).collect();
        if let Some(repo) = &self.repo {
            // A project's chat in one of its repos has the project's skills too.
            if is_group_id(&repo.id) && !repo.root_path.is_empty() && repo.root_path != folder {
                read.project.extend(repo_skills(&repo.root_path).ok());
            }
            read.project.extend(repo.project_skills_dir.clone());
            for path in &repo.extra_folders {
                let path = match stands_alone(&host, path) {
                    true => host.resolve_path_for_host_filesystem(path, &[]),
                    false if folder.is_empty() => continue,
                    false => host.resolve_path_for_host_filesystem(folder, &[path]),
                };
                extra.extend(path.iter().flat_map(|path| expand_skill_folder_candidates(path)));
            }
        }
        let (global, last) = match &self.sandbox_plugins {
            Some(sandbox) => (vec![sandbox.global_skills_dir.clone()], Vec::new()),
            None => (self.chosen_dirs(), self.default_dirs()),
        };
        read.all = [&read.project, &global, &extra, &last].into_iter().flatten().cloned().collect();
        read.project.extend(extra);
        read.global = global;
        read.global.extend(last);
        read
    }

    /// The Global folder and those the user added to it.
    fn chosen_dirs(&self) -> Vec<String> {
        let host = Host::current();
        let mut dirs = vec![self.global_dir()];
        for folder in &self.global_extra_folders {
            let folder = expand_home_path(folder, &self.home);
            if js_trim(&folder).is_empty() || !stands_alone(&host, &folder) {
                continue;
            }
            // One that isn't on this computer is skipped.
            if let Ok(folder) = host.resolve_path_for_host_filesystem(&folder, &[]) {
                dirs.extend(expand_skill_folder_candidates(&folder));
            }
        }
        dirs
    }

    /// The folders CoC finds by itself, which come after every other.
    fn default_dirs(&self) -> Vec<String> {
        let mut dirs = self.one_drive_dirs();
        dirs.push(self.bundled_dir.clone());
        dirs
    }

    /// The skills of every Global folder.
    fn global_sources(&self) -> Result<Vec<Found>, Answer> {
        let mut names = HashSet::new();
        let mut all = Vec::new();
        let dirs = self.chosen_dirs().into_iter().chain(self.default_dirs());
        for dir in dirs.filter(|dir| exists(dir)) {
            // A folder can be a skill itself.
            let own = inspect_skill(&dirname(&dir), &basename(&dir));
            let folder = if own.is_some() { dirname(&dir) } else { dir.clone() };
            let skills = match own {
                Some(skill) => vec![skill],
                None => {
                    let entries =
                        read_dir(&dir).map_err(|error| failed(&format!("reading {dir}"), error))?;
                    let entries = entries.iter().filter(|entry| entry.is_dir);
                    entries.filter_map(|entry| inspect_skill(&dir, &entry.name)).collect()
                }
            };
            let (origin, source) = if dir == self.global_dir() {
                (SkillOrigin::Global, "global")
            } else if dir == self.bundled_dir {
                (SkillOrigin::Bundled, "bundled")
            } else {
                (SkillOrigin::GlobalExtraFolder, "global-extra-folder")
            };
            for skill in skills {
                if names.insert(skill.name.clone()) {
                    all.push(Found {
                        skill,
                        origin,
                        source: source.to_owned(),
                        folder: folder.clone(),
                        repo_id: String::new(),
                    });
                }
            }
        }
        Ok(all)
    }

    /// The folders skills are read from, in search order.
    fn folders(&self) -> Vec<Value> {
        let strings = |folders: &[String]| folders.iter().map(|f| json!(f)).collect::<Vec<_>>();
        let repo = self.repo.as_ref();
        let members = repo.map_or(&[][..], |repo| &repo.members);
        let members: Vec<_> = members.iter().map(|member| json!(member)).collect();
        effective_skill_paths(&SkillPathsArgs {
            data_dir: Some(&self.data_dir),
            homedir: &self.home,
            repo_group_members: &members,
            workspace_root_path: repo.map(|repo| &*repo.root_path),
            extra_skill_folders: repo.map(|repo| strings(&repo.extra_folders)).as_deref(),
            global_extra_folders: Some(&strings(&self.global_extra_folders)),
            auto_detect_default_folders: self.auto_detect_default_folders,
            bundled_dir: Some(&self.bundled_dir),
        })
    }

    fn list(&self, available: bool, all_sources: bool) -> Result<Vec<Extension>, Answer> {
        let found = match self.repo.is_none() && all_sources {
            true => self.global_sources()?,
            false => self.visible()?,
        };
        let off = self.off();
        let mut listed: Vec<_> = found.iter().map(|found| found.extension(&off)).collect();
        let mut names: HashSet<_> = found.into_iter().map(|found| found.skill.name).collect();
        let bundled = match available {
            true => bundled_skills(&self.bundled_dir, &self.install_dir()?),
            false => Vec::new(),
        };
        let bundled = bundled.iter().filter(|skill| !names.contains(&skill.name));
        let bundled: Vec<_> =
            bundled.map(|skill| offered(skill, SkillOrigin::Bundled, "bundled")).collect();
        // So that they can be turned on again.
        for name in off.global.iter().chain(&off.repo) {
            if names.insert(name.clone()) {
                listed.push(off.missing(name));
            }
        }
        listed.extend(bundled);
        Ok(listed)
    }

    /// The skills that lose their name to another one in the repo's chats.
    fn conflicts(&self, repo: &Repo) -> Result<Vec<SkillConflict>, Answer> {
        let place = Place {
            repo_id: repo.id.clone(),
            folder: repo.root_path.clone(),
            chat_id: String::new(),
        };
        let found = self.put_together(&place, &self.disabled())?;
        let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
        let shadowed = found.shadowed.as_array().into_iter().flatten().map(|skill| SkillConflict {
            name: text(&skill["name"]),
            source: text(&skill["source"]),
            shadowed_by: text(&skill["shadowedBy"]["source"]),
        });
        Ok(shadowed.collect())
    }

    /// The names that are off in the repo's chats, each once.
    fn disabled(&self) -> Vec<String> {
        let off = self.off();
        let global = match &self.sandbox_plugins {
            Some(sandbox) => &sandbox.global_disabled_skills,
            None => &off.global,
        };
        let project = self.repo.iter().flat_map(|repo| &repo.project_skills_off);
        let mut names = HashSet::new();
        let all = off.repo.iter().chain(global).chain(project);
        all.filter(|name| names.insert(*name)).cloned().collect()
    }

    /// The plugins that are on in a chat as (folder, has skills), and whether
    /// its Global skills are.
    fn plugins(&self, place: &Place) -> (Vec<(String, bool)>, bool) {
        if let Some(sandbox) = &self.sandbox_plugins {
            let plugins = sandbox.plugins.iter();
            let plugins = plugins.map(|plugin| (plugin.dir.clone(), plugin.has_skills));
            return (plugins.collect(), sandbox.global_enabled);
        }
        let state = read_state(&join(&[&self.data_dir, "plugins"]));
        let enablement = state.get("enablement").unwrap_or(&Json::Null);
        let on = |id: &str| is_enabled(enablement, id, Some(&place.repo_id), Some(&place.chat_id));
        let plugins = items(&state, "plugins").iter().filter(|plugin| on(text(plugin, "id")));
        let plugins = plugins.map(|plugin| {
            let components = plugin.get("manifest").and_then(|m| m.get("components"));
            (string(plugin, "dir"), components.is_some_and(|c| !items(c, "skills").is_empty()))
        });
        (plugins.collect(), on(GLOBAL_SKILLS_PLUGIN_ID))
    }

    /// One folder with the skills of the chat that are on, each name once: the
    /// repo's before a plugin's before a Global one.
    fn put_together(&self, place: &Place, disabled: &[String]) -> Result<PutTogether, Answer> {
        let read = self.folders_read(&place.folder);
        let (plugins, global_on) = self.plugins(place);
        let plugin_dirs = skill_directories(&plugins);
        let layers = unified_layers(&read.project, &plugin_dirs, &read.global, global_on);
        let found = unified_skills(
            &self.data_dir,
            &read.project,
            &layers.plugin_dirs,
            &layers.global_dirs,
            disabled,
        );
        let found = found.map_err(|error| failed("resolving the skills", error))?;
        // Without any skill there is no such folder.
        let directories = found.staged.map_or(layers.unified_dirs, |folder| vec![folder]);
        Ok(PutTogether { directories, shadowed: found.shadowed })
    }

    /// The file of the skill `name` for a chat in the repo's own folder `root`,
    /// from the first folder that has one: the `strict` rules of
    /// `resolveSkillConfig` and those of coc's
    /// `server/messaging/teams-reaction-dispatcher.ts`. Where a chat goes on
    /// without a folder or a setting that can't be read, this fails.
    fn find_strictly(&self, root: &str, name: &str) -> Result<String, String> {
        let repo = self.repo.as_ref().filter(|repo| repo.root_path == root);
        let repo = repo.ok_or("Skill execution workspace is unavailable or changed.")?;
        if is_group_id(&repo.id) && file::read(&self.data_dir, &repo.id, true).is_none() {
            return Err("Project membership is unavailable.".into());
        }
        let global = match fs::read_to_string(self.preferences_file()) {
            Ok(saved) => {
                let saved = serde_json::from_str(&saved).map_err(|error| error.to_string())?;
                global_disabled_skills(&saved, true)?
            }
            Err(error) if error.kind() == ErrorKind::NotFound => Vec::new(),
            Err(error) => return Err(error.to_string()),
        };
        let off = repo.disabled_skills.iter().chain(&repo.project_skills_off);
        if off.into_iter().any(|off| off == name) || global.iter().any(|off| off == name) {
            return Err("Teams reaction dispatcher skill is disabled.".into());
        }
        // All of them have to be readable, also those after the skill's.
        let mut dirs = Vec::new();
        for dir in self.folders_named(root).all {
            match fs::metadata(&dir) {
                Ok(found) if found.is_dir() => dirs.push(dir),
                Ok(_) => return Err("Skill source is not a directory.".into()),
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(error) => return Err(format!("{dir}: {error}")),
            }
        }
        for dir in dirs {
            match fs::metadata(join(&[&dir, name])) {
                Ok(_) => {}
                Err(error) if error.kind() == ErrorKind::NotFound => continue,
                Err(error) => return Err(format!("{dir}: {error}")),
            }
            let found = resolve_skill(&self.cwd, name, root, Some(&dir));
            return found.map(|found| found.resolved_path).map_err(|error| error.message);
        }
        Err("Teams reaction dispatcher skill is unavailable.".into())
    }

    fn pick(&self, place: &Place) -> Result<Picked, Answer> {
        if let Some(error) = &self.sandbox_plugins_error {
            return Err(ConnectError::new(Code::Internal, error.clone()).into());
        }
        let disabled_skills = self.disabled();
        let skill_directories = match (self.plugins_enabled, &self.sandbox_plugins) {
            (true, _) => self.put_together(place, &disabled_skills)?.directories,
            (false, None) => self.folders_read(&place.folder).all,
            (false, Some(_)) => {
                let message = "Remote sandbox plugins require plugins.enabled on this server";
                return Err(ConnectError::new(Code::Internal, message).into());
            }
        };
        Ok(Picked { skill_directories, disabled_skills })
    }

    /// One skill with its body, from the folder it is read from.
    fn detail(&self, name: &str, file: &str) -> Result<GetExtensionResponse, Answer> {
        check_name(name)?;
        let missing = || not_found(format!("skill {name} not found"));
        let (found, relative) = match &self.repo {
            Some(_) => {
                let found = self.installed()?.into_iter().find(|found| found.skill.name == name);
                let found = found.ok_or_else(missing)?;
                let folder = match found.origin {
                    SkillOrigin::Repo => REPO_SKILLS_INSTALL_PATH,
                    _ => &found.folder,
                };
                let relative = join(&[folder, name]);
                (found, relative)
            }
            None => {
                let known = self.global_sources()?.into_iter().find(|f| f.skill.name == name);
                let mut found = known
                    .unwrap_or_else(|| Found::global(SkillEntry::default(), self.global_dir()));
                let dir = join(&[&found.folder, name]);
                found.skill = read_skill_directory(dir.as_ref(), name).ok_or_else(missing)?;
                (found, String::new())
            }
        };
        let (content, size) = match file {
            "" => Default::default(),
            file => self.read_file(&join(&[&found.folder, name]), file)?,
        };
        let body = found.skill.parsed.as_ref().and_then(|parsed| parsed.prompt_body.as_ref());
        let extension = Extension {
            body: body.map(|body| String::from_utf16_lossy(body)).unwrap_or_default(),
            relative_path: relative,
            ..found.extension(&self.off())
        };
        Ok(GetExtensionResponse {
            extension: Some(extension),
            file_content: content,
            file_size: size,
        })
    }

    /// A file in the skill's folder `dir`.
    fn read_file(&self, dir: &str, file: &str) -> Result<(String, i64), Answer> {
        let path = resolve(&self.cwd, &[dir, file]);
        if !Host::current().is_within_directory(&path, dir) {
            return Err(invalid("the file must be inside the skill folder"));
        }
        let read = |error| failed("reading the skill's file", error);
        if !exists(&path) {
            return Err(not_found(format!("file {file} not found")));
        }
        let info = std::fs::metadata(&path).map_err(read)?;
        if !info.is_file() {
            return Err(invalid(&format!("{file} is not a file")));
        }
        if info.len() > MAX_FILE_BYTES {
            return Err(invalid("file too large (max 1 MiB)"));
        }
        Ok((read_text(&path).map_err(read)?, info.len() as i64))
    }

    fn folder(&self, key: &str) -> Option<Extension> {
        let folders = self.folders();
        let found = folders.iter().find(|f| f["path"] == key || f["configured"] == key);
        found.map(folder_extension)
    }

    fn install(&self, source: &str, req: &InstallExtensionRequest) -> Result<Installed, Answer> {
        let dir = self.install_dir()?;
        let (origin, label) = match &self.repo {
            Some(_) => (SkillOrigin::Repo, "repo"),
            None => (SkillOrigin::Global, "global"),
        };
        let from = match source {
            "bundled" => None,
            source => Some(self.parse_source(source)?),
        };
        let mut found = match &from {
            None => bundled_skills(&self.bundled_dir, &dir),
            Some(from) => scan_for_skills(from, &dir, &NodeRemote).map_err(|error| {
                invalid(if error.is_empty() { "found no skills" } else { &error })
            })?,
        };
        found.retain(|skill| req.names.is_empty() || req.names.contains(&skill.name));
        if req.dry_run {
            let extensions = found.iter().map(|skill| offered(skill, origin, source)).collect();
            return Ok(Installed { extensions, ..Default::default() });
        }
        if found.is_empty() {
            return Ok(Installed::default());
        }
        ensure_directory(&dir).map_err(|error| failed("making the skills folder", error))?;
        let result = match &from {
            None => perform_installation(&found, &dir, Conflict::Ask(req.replace)),
            Some(from) => install_skills(&found, from, &dir, req.replace, &NodeRemote),
        };
        let mut done = HashSet::new();
        let results = result.details.into_iter().map(|detail| {
            let action = match detail.action {
                "installed" => InstallAction::Installed,
                "replaced" => InstallAction::Replaced,
                "skipped" => InstallAction::Skipped,
                _ => InstallAction::Failed,
            };
            if matches!(action, InstallAction::Installed | InstallAction::Replaced) {
                done.insert(detail.name.clone());
            }
            let reason = detail.reason.unwrap_or_default();
            InstallResult { name: detail.name, action: action as i32, reason }
        });
        let results = results.collect();
        let off = self.off();
        let installed = read_skill_folder(Path::new(&dir)).into_iter();
        let extensions = installed.filter(|skill| done.contains(&skill.name)).map(|skill| {
            let (source, folder) = (label.to_owned(), dir.clone());
            Found { skill, origin, source, folder, repo_id: String::new() }.extension(&off)
        });
        Ok(Installed { extensions: extensions.collect(), results, changed: true })
    }

    /// What `source` names; a ClawHub page names a GitHub repository.
    fn parse_source(&self, source: &str) -> Result<ParsedSource, Answer> {
        let root = self.repo.as_ref().map_or(&self.data_dir, |repo| &repo.root_path);
        let parsed = detect_source(source, Some(root), &self.cwd, &self.home);
        let parsed = parsed.map_err(|error| invalid(&error))?;
        match &*parsed.kind {
            "clawhub" => {
                resolve_clawhub_to_github(&parsed, &NodeRemote).map_err(|error| invalid(&error))
            }
            _ => Ok(parsed),
        }
    }

    fn delete(&self, name: &str) -> Result<(), Answer> {
        let dir = self.install_dir()?;
        check_name(name)?;
        let skill = join(&[&dir, name]);
        if !exists(&join(&[&skill, "SKILL.md"])) {
            return Err(not_found(format!("skill {name} is not installed here")));
        }
        remove_all(&skill).map_err(|error| failed("deleting the skill", error))
    }
}

/// A repo's own skills folder.
fn repo_skills(root: &str) -> Result<String, String> {
    let host = Host::current();
    host.resolve_path_for_host_filesystem(root, &[REPO_SKILLS_INSTALL_PATH]).map_err(|e| e.0)
}

/// Whether a folder needs no repo to be found.
pub(crate) fn stands_alone(host: &Host, folder: &str) -> bool {
    use coc_base::workspace::ExecutionContext::Wsl;
    is_absolute(folder) || matches!(host.resolve_context(Some(folder)), Wsl { .. })
}

/// A row of [`effective_skill_paths`].
fn folder_extension(folder: &Value) -> Extension {
    let text = |key: &str| folder[key].as_str().unwrap_or_default().to_owned();
    let path = text("path");
    let configured = folder["configured"].as_str();
    let source = configured.unwrap_or(&path).to_owned();
    let name = basename(&path);
    let status = match &*text("status") {
        "available" => SkillFolderStatus::Available,
        "no-skills" => SkillFolderStatus::NoSkills,
        "missing" => SkillFolderStatus::Missing,
        _ => SkillFolderStatus::Skipped,
    };
    let origin = match &*text("source") {
        "repo" => SkillOrigin::Repo,
        "repo-group-member" => SkillOrigin::ProjectRepo,
        "managed-global" => SkillOrigin::Global,
        "auto-detected" => SkillOrigin::AutoDetected,
        "configured" => SkillOrigin::GlobalExtraFolder,
        "repo-extra" => SkillOrigin::ExtraFolder,
        _ => SkillOrigin::Bundled,
    };
    Extension {
        id: format!("skill-folder:{source}"),
        kind: ExtensionKind::SkillFolder as i32,
        name: if name.is_empty() { path.clone() } else { name },
        installed: true,
        supported: status != SkillFolderStatus::Skipped,
        origin: origin as i32,
        global: folder["scope"] == "global",
        folder_status: status as i32,
        skill_count: folder["skillCount"].as_i64().unwrap_or_default() as i32,
        note: text("note"),
        configured: configured.unwrap_or_default().to_owned(),
        origin_repo_id: text("sourceRepoId"),
        origin_repo_name: text("sourceRepoName"),
        source,
        path,
        ..Default::default()
    }
}

// ── Reads ───────────────────────────────────────────────────────────────────

/// Adds the skills and folders `req` asks for to `answer`.
pub(super) async fn list(
    node: &Upstream,
    req: &ListExtensionsRequest,
    answer: &mut ListExtensionsResponse,
) -> Result<(), Answer> {
    let context = Context::ask_with(node, &req.repo_id, req.skill_conflicts).await?;
    let has = |kind: ExtensionKind| req.kinds.contains(&(kind as i32));
    let (skills, folders) = (has(ExtensionKind::Skill), has(ExtensionKind::SkillFolder));
    let (available, all_sources) = (req.available, req.global_skill_sources);
    let conflicts = req.skill_conflicts && context.plugins_enabled;
    answer.auto_detect = context.auto_detect_default_folders;
    let (extensions, conflicts) = blocking(move || {
        let mut extensions = Vec::new();
        if skills {
            extensions = context.list(available, all_sources && context.plugins_enabled)?;
        }
        if folders {
            extensions.extend(context.folders().iter().map(folder_extension));
        }
        let conflicts = match context.repo.as_ref().filter(|_| conflicts) {
            Some(repo) => context.conflicts(repo)?,
            None => Vec::new(),
        };
        Ok((extensions, conflicts))
    })
    .await?;
    answer.extensions.extend(extensions);
    answer.skill_conflicts = conflicts;
    Ok(())
}

/// The skills the agent of a chat gets.
pub async fn for_chat(node: &Upstream, place: Place) -> Result<Picked, Answer> {
    let query = json!({ "repoId": place.repo_id, "project": true, "chatId": place.chat_id });
    // A sandbox's plugins may have to be downloaded first.
    let context = rpc::slow_query(node, CONTEXT_QUERY, &query).await;
    let context = context.map_err(|error| node_query_failed(ASKING, error))?;
    let context: Context =
        serde_json::from_value(context).map_err(|error| failed(ASKING, error))?;
    blocking(move || context.pick(&place)).await
}

/// The file of the skill `name` for a chat of `repo_id` in its folder `root`.
/// Fails when any setting or folder it depends on can't be read.
pub async fn find_strictly(
    node: &Upstream,
    repo_id: &str,
    root: String,
    name: String,
) -> Result<String, String> {
    let query = json!({ "repoId": repo_id, "project": true });
    let context: Context =
        rpc::query_as(node, CONTEXT_QUERY, &query).await.map_err(|error| error.to_string())?;
    let found = tokio::task::spawn_blocking(move || context.find_strictly(&root, &name)).await;
    found.map_err(|error| error.to_string())?
}

/// The skills of a repo, or the Global ones without its id, and the names turned off.
pub(super) async fn installed(node: &Upstream, repo_id: &str) -> Result<Vec<Extension>, Answer> {
    let context = Context::ask(node, repo_id).await?;
    blocking(move || context.list(false, false)).await
}

pub(super) async fn get(
    node: &Upstream,
    repo_id: &str,
    name: &str,
    file: &str,
) -> Result<GetExtensionResponse, Answer> {
    let context = Context::ask(node, repo_id).await?;
    let (name, file) = (name.to_owned(), file.to_owned());
    blocking(move || context.detail(&name, &file)).await
}

pub(super) async fn get_folder(
    node: &Upstream,
    repo_id: &str,
    key: &str,
) -> Result<Extension, Answer> {
    let context = Context::ask(node, repo_id).await?;
    let of = key.to_owned();
    let found = blocking(move || Ok(context.folder(&of))).await?;
    found.ok_or_else(|| not_found(format!("skill folder {key} not found")))
}

// ── Changes ─────────────────────────────────────────────────────────────────

#[derive(Default)]
struct Installed {
    extensions: Vec<Extension>,
    results: Vec<InstallResult>,
    changed: bool,
}

#[derive(Clone)]
pub(super) struct Skills {
    node: Upstream,
    /// Holds the repos' own settings; `None` while Node owns it.
    chats: Option<ChatDatabase>,
    /// Whether this process writes the settings files.
    settings: bool,
}

/// Runs a change on its own task: a client that goes away must not leave it
/// half done, or Node without word of it.
async fn to_the_end<T: Send + 'static>(
    change: impl Future<Output = Result<T, Answer>> + Send + 'static,
) -> Result<T, Answer> {
    let done = tokio::spawn(change).await;
    done.unwrap_or_else(|error| Err(failed("changing the skills", error)))
}

impl Skills {
    pub(super) fn new(node: &Upstream, stores: &Stores) -> Self {
        Self { node: node.clone(), chats: stores.chats.clone(), settings: stores.settings.is_some() }
    }

    /// Whether this process writes the settings of a repo, or without one the
    /// Global ones.
    fn check_owner(&self, repo_id: &str) -> Result<(), Answer> {
        let ours = if repo_id.is_empty() { self.settings } else { self.chats.is_some() };
        if ours {
            Ok(())
        } else {
            Err(Answer::Decline)
        }
    }

    async fn changed(&self) {
        rpc::send_event(&self.node, "skills-changed", &json!({})).await;
    }

    pub(super) async fn install(
        self,
        req: InstallExtensionRequest,
    ) -> Result<InstallExtensionResponse, Answer> {
        let source = js_trim(&req.source).to_owned();
        if source.is_empty() {
            return Err(invalid("source is required"));
        }
        if req.kind == ExtensionKind::SkillFolder as i32 {
            self.check_owner(&req.repo_id)?;
            let extension = to_the_end(self.add_folder(req.repo_id, source)).await?;
            let extension = Some(extension);
            return Ok(InstallExtensionResponse { extension, ..Default::default() });
        }
        to_the_end(async move {
            let context = Context::ask(&self.node, &req.repo_id).await?;
            let done = blocking(move || context.install(&source, &req)).await?;
            if done.changed {
                self.changed().await;
            }
            let Installed { extensions, results, .. } = done;
            Ok(InstallExtensionResponse { extensions, results, ..Default::default() })
        })
        .await
    }

    pub(super) async fn delete(self, req: DeleteExtensionRequest) -> Result<(), Answer> {
        let Some((kind, key)) = parse_id(&req.id) else { return Err(Answer::Decline) };
        let key = key.to_owned();
        if kind == ExtensionKind::SkillFolder {
            self.check_owner(&req.repo_id)?;
            return to_the_end(self.remove_folder(req.repo_id, key)).await;
        }
        to_the_end(async move {
            let context = Context::ask(&self.node, &req.repo_id).await?;
            blocking(move || context.delete(&key)).await?;
            self.changed().await;
            Ok(())
        })
        .await
    }

    pub(super) async fn update(
        self,
        req: UpdateExtensionRequest,
    ) -> Result<UpdateExtensionResponse, Answer> {
        let detect = changes_auto_detect(&req);
        let paths = req.update_mask.unwrap_or_default().paths;
        let extension = req.extension.unwrap_or_default();
        if detect {
            if extension.auto_detect == ExtensionSetting::Unspecified as i32 {
                return Err(invalid("auto_detect must be ON or OFF"));
            }
            self.check_owner("")?;
            let on = extension.auto_detect == ExtensionSetting::On as i32;
            let change = move |skills: &mut Js| skills.set("autoDetectDefaultFolders", on.into());
            to_the_end(async move { self.change_config(change).await }).await?;
            return Ok(UpdateExtensionResponse::default());
        }
        let Some((ExtensionKind::Skill, name)) = parse_id(&extension.id) else {
            let message = "a skill folder has nothing to update; delete it and add another";
            return Err(invalid(message));
        };
        if paths.is_empty() {
            return Err(invalid("update_mask is required"));
        }
        let has = |path: &str| paths.iter().any(|named| named == path);
        let (global, repo) = (has("global_setting"), has("repo_setting"));
        if let Some(path) =
            paths.iter().find(|p| !["global_setting", "repo_setting"].contains(&&***p))
        {
            return Err(invalid(&format!("cannot update {path} of a skill")));
        }
        if repo && req.repo_id.is_empty() {
            return Err(invalid("repo_id is required for repo_setting"));
        }
        // Both, before anything is written.
        if global {
            self.check_owner("")?;
        }
        if repo {
            self.check_owner(&req.repo_id)?;
        }
        let (name, repo_id) = (name.to_owned(), req.repo_id);
        let off = |setting: i32| setting == ExtensionSetting::Off as i32;
        let (global_off, repo_off) = (off(extension.global_setting), off(extension.repo_setting));
        let updated = to_the_end(async move {
            let mut updated = None;
            if global {
                updated = Some(self.set_off("", &name, global_off).await?);
            }
            if repo {
                updated = Some(self.set_off(&repo_id, &name, repo_off).await?);
            } else if !repo_id.is_empty() {
                updated = get(&self.node, &repo_id, &name, "").await?.extension;
            }
            Ok(updated)
        });
        let extension = updated.await?.map(|updated| Extension {
            body: String::new(),
            relative_path: String::new(),
            ..updated
        });
        Ok(UpdateExtensionResponse { extension })
    }

    /// Turns a skill off or on again, for a repo or everywhere. It need not be
    /// installed.
    async fn set_off(&self, repo_id: &str, name: &str, off: bool) -> Result<Extension, Answer> {
        let context = Context::ask(&self.node, repo_id).await?;
        check_name(name)?;
        let of = name.to_owned();
        if repo_id.is_empty() {
            blocking(move || {
                let saved = update_preferences(&context.preferences_file(), |preferences| {
                    let mut names = match preferences.get("globalDisabledSkills") {
                        Some(Val::Arr(names)) => names.clone(),
                        _ => Vec::new(),
                    };
                    names.retain(|name| name.as_str() != Some(&of));
                    if off {
                        names.push(Val::Str(of));
                    }
                    preferences.set("globalDisabledSkills", Val::Arr(names));
                });
                saved.map_err(|error| failed("saving the skill settings", error))
            })
            .await?;
        } else {
            self.change_repo(repo_id, "disabledSkills", move |names| {
                names.retain(|name| *name != of);
                if off {
                    names.push(of);
                }
            })
            .await?;
        }
        let context = Context::ask(&self.node, repo_id).await?;
        let name = name.to_owned();
        blocking(move || {
            let state = context.off();
            let found = context.visible()?.into_iter().find(|found| found.skill.name == name);
            Ok(found.map_or_else(|| state.missing(&name), |found| found.extension(&state)))
        })
        .await
    }

    /// Changes a list of names or folders in a repo's record.
    async fn change_repo(
        &self,
        repo_id: &str,
        key: &'static str,
        change: impl FnOnce(&mut Vec<String>) + Send + 'static,
    ) -> Result<(), Answer> {
        let chats = self.chats.as_ref().ok_or(Answer::Decline)?;
        let id = repo_id.to_owned();
        with_database(chats, move |database, data_dir| {
            let missing = || not_found(format!("repo {id} not found"));
            let save = |error| failed("saving the repo's skill settings", error);
            // One step with the read, so that no change undoes another.
            let saved = database.transaction_with(|| {
                let known = Known::read(database, data_dir)?;
                let mut list = string_list(known.get(&id).ok_or_else(missing)?, key);
                change(&mut list);
                let list = Js::Arr(list.into_iter().map(Js::Str).collect());
                let updates = Js::obj(vec![(key, list)]).stringify().unwrap_or_default();
                update_workspace_json(database, &id, &updates, &[key.to_owned()])
                    .map_err(save)?
                    .ok_or_else(missing)
            });
            saved.map_err(save)??;
            Ok(())
        })
        .await
    }

    /// Changes the `skills` section of config.yaml. A file that is invalid is
    /// written anew.
    async fn change_config(
        &self,
        change: impl FnOnce(&mut Js) + Send + 'static,
    ) -> Result<(), Answer> {
        let file = Context::ask(&self.node, "").await?.config_file;
        blocking(move || {
            let saved = settings_files::change(&file, |text| {
                let parsed = text.and_then(|text| config_file::parse(text, &file).ok());
                let mut config = parsed.and_then(|p| p.config).unwrap_or(Js::Obj(Vec::new()));
                let mut skills = Js::Obj(config.prop("skills").spread_entries());
                change(&mut skills);
                config.set("skills", skills);
                config_file::dump(&config)
            });
            saved.map_err(|error| failed("saving config.yaml", error))
        })
        .await?;
        self.changed().await;
        Ok(())
    }

    /// Changes the extra folders of a repo, or the Global ones.
    async fn change_folders(
        &self,
        repo_id: &str,
        change: impl FnOnce(&mut Vec<String>) + Send + 'static,
    ) -> Result<(), Answer> {
        if repo_id.is_empty() {
            let key = "globalExtraFolders";
            let change = move |skills: &mut Js| {
                let mut folders = string_list(skills, key);
                change(&mut folders);
                skills.set(key, Js::Arr(folders.into_iter().map(Js::Str).collect()));
            };
            return self.change_config(change).await;
        }
        self.change_repo(repo_id, "extraSkillFolders", change).await?;
        self.changed().await;
        Ok(())
    }

    async fn add_folder(self, repo_id: String, folder: String) -> Result<Extension, Answer> {
        let context = Context::ask(&self.node, &repo_id).await?;
        let of = folder.clone();
        if context.repo.is_some() || !context.global_extra_folders.contains(&folder) {
            let add = move |folders: &mut Vec<String>| {
                if !folders.contains(&of) {
                    folders.push(of);
                }
            };
            self.change_folders(&repo_id, add).await?;
        }
        let context = Context::ask(&self.node, &repo_id).await?;
        let of = folder.clone();
        let added = blocking(move || {
            let folders = context.folders();
            Ok(folders.iter().find(|f| f["configured"] == of).map(folder_extension))
        })
        .await?;
        Ok(added.unwrap_or_else(|| Extension {
            id: format!("skill-folder:{folder}"),
            kind: ExtensionKind::SkillFolder as i32,
            name: folder.clone(),
            installed: true,
            configured: folder.clone(),
            source: folder.clone(),
            path: folder,
            origin: match repo_id.is_empty() {
                true => SkillOrigin::GlobalExtraFolder as i32,
                false => SkillOrigin::ExtraFolder as i32,
            },
            global: repo_id.is_empty(),
            folder_status: SkillFolderStatus::Missing as i32,
            ..Default::default()
        }))
    }

    /// Removes an extra folder, named as it was added or by where it was found.
    async fn remove_folder(self, repo_id: String, key: String) -> Result<(), Answer> {
        let context = Context::ask(&self.node, &repo_id).await?;
        let target = blocking(move || {
            let own = context
                .repo
                .as_ref()
                .map_or(&context.global_extra_folders, |repo| &repo.configured);
            if own.contains(&key) {
                return Ok(key);
            }
            let folders = context.folders();
            let mut configured = folders
                .iter()
                .filter(|f| f["path"] == key)
                .filter_map(|f| f["configured"].as_str());
            let target = configured.find(|folder| own.iter().any(|own| own == folder));
            let missing = || not_found(format!("{key} is not a configured skill folder here"));
            target.map(str::to_owned).ok_or_else(missing)
        })
        .await?;
        self.change_folders(&repo_id, move |folders| folders.retain(|f| *f != target)).await
    }
}
