//! Which folders skills are read from and the settings they go by, when no Node
//! server runs ([`crate::own_answers`]): the answer to the query
//! `skill-context`, as coc's `server/skills/front-registration.ts` gives it.
//!
//! [`en_dev`] is coc's `server/endev/endev-detector.ts`: whether the EnDev tool
//! works for a repo, which is found out once and kept in the repo's data folder.

use std::path::{Path, PathBuf};

use chrono::{SecondsFormat, Utc};
use coc_base::workspace::Host;
use coc_native_core::forge_skills::resolver::DEFAULT_SKILLS_DIRECTORY;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file::read;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::repo_groups::{extensions, ops};
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::get_workspaces_json;
use serde_json::{json, Value};

use crate::chat_database::ChatDatabase;
use crate::live_config;
use crate::queue_place::SANDBOX_PREFIX;
use crate::sandbox_plugins::SandboxPlugins;
use crate::services::sandbox_messages::items;
use crate::services::sandbox_reads::sandbox_record;
use crate::services::sandbox_service::blocking;
use crate::start_chores::shipped;
use crate::turn_end::to_value;

mod thread_extras;

/// The folders and settings of the skills here.
pub struct OwnSkills {
    chats: ChatDatabase,
    data_dir: String,
    config_file: String,
    plugins: SandboxPlugins,
    /// The coc package's `dist`: the skills CoC ships are beside it.
    dist: PathBuf,
}

impl OwnSkills {
    pub fn new(
        chats: ChatDatabase,
        data_dir: &str,
        config_file: &str,
        dist: &Path,
        plugins: &SandboxPlugins,
    ) -> Self {
        let (data_dir, config_file) = (data_dir.to_owned(), config_file.to_owned());
        Self { chats, data_dir, config_file, plugins: plugins.clone(), dist: dist.to_owned() }
    }

    /// The answer; `None` for a body that is no such query.
    pub async fn answer(&self, body: &Value, plugins: bool) -> Result<Option<Value>, String> {
        let Some(id) = body["repoId"].as_str() else { return Ok(None) };
        let bundled = shipped(&self.dist)
            .ok_or_else(|| format!("the skills CoC ships are not beside {}", self.dist.display()))?
            .join("bundled-skills");
        let folders = skill_settings(&self.config_file);
        let mut answer = json!({
            "dataDir": self.data_dir,
            "cwd": std::env::current_dir().unwrap_or_default(),
            "home": coc_base::paths::home_dir().unwrap_or_default(),
            "bundledDir": bundled,
            "configFile": self.config_file,
            "pluginsEnabled": plugins,
            "globalExtraFolders": texts(&folders.prop("globalExtraFolders")),
            "autoDetectDefaultFolders":
                folders.prop("autoDetectDefaultFolders") != Js::Bool(false),
        });
        if !id.is_empty() {
            if let Some(repo) = self.repo(id.to_owned(), body["project"] == true).await? {
                answer["repo"] = repo;
            }
        }
        if let Some(chat) = body["chatId"].as_str() {
            match self.plugins.enabled(id, chat).await {
                Ok(None) => {}
                Ok(Some(plugins)) => answer["sandboxPlugins"] = to_value(&plugins),
                Err(error) => answer["sandboxPluginsError"] = json!(error),
            }
        }
        Ok(Some(answer))
    }

