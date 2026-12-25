//! What a project's thread takes along to another server (the query
//! `sandbox-thread-extras`): the plugins and Global skills that are on in the
//! project, and the project's own MCP servers and skills. Coc's
//! `server/sandboxes/sandbox-plugin-snapshot.ts` and
//! `server/workspaces/project-extensions.ts`.
//!
//! A folder CoC found by itself (OneDrive's) may be offline: what can't be read
//! there in time is left out and named. A folder or plugin the user chose fails
//! the start instead, with what to turn off.

use std::collections::HashSet;
use std::io::{self, ErrorKind};
use std::path::Path;
use std::sync::mpsc;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use coc_base::workspace::Host;
use coc_native_core::executors::skill_config::{
    expand_home_path, expand_skill_folder_candidates, list_onedrive_cloud_roots,
    onedrive_cloud_storage_dir, onedrive_skill_candidates,
};
use coc_native_core::executors::skill_sources::{global_disabled_skills, merge_names};
use coc_native_core::forge_skills::node_fs::{exists, node_error, read_dir, uv_code, Entry};
use coc_native_core::forge_skills::node_path::{basename, dirname, join};
use coc_native_core::language_servers::uri_mapping::encode_uri_component;
use coc_native_core::plugins::spec::GLOBAL_SKILLS_PLUGIN_ID;
use coc_native_core::plugins::state::{is_enabled, read_state};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_files::locale_compare;
use coc_native_core::repo_groups::extensions;
use coc_native_core::schedules::js_trim;
use coc_native_core::skills::folder::{file_is_dataless, read_error};
use coc_native_core::skills::inspect::{inspect_skill, WAIT};
use coc_native_core::store::process_ops::get_workspaces_json;
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Value};

use super::{own_project, texts, OwnSkills};
use crate::services::mcp_servers;
use crate::services::sandbox_messages::items;
use crate::services::sandbox_reads::rule;
use crate::services::sandbox_service::blocking;
use crate::services::skills::stands_alone;
use crate::start_chores::shipped;

const MAX_BYTES: u64 = 4 * 1024 * 1024;
const TOO_LARGE: &str = "Sandbox plugin snapshot exceeds the 4 MB limit";

impl OwnSkills {
    /// The answer, by the live `config`; the reason when something chosen can't
    /// go along.
    pub async fn thread_extras(&self, project: &str, config: &Js) -> Value {
        match self.taken_along(project.to_owned(), config).await {
            Ok(extras) => json!({ "extras": extras.stringify().unwrap_or_default() }),
            Err(error) => json!({ "error": error }),
        }
    }

    async fn taken_along(&self, project: String, config: &Js) -> Result<Js, String> {
        let home = coc_base::paths::home_dir().unwrap_or_default().to_string_lossy().into_owned();
        let mut plugins = Js::Undef;
        if config.prop("plugins").prop("enabled") == Js::Bool(true) {
            let bundled = shipped(&self.dist)
                .ok_or_else(|| {
                    format!("the skills CoC ships are not beside {}", self.dist.display())
                })?
                .join("bundled-skills");
            let folders = config.prop("skills");
            let sources = Sources {
                data_dir: self.data_dir.clone(),
                home: home.clone(),
                chosen: texts(&folders.prop("globalExtraFolders")),
                find: folders.prop("autoDetectDefaultFolders") != Js::Bool(false),
                bundled: bundled.to_string_lossy().into_owned(),
            };
            let of = project.clone();
            plugins = blocking(move || sources.snapshot(&of)).await?;
        }
        let servers = mcp_servers::added_by_project(&self.chats, project.clone(), home).await?;
        let mut extras = Js::obj(vec![("plugins", plugins)]);
        if let Some(mut added) = servers {
            let database = self.chats.get().ok_or("the repos are in the chat database")?;
            let data_dir = self.data_dir.clone();
            let own = blocking(move || {
                let repos = get_workspaces_json(&database).map_err(|error| error.to_string())?;
                let repos = Js::parse(&repos).ok_or("the saved repos are not readable")?;
                let skills = own_project(&data_dir, &project, &repos).unwrap_or(Js::Undef);
                for (key, value) in skills.spread_entries() {
                    added.set(&key, value);
                }
                extensions::pack_for_sandbox(&added).map_err(|error| error.message)
            });
            extras.set("projectExtensions", own.await?);
        }
        Ok(extras)
    }
}

