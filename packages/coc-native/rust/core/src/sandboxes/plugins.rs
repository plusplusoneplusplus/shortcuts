//! The plugins and Global skills a remote sandbox runs with: a snapshot the
//! project's server sends once, checked and saved here, then unpacked under
//! the sandbox's own data folder without touching this server's plugins.
//!
//! Host operation: `plugins.download(source, dir)` extracts a GitHub plugin at
//! its pinned commit into `dir`.

use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::Path;
use std::sync::LazyLock;

use base64::Engine;
use regress::Regex;

use crate::devtunnel::js::{regex, test};
use crate::forge_skills::{node_fs, node_path};
use crate::llm_tools::{is, items, Host, ToolError, ToolResult};
use crate::plugins::manifest::{is_valid_plugin_name, read_plugin_manifest};
use crate::ralph::json::Js;
use crate::triggers::lifecycle::random_uuid;

const MAX_BYTES: usize = 4 * 1024 * 1024;
/// Names Windows keeps for devices, whatever their extension.
static DEVICE: LazyLock<Regex> =
    LazyLock::new(|| regex(r"^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)", "i"));
static BASE64: LazyLock<Regex> = LazyLock::new(|| {
    regex(r"^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$", "")
});
static SANDBOX_ID: LazyLock<Regex> = LazyLock::new(|| regex(r"^sandbox-[A-Za-z0-9_-]+$", ""));
static REPO_PART: LazyLock<Regex> = LazyLock::new(|| regex(r"^[A-Za-z0-9._-]+$", ""));
static HOST_NAME: LazyLock<Regex> = LazyLock::new(|| regex(r"^[A-Za-z0-9.-]+$", ""));
static COMMIT: LazyLock<Regex> = LazyLock::new(|| regex(r"^[a-f0-9]{40}$", ""));

type Checked = Result<(), String>;

/// A path that stays inside the folder it is joined to, on every platform.
fn safe_path(value: &str) -> bool {
    !value.contains(['\\', ':', '\0'])
        && value.split('/').all(|part| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && !part.ends_with(['.', ' '])
                && !test(&DEVICE, part)
        })
}

fn safe_name(value: &str) -> bool {
    safe_path(value) && !value.contains('/')
}

fn repo_part(value: &str) -> bool {
    test(&REPO_PART, value) && value != "." && value != ".."
}

/// `value[key]` at `at` when it is a string `valid` accepts.
fn text(value: &Js, at: &str, key: &str, valid: impl Fn(&str) -> bool) -> Result<String, String> {
    match value.get(key) {
        Some(Js::Str(text)) if valid(text) => Ok(text.clone()),
        _ => Err(format!("{at}.{key} is invalid")),
    }
}

fn flag(value: &Js, at: &str, key: &str) -> Checked {
    match value.get(key) {
        Some(Js::Bool(_)) => Ok(()),
        _ => Err(format!("{at}.{key} must be a boolean")),
    }
}

fn list(value: &Js, at: &str, key: &str) -> Result<Vec<Js>, String> {
    match value.get(key) {
        Some(Js::Arr(items)) => Ok(items.clone()),
        _ => Err(format!("{at}.{key} must be a list")),
    }
}

/// Only the keys the sender may set: anything else is refused, not dropped.
fn only(value: &Js, at: &str, keys: &[&str]) -> Checked {
    if !matches!(value, Js::Obj(_)) {
        return Err(format!("{at} must be an object"));
    }
    match value.spread_entries().into_iter().find(|(key, _)| !keys.contains(&key.as_str())) {
        Some((key, _)) => Err(format!("{at} has an unknown key {key}")),
        None => Ok(()),
    }
}

fn check_files(value: &Js, at: &str) -> Checked {
    for (index, file) in list(value, at, "files")?.iter().enumerate() {
        let at = format!("{at}.files[{index}]");
        only(file, &at, &["path", "content", "executable"])?;
        text(file, &at, "path", safe_path)?;
        text(file, &at, "content", |content| test(&BASE64, content))?;
        if !matches!(file.prop("executable"), Js::Undef) {
            flag(file, &at, "executable")?;
        }
    }
    Ok(())
}

fn check_source(source: &Js, at: &str) -> Checked {
    match source.prop("kind").js_string().as_str() {
        "files" => {
            only(source, at, &["kind", "files"])?;
            check_files(source, at)
        }
        "github" => {
            only(source, at, &["kind", "host", "owner", "repo", "sha", "path"])?;
            text(source, at, "host", |host| test(&HOST_NAME, host))?;
            text(source, at, "owner", repo_part)?;
            text(source, at, "repo", repo_part)?;
            text(source, at, "sha", |sha| test(&COMMIT, sha))?;
            if !matches!(source.prop("path"), Js::Undef) {
                text(source, at, "path", safe_path)?;
            }
            Ok(())
        }
        _ => Err(format!("{at}.kind must be github or files")),
    }
}