    /// The repo `id`; with `project`, also what a sandbox has of its project.
    async fn repo(&self, id: String, project: bool) -> Result<Option<Value>, String> {
        let database = self.chats.get().ok_or("the repos are in the chat database")?;
        let of = database.clone();
        let all = move || get_workspaces_json(&of).map_err(|error| error.to_string());
        let all: String = blocking(all).await?;
        let all = Js::parse(&all).ok_or("the saved repos are not readable")?;
        let Js::Arr(repos) = &all else { return Err("the saved repos are not a list".into()) };
        let Some(repo) = repos.iter().find(|repo| repo.prop("id") == Js::str(&id)) else {
            return Ok(None);
        };
        let configured = texts(&repo.prop("extraSkillFolders"));
        let en_dev = en_dev::status(&self.data_dir, repo).await?;
        let extra = en_dev::with_plugin(configured.clone(), &en_dev);
        let workspaces: Vec<Value> = match extra.is_empty() {
            true => Vec::new(),
            false => repos.iter().map(place).collect(),
        };
        let mut answer = place(repo);
        for (key, value) in [
            ("disabledSkills", json!(texts(&repo.prop("disabledSkills")))),
            ("configured", json!(configured)),
            ("extraFolders", json!(extra)),
            ("enDevVisible", json!(en_dev["eligible"] == true)),
            ("projectSkillsOff", json!([])),
            ("workspaces", json!(workspaces)),
        ] {
            answer[key] = value;
        }
        if project && id.starts_with(SANDBOX_PREFIX) {
            let (data_dir, of, repos) = (self.data_dir.clone(), id.clone(), all.clone());
            let project = blocking(move || Ok(project_of(&database, &data_dir, &of, &repos)));
            // As in Node, a project that can't be read has none.
            let project = project.await?.unwrap_or(Js::Undef);
            if let Js::Str(folder) = project.prop("skillsDir") {
                answer["projectSkillsDir"] = json!(folder);
            }
            answer["projectSkillsOff"] = json!(texts(&project.prop("skillsOff")));
        }
        let data_dir = self.data_dir.clone();
        answer["members"] = blocking(move || Ok(json!(members(&data_dir, &id, all)))).await?;
        Ok(Some(answer))
    }
}

/// A repo's id and folder.
fn place(repo: &Js) -> Value {
    json!({ "id": repo.prop("id").js_string(), "rootPath": repo.prop("rootPath").js_string() })
}

/// `skills` of the config file. One that can't be read sets nothing.
pub(crate) fn skill_settings(config_file: &str) -> Js {
    let text = std::fs::read_to_string(config_file).ok();
    let config = live_config::parse(text.as_deref(), config_file).ok().flatten();
    config.map_or(Js::Undef, |config| config.prop("skills"))
}

fn texts(list: &Js) -> Vec<String> {
    let Js::Arr(items) = list else { return Vec::new() };
    let text = |item: &Js| match item {
        Js::Str(text) => Some(text.clone()),
        _ => None,
    };
    items.iter().filter_map(text).collect()
}

/// The skills of the project that the sandbox behind `workspace` was made for:
/// `skillsDir` when it has some, and the names in `skillsOff`. A project of this
/// server is read as it is now, another one as it was sent.
fn project_of(database: &Database, data_dir: &str, workspace: &str, repos: &Js) -> Option<Js> {
    let record = sandbox_record(database, workspace.strip_prefix(SANDBOX_PREFIX)?).ok()?;
    if !record.truthy() {
        return None;
    }
    let project = record.prop("origin").prop("project");
    if !record.prop("local").truthy() || !project.truthy() {
        return Some(extensions::read_saved(data_dir, workspace));
    }
    own_project(data_dir, &project.js_string(), repos)
}

/// The skills that project `id` of this server adds, as they are now.
fn own_project(data_dir: &str, id: &str, repos: &Js) -> Option<Js> {
    if !is_group_id(id) || read(data_dir, id, false).is_none() {
        return None;
    }
    let repo = items(repos).iter().find(|repo| repo.prop("id") == Js::str(id))?;
    let mut found = Js::obj(vec![("skillsOff", repo.prop("disabledSkills"))]);
    let root = repo.prop("rootPath").js_string();
    if !root.is_empty() {
        let host = Host::current();
        let folder =
            host.resolve_path_for_host_filesystem(&root, &[DEFAULT_SKILLS_DIRECTORY]).ok()?;
        if Path::new(&folder).exists() {
            found.set("skillsDir", Js::Str(folder));
        }
    }
    Some(found)
}

/// The repos of project `id` whose folders are there. A project whose file
/// can't be read has none.
pub(crate) fn members(data_dir: &str, id: &str, workspaces: Js) -> Vec<Value> {
    if !is_group_id(id) {
        return Vec::new();
    }
    let op = Js::obj(vec![
        ("op", Js::str("resolveMembers")),
        ("groupId", Js::str(id)),
        ("workspaces", workspaces),
    ]);
    let Ok(Js::Arr(members)) = ops::run(data_dir, &op, "") else { return Vec::new() };
    let member = |member: &Js| {
        let Js::Str(root) = member.prop("rootPath") else { return None };
        if member.prop("stale").truthy() || root.is_empty() {
            return None;
        }
        let id = member.prop("workspaceId").js_string();
        let mut named = json!({ "workspaceId": id, "rootPath": root });
        if let Js::Str(name) = member.prop("name") {
            named["name"] = json!(name);
        }
        Some(named)
    };
    members.iter().filter_map(member).collect()
}