/// Why something can't be read. `offline`: it may be there another time.
struct Trouble {
    message: String,
    offline: bool,
}

type Tried<T> = Result<T, Trouble>;

impl Trouble {
    fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), offline: false }
    }

    fn offline(message: impl Into<String>) -> Self {
        Self { message: message.into(), offline: true }
    }

    fn of(error: &io::Error, call: &str, path: &str) -> Self {
        if error.kind() == ErrorKind::TimedOut {
            return Self::offline("ETIMEDOUT");
        }
        let codes = ["ENOENT", "ENOTDIR", "EIO", "EACCES", "EPERM"];
        let offline = error.kind() == ErrorKind::StaleNetworkFileHandle
            || uv_code(error).is_some_and(|(code, _)| codes.contains(&code));
        Self { message: node_error(error, call, Some(path), None), offline }
    }
}

/// `read` of `path`; in a folder CoC found by itself it gets [`WAIT`].
fn reading<T: Send + 'static>(
    found: bool,
    path: &str,
    read: impl FnOnce(&str) -> io::Result<T> + Send + 'static,
) -> io::Result<T> {
    if !found {
        return read(path);
    }
    let (tell, told) = mpsc::channel();
    let path = path.to_owned();
    std::thread::spawn(move || tell.send(read(&path)));
    told.recv_timeout(WAIT).unwrap_or_else(|_| Err(ErrorKind::TimedOut.into()))
}

/// Refuses a file that is only in the cloud, before anything downloads it.
fn check_here(path: &str, found: bool) -> Tried<()> {
    let why = match reading(found, path, |path| Ok(file_is_dataless(Path::new(path)))) {
        Err(_) => return Err(Trouble::offline("ETIMEDOUT")),
        Ok(Ok(false)) => return Ok(()),
        Ok(Ok(true)) => "dataless placeholder".to_owned(),
        Ok(Err(error)) => read_error(&error),
    };
    Err(Trouble::offline(format!("{path}: {why}")))
}

fn list(dir: &str, found: bool) -> Tried<Vec<Entry>> {
    reading(found, dir, read_dir).map_err(|error| Trouble::of(&error, "scandir", dir))
}