/// A plugin id, `<name>@<marketplace>`.
fn plugin_id(id: &str) -> bool {
    let parts: Vec<&str> = id.split('@').collect();
    parts.len() == 2 && parts.iter().all(|part| is_valid_plugin_name(part))
}

fn check(snapshot: &Js) -> Checked {
    only(
        snapshot,
        "snapshot",
        &["globalEnabled", "globalDisabledSkills", "globalSkills", "plugins"],
    )?;
    flag(snapshot, "snapshot", "globalEnabled")?;
    let disabled = list(snapshot, "snapshot", "globalDisabledSkills")?;
    if !disabled.iter().all(|name| matches!(name, Js::Str(_))) {
        return Err("snapshot.globalDisabledSkills must hold names".into());
    }
    let (mut skills, mut plugins) = (HashSet::new(), HashSet::new());
    let mut unique = true;
    for (index, skill) in list(snapshot, "snapshot", "globalSkills")?.iter().enumerate() {
        let at = format!("globalSkills[{index}]");
        only(skill, &at, &["name", "files"])?;
        unique &= skills.insert(text(skill, &at, "name", safe_name)?);
        check_files(skill, &at)?;
    }
    for (index, plugin) in list(snapshot, "snapshot", "plugins")?.iter().enumerate() {
        let at = format!("plugins[{index}]");
        only(plugin, &at, &["id", "source"])?;
        unique &= plugins.insert(text(plugin, &at, "id", plugin_id)?);
        check_source(&plugin.prop("source"), &format!("{at}.source"))?;
    }
    if unique {
        Ok(())
    } else {
        Err("it contains duplicate names".into())
    }
}

/// The snapshot's JSON, once it is known to be safe to unpack.
fn checked(snapshot: &Js) -> Result<String, ToolError> {
    let json = snapshot.stringify().unwrap_or_default();
    if json.is_empty() || json.len() > MAX_BYTES {
        return Err(ToolError::new("Sandbox plugin snapshot exceeds the 4 MB limit"));
    }
    check(snapshot)
        .map_err(|why| ToolError::new(format!("Sandbox plugin snapshot is invalid: {why}")))?;
    Ok(json)
}

/// Fails for a snapshot that is too large, unsafe or not one at all.
pub fn validate(args: &Js) -> ToolResult {
    checked(&args.prop("snapshot")).map(|_| Js::Undef)
}

fn failed(syscall: &str, path: &str) -> impl Fn(std::io::Error) -> ToolError {
    let (syscall, path) = (syscall.to_owned(), path.to_owned());
    move |error| ToolError::new(node_fs::node_error(&error, &syscall, Some(&path), None))
}

fn make_dir(path: &str) -> Result<(), ToolError> {
    fs::create_dir_all(path).map_err(failed("mkdir", path))
}

/// A new file with Unix permission `mode`.
fn create_file(path: &str, bytes: &[u8], mode: u32, exclusive: bool) -> Result<(), ToolError> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true).create_new(exclusive);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, mode);
    #[cfg(not(unix))]
    let _ = mode;
    let mut file = options.open(path).map_err(failed("open", path))?;
    file.write_all(bytes).map_err(failed("write", path))
}

/// Where this workspace's snapshot lives; `None` for one that is no sandbox.
fn root_of(args: &Js) -> Option<String> {
    let id = args.prop("workspaceId").js_string();
    let data_dir = args.prop("dataDir").js_string();
    test(&SANDBOX_ID, &id).then(|| node_path::join(&[&data_dir, "repos", &id, "sandbox-plugins"]))
}

/// Saves the first request's snapshot; a retry never replaces its policy.
pub fn save(args: &Js) -> ToolResult {
    let root = root_of(args).ok_or_else(|| ToolError::new("Invalid sandbox workspace id"))?;
    let json = checked(&args.prop("snapshot"))?;
    make_dir(&root)?;
    let temporary = node_path::join(&[&root, &format!("snapshot-{}.tmp", random_uuid())]);
    let target = node_path::join(&[&root, "snapshot.json"]);
    let saved = create_file(&temporary, json.as_bytes(), 0o600, true).and_then(|()| {
        match fs::hard_link(&temporary, &target) {
            Err(error) if error.kind() == ErrorKind::AlreadyExists => Ok(()),
            linked => linked.map_err(failed("link", &target)),
        }
    });
    let removed = node_fs::remove_all(&temporary).map_err(ToolError::new);
    saved.and(removed).map(|()| Js::Undef)
}