mod en_dev {
    use std::sync::LazyLock;
    use std::time::Duration;

    use coc_base::exec::{exec_file, ExecOptions};
    use coc_base::workspace::{resolve_path_for_host_filesystem_async, Host};
    use coc_native_core::settings_files::write_atomic;
    use coc_native_core::storage_snapshot::layout::repo_data_path;
    use regex::Regex;

    use super::*;

    const DOCTOR_TIMEOUT: Duration = Duration::from_secs(3);
    /// How much of the doctor's output is kept; twice as much ends it.
    const MAX_OUTPUT: usize = 4096;
    const SETUP_FILES: [&str; 7] = [
        ".endev",
        ".endev.yaml",
        ".endev.yml",
        ".endev.json",
        "endev.yaml",
        "endev.yml",
        "endev.json",
    ];
    const XDPU_FILES: [&str; 7] =
        [".xdpu", "xdpu", "xdpu.yaml", "xdpu.yml", "xdpudev.json", "funos", "FunOS"];
    const PLUGIN_FOLDERS: [&str; 5] = [
        ".endev/copilot/skills",
        ".endev/plugins/copilot/skills",
        ".endev/skills",
        "endev/copilot/skills",
        "endev/skills",
    ];
    static XDPU: LazyLock<Regex> =
        LazyLock::new(|| Regex::new("(^|[^a-z0-9])x-?dpu([^a-z0-9]|$)").expect("a valid pattern"));