fn is_skill(dir: &str, found: bool) -> Tried<bool> {
    let file = join(&[dir, "SKILL.md"]);
    match reading(found, &file, |file| std::fs::metadata(file)) {
        Ok(meta) => Ok(meta.is_file()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(Trouble::of(&error, "stat", &file)),
    }
}

/// Why nothing starts: what was chosen in `root` can't go along.
fn refused(root: &str, trouble: &Trouble, skill: Option<&str>) -> String {
    let link = skill.map_or_else(String::new, |name| {
        format!(" See skill: #skills/installed/{}", encode_uri_component(name))
    });
    format!(
        "Cannot forward skill or plugin files from \"{root}\": {}. Make the files available \
         locally or disable the skill or plugin; no remote sandbox was started.{link}",
        trouble.message
    )
}

/// Where this server's Global skills and plugins are.
struct Sources {
    data_dir: String,
    home: String,
    /// The folders the user added.
    chosen: Vec<String>,
    /// Whether CoC looks for folders by itself.
    find: bool,
    bundled: String,
}

/// The files read so far.
#[derive(Default)]
struct Packed {
    bytes: u64,
    skills: Vec<Js>,
    names: HashSet<String>,
    /// What was left out, and why.
    skipped: Vec<String>,
}

impl Packed {
    fn skip(&mut self, root: &str, trouble: &Trouble) {
        eprintln!(
            "[coc-server] skipping a skill source found by itself that can't be read: {root} ({})",
            trouble.message
        );
        self.skipped.push(format!("{root} ({})", trouble.message));
    }

    /// Leaves out what is offline in a folder CoC found by itself.
    fn pass(
        &mut self,
        root: &str,
        trouble: &Trouble,
        (found, skill): (bool, Option<&str>),
    ) -> Result<(), String> {
        if !found || !trouble.offline {
            return Err(refused(root, trouble, skill));
        }
        self.skip(root, trouble);
        Ok(())
    }

    fn files(&mut self, root: &str, found: bool) -> Tried<Js> {
        let mut files = Vec::new();
        self.walk(root, "", found, &mut files)?;
        Ok(Js::Arr(files))
    }

    fn walk(&mut self, dir: &str, under: &str, found: bool, files: &mut Vec<Js>) -> Tried<()> {
        check_here(dir, found)?;
        let mut entries = list(dir, found)?;
        entries.sort_by(|a, b| locale_compare(&a.name, &b.name));
        for entry in entries.into_iter().filter(|entry| entry.name != ".git") {
            let path = join(&[dir, &entry.name]);
            let name = match under {
                "" => entry.name,
                under => format!("{under}/{}", entry.name),
            };
            if entry.is_dir {
                self.walk(&path, &name, found, files)?;
                continue;
            }
            if !entry.is_file {
                return Err(Trouble::new(format!(
                    "Sandbox plugin snapshot cannot include a symbolic link or special file: {name}"
                )));
            }
            let meta = reading(found, &path, |path| std::fs::metadata(path));
            let meta = meta.map_err(|error| Trouble::of(&error, "stat", &path))?;
            if self.bytes + meta.len() > MAX_BYTES {
                return Err(Trouble::new(TOO_LARGE));
            }
            check_here(&path, found)?;
            let content = reading(found, &path, |path| std::fs::read(path));
            let content = content.map_err(|error| Trouble::of(&error, "open", &path))?;
            self.bytes += content.len() as u64;
            if self.bytes > MAX_BYTES {
                return Err(Trouble::new(TOO_LARGE));
            }
            let mut file =
                vec![("path", Js::Str(name)), ("content", Js::Str(STANDARD.encode(content)))];
            if is_executable(&meta) {
                file.push(("executable", Js::Bool(true)));
            }
            files.push(Js::obj(file));
        }
        Ok(())
    }

    /// The Global skill `name` in `root`. One that is left out keeps its name,
    /// so no other of that name takes its place unnoticed.
    fn skill(&mut self, root: &str, name: &str, found: bool) -> Result<(), String> {
        let before = self.bytes;
        let missing = || Trouble::offline("SKILL.md is missing");
        let read = match inspect_skill(&dirname(root), &basename(root)) {
            None => Err(missing()),
            Some(skill) => skill.read_error.map_or(Ok(()), |why| Err(Trouble::offline(why))),
        };
        match read.and_then(|()| self.files(root, found)) {
            Ok(files) => {
                self.skills.push(Js::obj(vec![("name", Js::str(name)), ("files", files)]));
            }
            Err(trouble) => {
                self.pass(root, &trouble, (found, Some(name)))?;
                self.bytes = before;
            }
        }
        self.names.insert(name.to_owned());
        Ok(())
    }

    /// The skills in the Global folder `root`, which can be a skill itself.
    fn folder(&mut self, root: &str, found: bool, off: &[String]) -> Result<(), String> {
        let own = basename(root);
        match check_here(root, found).and_then(|()| is_skill(root, found)) {
            Err(trouble) => return self.pass(root, &trouble, (found, Some(&own))),
            Ok(true) if self.names.contains(&own) || off.contains(&own) => return Ok(()),
            Ok(true) => return self.skill(root, &own, found),
            Ok(false) => {}
        }
        let entries = match list(root, found) {
            Ok(entries) => entries,
            Err(trouble) => return self.pass(root, &trouble, (found, None)),
        };
        for entry in entries.into_iter().filter(|entry| entry.is_dir) {
            let name = entry.name;
            if self.names.contains(&name) || off.contains(&name) {
                continue;
            }
            let dir = join(&[root, &name]);
            match check_here(&dir, found).and_then(|()| is_skill(&dir, found)) {
                Ok(true) => self.skill(&dir, &name, found)?,
                Ok(false) => {}
                Err(trouble) => {
                    self.pass(&dir, &trouble, (found, Some(&name)))?;
                    self.names.insert(name);
                }
            }
        }
        Ok(())
    }
}

#[cfg(unix)]
fn is_executable(meta: &std::fs::Metadata) -> bool {
    std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o111 != 0
}

#[cfg(not(unix))]
fn is_executable(_meta: &std::fs::Metadata) -> bool {
    false
}

impl Sources {
    /// `{ snapshot, skipped }`: what is on in `project`.
    fn snapshot(&self, project: &str) -> Result<Js, String> {
        let state = read_state(&join(&[&self.data_dir, "plugins"]));
        let choices = state.get("enablement").unwrap_or(&Json::Null);
        let on = |id: &str| is_enabled(choices, id, Some(project), None);
        let global = on(GLOBAL_SKILLS_PLUGIN_ID);
        let mut packed = Packed::default();
        let off = self.turned_off()?;
        let folders = self.folders(global, &mut packed)?;
        if global {
            for (folder, found) in &folders {
                packed.folder(folder, *found, &off)?;
            }
        }
        let state = Js::parse(&state.stringify()).ok_or("the plugins' state is not readable")?;
        let mut plugins = Vec::new();
        for plugin in items(&state.prop("plugins")) {
            let id = plugin.prop("id").js_string();
            if on(&id) {
                let source = plugin_source(plugin, &id, &state, &mut packed)?;
                plugins.push(Js::obj(vec![("id", Js::Str(id)), ("source", source)]));
            }
        }
        let strings = |list: Vec<String>| Js::Arr(list.into_iter().map(Js::Str).collect());
        let snapshot = Js::obj(vec![
            ("globalEnabled", Js::Bool(global)),
            ("globalDisabledSkills", strings(off)),
            ("globalSkills", Js::Arr(packed.skills)),
            ("plugins", Js::Arr(plugins)),
        ]);
        rule("plugins.validate", Js::obj(vec![("snapshot", snapshot.clone())]))?;
        Ok(Js::obj(vec![("snapshot", snapshot), ("skipped", strings(packed.skipped))]))
    }

    /// The Global skills that are off. Settings that can't be read are an error:
    /// a skill that was turned off would go along.
    fn turned_off(&self) -> Result<Vec<String>, String> {
        let file = join(&[&self.data_dir, "preferences.json"]);
        let text = match std::fs::read_to_string(&file) {
            Ok(text) => text,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(node_error(&error, "open", Some(&file), None)),
        };
        let saved: Value =
            serde_json::from_str(&text).map_err(|error| format!("{file}: {error}"))?;
        let off = merge_names(None, &global_disabled_skills(&saved, true)?);
        Ok(off.iter().filter_map(Value::as_str).map(str::to_owned).collect())
    }

    /// The folders of Global skills that are there, and whether CoC found them
    /// by itself. One the user added must be there.
    fn folders(&self, global: bool, packed: &mut Packed) -> Result<Vec<(String, bool)>, String> {
        let is_folder = |folder: &str, found: bool| -> Result<bool, (Trouble, bool)> {
            match reading(found, folder, |folder| std::fs::metadata(folder)) {
                Ok(meta) if meta.is_dir() => Ok(true),
                Ok(_) => Err((Trouble::new("Skill source is not a directory."), false)),
                Err(error) => {
                    Err((Trouble::of(&error, "stat", folder), error.kind() == ErrorKind::NotFound))
                }
            }
        };
        let mut folders = Vec::new();
        let host = Host::current();
        let mut chosen = vec![(join(&[&self.data_dir, "skills"]), false)];
        for folder in self.chosen.iter().filter(|folder| !js_trim(folder).is_empty()) {
            let folder = expand_home_path(folder, &self.home);
            if stands_alone(&host, &folder) {
                let folder = host.resolve_path_for_host_filesystem(&folder, &[]);
                let folder = folder.map_err(|error| error.to_string())?;
                let places = expand_skill_folder_candidates(&folder).into_iter().enumerate();
                chosen.extend(places.map(|(at, place)| (place, at == 0)));
            }
        }
        for (folder, needed) in chosen {
            match is_folder(&folder, false) {
                Ok(_) => folders.push((folder, false)),
                Err((why, _)) if needed => {
                    let why = why.message;
                    return Err(format!("Cannot read configured skill source \"{folder}\": {why}"));
                }
                Err((_, true)) => {}
                Err((why, false)) => return Err(why.message),
            }
        }
        if self.find {
            let cloud = onedrive_cloud_storage_dir(&self.home);
            let roots = reading(true, &cloud, list_onedrive_cloud_roots).unwrap_or_else(|error| {
                if global && error.kind() != ErrorKind::NotFound {
                    packed.skip(&cloud, &Trouble::of(&error, "scandir", &cloud));
                }
                Vec::new()
            });
            for folder in onedrive_skill_candidates(&self.home, &roots) {
                match is_folder(&folder, true) {
                    // One the user chose too is theirs.
                    Ok(_) if folders.iter().any(|(known, _)| *known == folder) => {}
                    Ok(_) => folders.push((folder, true)),
                    Err((why, false)) if global => packed.skip(&folder, &why),
                    Err(_) => {}
                }
            }
        }
        if exists(&self.bundled) {
            folders.push((self.bundled.clone(), false));
        }
        Ok(folders)
    }
}

/// Where the other server gets the plugin: its files when they are only here,
/// else the commit that is installed here.
fn plugin_source(plugin: &Js, id: &str, state: &Js, packed: &mut Packed) -> Result<Js, String> {
    let source = plugin.prop("source");
    let kind = source.prop("kind").js_string();
    if kind == "local" {
        let dir = plugin.prop("dir").js_string();
        let files = packed.files(&dir, false).map_err(|trouble| refused(&dir, &trouble, None))?;
        return Ok(Js::obj(vec![("kind", Js::str("files")), ("files", files)]));
    }
    let from = if kind == "github" {
        source.clone()
    } else {
        let name = plugin.prop("marketplace");
        let markets = state.prop("marketplaces");
        let market = items(&markets).iter().find(|market| market.prop("name") == name);
        let from = market.map_or(Js::Undef, |market| market.prop("source"));
        if from.prop("kind") != Js::str("github") {
            return Err(format!("Cannot forward {id}: its marketplace is unavailable"));
        }
        from
    };
    let mut sent = Js::obj(vec![
        ("kind", Js::str("github")),
        ("host", from.prop("host")),
        ("owner", from.prop("owner")),
        ("repo", from.prop("repo")),
        ("sha", source.prop("sha")),
    ]);
    let path = source.prop("path");
    if path.truthy() {
        sent.set("path", path);
    }
    Ok(sent)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    fn sources(root: &Path) -> Sources {
        let folder = |name: &str| root.join(name).to_string_lossy().into_owned();
        Sources {
            data_dir: folder("data"),
            home: folder("home"),
            chosen: Vec::new(),
            find: true,
            bundled: folder("bundled"),
        }
    }

    fn write(root: &Path, file: &str, text: &str) {
        let file = root.join(file);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }

    #[test]
    fn a_marketplace_plugin_goes_as_its_installed_commit() {
        let root = tempfile::tempdir().unwrap();
        let sha = "a".repeat(40);
        let github = json!({ "kind": "github", "host": "github.com", "owner": "team", "repo": "own", "sha": sha });
        let listed = json!({ "kind": "marketplace", "sha": sha, "path": "plugin" });
        let state = json!({
            "marketplaces": [{ "name": "team", "source": { "kind": "github", "host": "github.com", "owner": "team", "repo": "market" } }],
            "plugins": [
                { "id": "own@github", "source": github },
                { "id": "x@team", "marketplace": "team", "source": listed },
                { "id": "off@team", "marketplace": "gone", "source": listed },
            ],
            "enablement": { "projects": { "group-p": { "off@team": false } } },
        });
        write(root.path(), "data/plugins/state.json", &state.to_string());
        let sent = sources(root.path()).snapshot("group-p").unwrap().prop("snapshot");
        let from = json!({ "kind": "github", "host": "github.com", "owner": "team", "repo": "market", "sha": sha, "path": "plugin" });
        let expected =
            json!([{ "id": "own@github", "source": github }, { "id": "x@team", "source": from }]);
        let plugins: Value =
            serde_json::from_str(&sent.prop("plugins").stringify().unwrap()).unwrap();
        assert_eq!(plugins, expected);
        let error = sources(root.path()).snapshot("group-q").unwrap_err();
        assert_eq!(error, "Cannot forward off@team: its marketplace is unavailable");
    }

    #[test]
    fn a_chosen_folder_must_be_there_and_a_damaged_setting_is_an_error() {
        let root = tempfile::tempdir().unwrap();
        let missing = root.path().join("missing").to_string_lossy().into_owned();
        let chosen = Sources { chosen: vec![missing.clone()], ..sources(root.path()) };
        let error = chosen.snapshot("group-p").unwrap_err();
        let expected = format!("Cannot read configured skill source \"{missing}\": ENOENT");
        assert!(error.starts_with(&expected), "{error}");

        write(root.path(), "data/preferences.json", r#"{"globalDisabledSkills":"all"}"#);
        assert!(sources(root.path()).snapshot("group-p").is_err());
    }

    #[test]
    fn what_is_too_large_is_refused() {
        let root = tempfile::tempdir().unwrap();
        // Not in SKILL.md, which has to be read within [`WAIT`].
        write(root.path(), "data/skills/big/SKILL.md", "x");
        write(root.path(), "data/skills/big/data.txt", &"x".repeat(MAX_BYTES as usize));
        let error = sources(root.path()).snapshot("group-p").unwrap_err();
        assert!(error.contains(TOO_LARGE) && error.ends_with("#skills/installed/big"), "{error}");
        // Not when it is off.
        write(root.path(), "data/preferences.json", r#"{"globalDisabledSkills":["big"]}"#);
        let sent = sources(root.path()).snapshot("group-p").unwrap();
        assert_eq!(items(&sent.prop("snapshot").prop("globalSkills")).len(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn only_a_folder_found_by_itself_may_be_offline() {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir().unwrap();
        let found = "home/OneDrive/skills";
        write(root.path(), &format!("{found}/here/SKILL.md"), "x");
        // A link to itself stands for a file that can't be read.
        fs::create_dir_all(root.path().join(found).join("away")).unwrap();
        write(root.path(), &format!("{found}/away/not-a-folder"), "x");
        symlink("not-a-folder/SKILL.md", root.path().join(found).join("away/SKILL.md")).unwrap();
        let sent = sources(root.path()).snapshot("group-p").unwrap();
        let skills = sent.prop("snapshot").prop("globalSkills");
        let names: Vec<_> = items(&skills).iter().map(|one| one.prop("name").js_string()).collect();
        assert_eq!(names, ["here"]);
        let skipped = sent.prop("skipped");
        assert_eq!(items(&skipped).len(), 1);
        assert!(items(&skipped)[0].js_string().contains("ENOTDIR"));

        let folder = root.path().join(found).to_string_lossy().into_owned();
        let chosen = Sources { chosen: vec![folder], ..sources(root.path()) };
        assert!(chosen.snapshot("group-p").unwrap_err().contains("ENOTDIR"));
        // A link is refused wherever it is.
        fs::remove_dir_all(root.path().join(found).join("away")).unwrap();
        symlink("SKILL.md", root.path().join(found).join("here/link")).unwrap();
        let error = sources(root.path()).snapshot("group-p").unwrap_err();
        assert!(error.contains("cannot include a symbolic link or special file: link"), "{error}");
    }
}