fn write_files(root: &str, files: &Js) -> Result<(), ToolError> {
    for file in items(files) {
        let target = node_path::join(&[root, &file.prop("path").js_string()]);
        make_dir(&node_path::dirname(&target))?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(file.prop("content").js_string())
            .map_err(|error| ToolError::new(format!("{target}: {error}")))?;
        let mode = if file.prop("executable").truthy() { 0o755 } else { 0o644 };
        create_file(&target, &bytes, mode, false)?;
    }
    Ok(())
}

/// The plugin's folder under `prepared`, named after the plugin.
fn plugin_dir(prepared: &str, index: usize, plugin: &Js) -> (String, String) {
    let id = plugin.prop("id").js_string();
    let name = id.split('@').next().unwrap_or_default().to_owned();
    (node_path::join(&[prepared, "plugins", &index.to_string(), &name]), name)
}

fn manifest(dir: &str, name: &str) -> ToolResult {
    let manifest =
        read_plugin_manifest(dir, Some(name)).map_err(|error| ToolError::new(error.message))?;
    Js::parse(&manifest.stringify())
        .ok_or_else(|| ToolError::new("the plugin manifest is not JSON"))
}

/// Unpacks everything into `staging`; a plugin that is no plugin fails it.
async fn stage(snapshot: &Js, staging: &str, host: &impl Host) -> Result<(), ToolError> {
    for skill in items(&snapshot.prop("globalSkills")) {
        let dir = node_path::join(&[staging, "global", &skill.prop("name").js_string()]);
        write_files(&dir, &skill.prop("files"))?;
    }
    for (index, plugin) in items(&snapshot.prop("plugins")).iter().enumerate() {
        let (dir, name) = plugin_dir(staging, index, plugin);
        let source = plugin.prop("source");
        if is(&source.prop("kind"), "files") {
            write_files(&dir, &source.prop("files"))?;
        } else {
            host.call("plugins.download", vec![source, Js::str(&dir)]).await?;
        }
        manifest(&dir, &name)?;
    }
    create_file(&node_path::join(&[staging, "ready"]), b"", 0o644, false)
}

/// Unpacks the sandbox's snapshot, once, and answers what it holds;
/// undefined for a workspace that has none. Nothing half unpacked is ever
/// used: the work happens in a staging folder that then takes its place.
pub async fn prepare(args: &Js, host: &impl Host) -> ToolResult {
    let Some(root) = root_of(args) else { return Ok(Js::Undef) };
    let file = node_path::join(&[&root, "snapshot.json"]);
    let json = match fs::read(&file) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Js::Undef),
        Err(error) => return Err(failed("open", &file)(error)),
    };
    let snapshot = Js::parse(&json)
        .ok_or_else(|| ToolError::new("Sandbox plugin snapshot is not valid JSON"))?;
    checked(&snapshot)?;
    let prepared = node_path::join(&[&root, "prepared"]);
    if !Path::new(&prepared).join("ready").exists() {
        let staging = node_path::join(&[&root, &format!("staging-{}", random_uuid())]);
        make_dir(&staging)?;
        let moved = match stage(&snapshot, &staging, host).await {
            Ok(()) => node_fs::remove_all(&prepared)
                .map_err(ToolError::new)
                .and_then(|()| fs::rename(&staging, &prepared).map_err(failed("rename", &staging))),
            Err(error) => Err(error),
        };
        let removed = node_fs::remove_all(&staging).map_err(ToolError::new);
        moved.and(removed)?;
    }
    let mut plugins = Vec::new();
    for (index, plugin) in items(&snapshot.prop("plugins")).iter().enumerate() {
        let (dir, name) = plugin_dir(&prepared, index, plugin);
        let manifest = manifest(&dir, &name)?;
        let has_skills = !items(&manifest.prop("components").prop("skills")).is_empty();
        plugins.push(Js::obj(vec![
            ("id", plugin.prop("id")),
            ("dir", Js::Str(dir)),
            ("manifest", manifest),
            ("hasSkills", Js::Bool(has_skills)),
        ]));
    }
    Ok(Js::obj(vec![
        ("globalEnabled", snapshot.prop("globalEnabled")),
        ("globalDisabledSkills", snapshot.prop("globalDisabledSkills")),
        ("globalSkillsDir", Js::Str(node_path::join(&[&prepared, "global"]))),
        ("plugins", Js::Arr(plugins)),
    ]))
}