    /// Whether EnDev works for `repo`, as Node keeps it in `eligibility.json`.
    pub async fn status(data_dir: &str, repo: &Js) -> Result<Value, String> {
        let id = repo.prop("id").js_string();
        let kept_in = repo_data_path(data_dir, &id, "endev/eligibility.json");
        if let Some(kept) = kept(&kept_in) {
            return Ok(kept);
        }
        let root = repo.prop("rootPath").js_string();
        let folder = resolve_path_for_host_filesystem_async(cfg!(windows), &root, &[]);
        let folder = PathBuf::from(folder.await.map_err(|error| error.0)?);
        let setup = found(&folder, &SETUP_FILES);
        let (wsl, xdpu) = (is_native_wsl(), is_xdpu(repo, &folder));
        let mut status = json!({
            "workspaceId": id,
            "workspaceRoot": root,
            "nativeWsl": wsl,
            "xDpuWorkspace": xdpu,
            "hasSetupFiles": !setup.is_empty(),
            "setupFiles": setup,
            "checkedAt": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            "cached": false,
            "eligible": false,
        });
        status["reason"] = json!(if !wsl {
            "not-native-wsl"
        } else if !xdpu {
            "not-xdpu-workspace"
        } else if setup.is_empty() {
            "missing-setup-files"
        } else {
            status["doctor"] = doctor(&folder).await;
            match status["doctor"]["ok"] == true {
                true => {
                    status["eligible"] = json!(true);
                    if let Some(plugin) = found(&folder, &PLUGIN_FOLDERS).first() {
                        status["pluginSkillFolder"] = json!(folder.join(plugin));
                    }
                    "eligible"
                }
                false => "doctor-failed",
            }
        });
        let text = serde_json::to_string_pretty(&status).map_err(|error| error.to_string())?;
        if let Some(parent) = Path::new(&kept_in).parent() {
            std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        write_atomic(&kept_in, &text)?;
        Ok(status)
    }

    fn kept(file: &str) -> Option<Value> {
        let status: Value = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
        let texts = ["workspaceId", "workspaceRoot", "reason", "checkedAt"];
        let whole = texts.iter().all(|key| status[key].is_string());
        (whole && status["eligible"].is_boolean()).then_some(status)
    }

    /// The user's extra folders, and the one of the EnDev plugin when it applies.
    pub fn with_plugin(mut folders: Vec<String>, status: &Value) -> Vec<String> {
        let plugin = status["pluginSkillFolder"].as_str().filter(|_| status["eligible"] == true);
        if let Some(plugin) = plugin {
            let host = Host::current();
            let same = host.normalize_execution_path(plugin);
            if !folders.iter().any(|folder| host.normalize_execution_path(folder) == same) {
                folders.push(plugin.to_owned());
            }
        }
        folders
    }

    fn found<'a>(folder: &Path, names: &[&'a str]) -> Vec<&'a str> {
        names.iter().copied().filter(|name| folder.join(name).exists()).collect()
    }

    /// CoC itself runs in WSL.
    fn is_native_wsl() -> bool {
        let set = |name| std::env::var_os(name).is_some_and(|value| !value.is_empty());
        cfg!(target_os = "linux")
            && (set("WSL_DISTRO_NAME")
                || set("WSL_INTEROP")
                || std::fs::read_to_string("/proc/version").is_ok_and(|version| {
                    let version = version.to_lowercase();
                    version.contains("microsoft") || version.contains("wsl")
                }))
    }

    pub(super) fn is_xdpu(repo: &Js, folder: &Path) -> bool {
        let mut names: Vec<String> = ["name", "rootPath", "remoteUrl"]
            .iter()
            .filter_map(|key| repo.get(key).filter(|value| value.truthy()).map(Js::js_string))
            .collect();
        names.extend(folder.file_name().map(|name| name.to_string_lossy().into_owned()));
        XDPU.is_match(&names.join(" ").to_lowercase()) || !found(folder, &XDPU_FILES).is_empty()
    }

    async fn doctor(folder: &Path) -> Value {
        let options = ExecOptions {
            timeout: DOCTOR_TIMEOUT,
            max_buffer: MAX_OUTPUT * 2,
            cwd: Some(folder.to_string_lossy().into_owned()),
            ..Default::default()
        };
        let short = |text: &str| text.chars().take(MAX_OUTPUT).collect::<String>();
        match exec_file("endev", &["doctor"], &options).await {
            Ok(done) => json!({
                "ok": true, "stdout": short(&done.stdout), "stderr": short(&done.stderr),
            }),
            Err(error) => json!({
                "ok": false,
                "exitCode": error.exit_code,
                "error": error.message,
                "stdout": short(&error.stdout),
                "stderr": short(&error.stderr),
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_repo_is_for_xdpu_by_its_names_or_its_files() {
        let folder = tempfile::tempdir().unwrap();
        let repo = |name: &str| Js::obj(vec![("name", Js::str(name)), ("rootPath", Js::str("/r"))]);
        assert!(en_dev::is_xdpu(&repo("My X-DPU tools"), folder.path()));
        assert!(!en_dev::is_xdpu(&repo("xdpus"), folder.path()));
        std::fs::write(folder.path().join("xdpu.yaml"), "").unwrap();
        assert!(en_dev::is_xdpu(&repo("xdpus"), folder.path()));
    }

    #[tokio::test]
    async fn what_node_found_out_about_en_dev_is_used() {
        let data = tempfile::tempdir().unwrap();
        let folder = data.path().join("repos").join("ws").join("endev");
        std::fs::create_dir_all(&folder).unwrap();
        let kept = json!({
            "workspaceId": "ws", "workspaceRoot": "/r", "eligible": true, "reason": "eligible",
            "checkedAt": "2026-01-01T00:00:00.000Z", "pluginSkillFolder": "/r/.endev/skills",
        });
        std::fs::write(folder.join("eligibility.json"), kept.to_string()).unwrap();
        let repo = Js::obj(vec![("id", Js::str("ws")), ("rootPath", Js::str("/r"))]);
        let status = en_dev::status(&data.path().to_string_lossy(), &repo).await.unwrap();
        let with = |folders: &[&str]| {
            en_dev::with_plugin(folders.iter().map(|&folder| folder.to_owned()).collect(), &status)
        };
        assert_eq!(with(&["/mine"]), ["/mine", "/r/.endev/skills"]);
        assert_eq!(with(&["/r/.endev/skills"]), ["/r/.endev/skills"]);
    }

    #[test]
    fn the_config_file_says_which_folders_are_read() {
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("config.yaml");
        let read = |text: &str| {
            std::fs::write(&file, text).unwrap();
            skill_settings(&file.to_string_lossy())
        };
        let skills =
            read("skills:\n  globalExtraFolders: [/a]\n  autoDetectDefaultFolders: false\n");
        assert_eq!(texts(&skills.prop("globalExtraFolders")), ["/a"]);
        assert_eq!(skills.prop("autoDetectDefaultFolders"), Js::Bool(false));
        assert_eq!(read(": ["), Js::Undef);
    }
}
