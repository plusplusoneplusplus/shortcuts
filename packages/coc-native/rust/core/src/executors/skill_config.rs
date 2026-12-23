//! The filesystem half of coc `server/executors/skill-config-resolver.ts` and
//! `effective-skills-resolver.ts`: the skill folder candidates under a
//! configured container, the OneDrive/CloudStorage auto-detected folders, the
//! project > plugin > Global precedence of same-named skills, the staged
//! folder of the winning skills every provider reads, and the diagnostic list
//! of the agent's skill search order.
//!
//! coc keeps what reads its stores (workspaces, preferences, repo groups) and
//! the existence checks that call back into the caller; it hands the folders
//! it found here. Paths follow Node's `path` for this host, and listings
//! Node's `readdir` order, so staged folder keys and answers read as the
//! TypeScript's did.

use std::cmp::Ordering;
use std::collections::HashSet;
use std::fs;
use std::io;
use std::time::SystemTime;

use coc_base::workspace::{ExecutionContext, Host};
use serde_json::{json, Map, Value as Json};
use sha2::{Digest, Sha256};

use crate::forge_skills::node_fs::{self, node_error};
use crate::forge_skills::node_path::{basename, dirname, is_absolute, join, normalize};

use super::js_trim;

/// Conventional subfolders probed under a user-supplied skill container.
pub const SKILL_ROOT_SUBDIRS: [&str; 2] = [".github/skills", "skills"];

/// `DEFAULT_SKILLS_SETTINGS.installPath`: a repo's own skill folder.
pub const REPO_SKILLS_INSTALL_PATH: &str = ".github/skills";

/// Marker a staged folder carries (`EFFECTIVE_SKILLS_MARKER`).
pub use crate::skills::effective::EFFECTIVE_SKILLS_MARKER;

const CLAUDE_PLUGIN_SUFFIX: &str = "-claude-plugin";
const MAX_STAGED_SKILL_FOLDERS: usize = 20;

// ============================================================================
// Folder candidates
// ============================================================================

/// `expandSkillFolderCandidates`: the base first, then its conventional
/// subfolders, without checking existence.
pub fn expand_skill_folder_candidates(base: &str) -> Vec<String> {
    let mut out = vec![base.to_owned()];
    out.extend(SKILL_ROOT_SUBDIRS.iter().map(|sub| join(&[base, sub])));
    out
}

/// `expandHomePath`: a leading `~` (alone, `~/` or `~\`) under `homedir`.
pub fn expand_home_path(folder: &str, homedir: &str) -> String {
    if folder == "~" {
        return homedir.to_owned();
    }
    if folder.starts_with("~/") || folder.starts_with("~\\") {
        return join(&[homedir, &folder[2..]]);
    }
    folder.to_owned()
}

/// One `readdir` entry with its `Dirent` kind (links not followed).
struct DirEntry {
    name: String,
    is_dir: bool,
    is_link: bool,
}

/// `fs.promises.readdir(dir, { withFileTypes: true })`: byte order on Unix
/// (libuv sorts), the filesystem's order on Windows.
fn read_dir_entries(dir: &str) -> io::Result<Vec<DirEntry>> {
    let mut entries = fs::read_dir(dir)?.collect::<io::Result<Vec<_>>>()?;
    if cfg!(not(windows)) {
        entries.sort_by_key(fs::DirEntry::file_name);
    }
    Ok(entries
        .into_iter()
        .map(|entry| {
            let kind = entry.file_type().ok();
            let is_link = kind.is_some_and(|t| t.is_symlink()) || is_reparse_point(&entry);
            DirEntry {
                name: entry.file_name().to_string_lossy().into_owned(),
                is_dir: !is_link && kind.is_some_and(|t| t.is_dir()),
                is_link,
            }
        })
        .collect())
}

#[cfg(windows)]
fn is_reparse_point(entry: &fs::DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    entry.metadata().is_ok_and(|m| m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
}

#[cfg(not(windows))]
fn is_reparse_point(_entry: &fs::DirEntry) -> bool {
    false
}

/// `~/Library/CloudStorage`, where macOS keeps the OneDrive roots.
pub fn onedrive_cloud_storage_dir(homedir: &str) -> String {
    join(&[homedir, "Library", "CloudStorage"])
}

/// The `OneDrive*` folders (or links) in the CloudStorage folder, in
/// `localeCompare` order.
pub fn list_onedrive_cloud_roots(cloud_storage_dir: &str) -> io::Result<Vec<String>> {
    let mut names: Vec<String> = read_dir_entries(cloud_storage_dir)?
        .into_iter()
        .filter(|e| (e.is_dir || e.is_link) && e.name.starts_with("OneDrive"))
        .map(|e| e.name)
        .collect();
    names.sort_by(|a, b| crate::repo_files::locale_compare(a, b));
    Ok(names)
}

/// Both conventional containers of `~/OneDrive`, `~/OneDrive - Microsoft`
/// and each listed CloudStorage root, deduplicated (case-insensitively on
/// Windows).
pub fn onedrive_skill_candidates(homedir: &str, cloud_roots: &[String]) -> Vec<String> {
    let cloud_storage = onedrive_cloud_storage_dir(homedir);
    let roots = ["OneDrive", "OneDrive - Microsoft"]
        .iter()
        .map(|v| join(&[homedir, v]))
        .chain(cloud_roots.iter().map(|name| join(&[&cloud_storage, name])));
    let mut seen = HashSet::new();
    let mut candidates = Vec::new();
    for root in roots {
        for sub in SKILL_ROOT_SUBDIRS {
            let candidate = normalize(&join(&[&root, sub]));
            let key = if cfg!(windows) { candidate.to_lowercase() } else { candidate.clone() };
            if seen.insert(key) {
                candidates.push(candidate);
            }
        }
    }
    candidates
}

/// `resolveDefaultOneDriveSkillDirs(homedir)` without a listing deadline; an
/// unlistable CloudStorage folder contributes nothing.
pub fn default_onedrive_skill_dirs(homedir: &str) -> Vec<String> {
    let roots = list_onedrive_cloud_roots(&onedrive_cloud_storage_dir(homedir)).unwrap_or_default();
    onedrive_skill_candidates(homedir, &roots)
}

// ============================================================================
// Effective skills
// ============================================================================

/// A skill candidate with its precedence layer and the folder it came from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillCandidate {
    pub name: String,
    pub skill_file_path: String,
    /// `project`, `plugin` or `global`.
    pub layer: String,
    pub source: String,
}

impl SkillCandidate {
    pub fn from_json(value: &Json) -> SkillCandidate {
        let text = |key: &str| value.get(key).and_then(Json::as_str).unwrap_or("").to_owned();
        SkillCandidate {
            name: text("name"),
            skill_file_path: text("skillFilePath"),
            layer: text("layer"),
            source: text("source"),
        }
    }

    pub fn to_json(&self) -> Json {
        json!({
            "name": self.name,
            "skillFilePath": self.skill_file_path,
            "layer": self.layer,
            "source": self.source,
        })
    }
}

fn layer_priority(layer: &str) -> u8 {
    match layer {
        "project" => 0,
        "plugin" => 1,
        "global" => 2,
        // `LAYER_PRIORITY[unknown]` is `undefined`, and a comparison with
        // `NaN` keeps the caller's order; no caller passes one.
        _ => 3,
    }
}

/// `resolveEffectiveSkills`: the first skill of each name in project >
/// plugin > global order, keeping the caller's order within a layer; the
/// rest are shadowed by the winner (index into `effective`).
pub fn resolve_effective_skills(
    candidates: &[SkillCandidate],
) -> (Vec<SkillCandidate>, Vec<(SkillCandidate, usize)>) {
    let mut ordered: Vec<&SkillCandidate> = candidates.iter().collect();
    ordered.sort_by_key(|c| layer_priority(&c.layer));
    let mut effective: Vec<SkillCandidate> = Vec::new();
    let mut shadowed = Vec::new();
    for candidate in ordered {
        match effective.iter().position(|w| w.name == candidate.name) {
            Some(winner) => shadowed.push((candidate.clone(), winner)),
            None => effective.push(candidate.clone()),
        }
    }
    (effective, shadowed)
}

/// The `{ effective, shadowed }` answer of `resolveEffectiveSkills`.
pub fn effective_skills_json(candidates: &[SkillCandidate]) -> Json {
    let (effective, shadowed) = resolve_effective_skills(candidates);
    json!({
        "effective": effective.iter().map(SkillCandidate::to_json).collect::<Vec<_>>(),
        "shadowed": shadowed_json(&effective, &shadowed),
    })
}

fn shadowed_json(effective: &[SkillCandidate], shadowed: &[(SkillCandidate, usize)]) -> Json {
    Json::Array(
        shadowed
            .iter()
            .map(|(candidate, winner)| {
                let mut entry = candidate.to_json();
                entry["shadowedBy"] = effective[*winner].to_json();
                entry
            })
            .collect(),
    )
}

/// The skills directly in a skill root: the root itself when it holds a
/// `SKILL.md`, else each subfolder holding one. Missing or unreadable roots
/// contribute nothing.
fn root_candidates(dir: &str, layer: &str, into: &mut Vec<SkillCandidate>) {
    let own = join(&[dir, "SKILL.md"]);
    if fs::metadata(&own).is_ok_and(|m| m.is_file()) {
        into.push(SkillCandidate {
            name: basename(dir),
            skill_file_path: own,
            layer: layer.to_owned(),
            source: dir.to_owned(),
        });
        return;
    }
    let Ok(entries) = read_dir_entries(dir) else { return };
    for entry in entries.into_iter().filter(|e| e.is_dir) {
        let skill_file_path = join(&[dir, &entry.name, "SKILL.md"]);
        if node_fs::exists(&skill_file_path) {
            into.push(SkillCandidate {
                name: entry.name,
                skill_file_path,
                layer: layer.to_owned(),
                source: dir.to_owned(),
            });
        }
    }
}

/// What the unified resolution found: the staged folder (`None` when no
/// skill exists in any layer) and the shadowed candidates.
pub struct UnifiedSkills {
    pub staged: Option<String>,
    pub shadowed: Json,
}

/// The unified branch of `resolveSkillConfig`: collect the candidates of the
/// project, plugin and (enabled) Global folders, resolve each name, and
/// stage the enabled winners under `data_dir`. A failed stage is an error;
/// falling back to the unfiltered folders would expose the skills it hides.
pub fn unified_skills(
    data_dir: &str,
    project_dirs: &[String],
    plugin_dirs: &[String],
    global_dirs: &[String],
    disabled: &[String],
) -> Result<UnifiedSkills, String> {
    let mut candidates = Vec::new();
    let mut visited = HashSet::new();
    for (dirs, layer) in
        [(project_dirs, "project"), (plugin_dirs, "plugin"), (global_dirs, "global")]
    {
        for dir in dirs {
            if visited.insert(dir.as_str()) {
                root_candidates(dir, layer, &mut candidates);
            }
        }
    }
    let disabled: HashSet<&str> = disabled.iter().map(String::as_str).collect();
    let (effective, shadowed) = resolve_effective_skills(&candidates);
    let shadowed_json = shadowed_json(&effective, &shadowed);
    if candidates.is_empty() {
        return Ok(UnifiedSkills { staged: None, shadowed: shadowed_json });
    }
    let winners: Vec<&SkillCandidate> =
        effective.iter().filter(|w| !disabled.contains(w.name.as_str())).collect();
    // Plugin skills that lost a name or are disabled stay inside their
    // plugin, which Claude loads whole.
    let mut shadowed_plugin_skills: Vec<String> = Vec::new();
    for candidate in shadowed.iter().map(|(c, _)| c).chain(candidates.iter()) {
        let hidden = candidate.layer == "plugin"
            && (disabled.contains(candidate.name.as_str())
                || shadowed.iter().any(|(s, _)| s.skill_file_path == candidate.skill_file_path));
        let dir = dirname(&candidate.skill_file_path);
        if hidden && !shadowed_plugin_skills.contains(&dir) {
            shadowed_plugin_skills.push(dir);
        }
    }
    let staged = stage_effective_skills(data_dir, &winners, &shadowed_plugin_skills)?;
    Ok(UnifiedSkills { staged: Some(staged), shadowed: shadowed_json })
}

// ============================================================================
// Staging
// ============================================================================

/// Link (Unix) or copy (Windows, where scanners skip junctions) into a path
/// that does not exist yet.
fn link_or_copy(target: &str, link: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        copy_tree(target, link)
    }
    #[cfg(not(windows))]
    {
        std::os::unix::fs::symlink(target, link)
            .map_err(|e| node_error(&e, "symlink", Some(target), Some(link)))
    }
}

/// `fs.promises.cp(source, dest, { recursive: true })`.
#[cfg(windows)]
fn copy_tree(source: &str, dest: &str) -> Result<(), String> {
    let meta =
        fs::symlink_metadata(source).map_err(|e| node_error(&e, "lstat", Some(source), None))?;
    if !meta.is_dir() {
        return fs::copy(source, dest)
            .map(|_| ())
            .map_err(|e| node_error(&e, "copyfile", Some(source), Some(dest)));
    }
    fs::create_dir_all(dest).map_err(|e| node_error(&e, "mkdir", Some(dest), None))?;
    let entries =
        read_dir_entries(source).map_err(|e| node_error(&e, "opendir", Some(source), None))?;
    for entry in entries {
        copy_tree(&join(&[source, &entry.name]), &join(&[dest, &entry.name]))?;
    }
    Ok(())
}

/// Content hash of skill folders; copies on Windows do not follow later
/// edits, so the staged key must.
#[cfg_attr(not(windows), allow(dead_code))]
fn hash_skill_folders(targets: &[&str]) -> Result<String, String> {
    fn walk(hash: &mut Sha256, dir: &str, relative: &str) -> Result<(), String> {
        let mut entries =
            read_dir_entries(dir).map_err(|e| node_error(&e, "scandir", Some(dir), None))?;
        entries.sort_by(|x, y| x.name.encode_utf16().cmp(y.name.encode_utf16()));
        for entry in entries {
            let full = join(&[dir, &entry.name]);
            let rel = format!("{relative}/{}", entry.name);
            let meta =
                fs::metadata(&full).map_err(|e| node_error(&e, "stat", Some(&full), None))?;
            if meta.is_dir() {
                hash.update(format!("d:{rel}\0").as_bytes());
                walk(hash, &full, &rel)?;
            } else {
                let bytes =
                    fs::read(&full).map_err(|e| node_error(&e, "open", Some(&full), None))?;
                hash.update(format!("f:{rel}\0").as_bytes());
                hash.update(&bytes);
                hash.update(b"\0");
            }
        }
        Ok(())
    }
    let mut hash = Sha256::new();
    for target in targets {
        walk(&mut hash, target, target)?;
    }
    Ok(format!("{:x}", hash.finalize()))
}

/// Publish what `build` makes at `final_path` unless it already exists. Built
/// in a temp sibling and renamed in, so a folder other turns may be reading
/// is never edited; losing the rename race means using the winner's
/// identical folder.
fn publish_once(
    final_path: &str,
    build: impl FnOnce(&str) -> Result<(), String>,
) -> Result<(), String> {
    if node_fs::exists(final_path) {
        return Ok(());
    }
    let random = uuid::Uuid::new_v4().simple().to_string();
    let temp = format!("{final_path}.tmp-{}-{}", std::process::id(), &random[..8]);
    let result = build(&temp).and_then(|()| match fs::rename(&temp, final_path) {
        Ok(()) => Ok(()),
        Err(_) if node_fs::exists(final_path) => Ok(()),
        Err(e) => Err(node_error(&e, "rename", Some(&temp), Some(final_path))),
    });
    let _ = node_fs::remove_all(&temp);
    result
}

fn mkdir_all(dir: &str) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| node_error(&e, "mkdir", Some(dir), None))
}

fn write_file(path: &str, text: &str) -> Result<(), String> {
    fs::write(path, text).map_err(|e| node_error(&e, "open", Some(path), None))
}

/// Stage the winning skill of each name as one folder (a link per skill),
/// keyed by a hash of the winners so equal resolutions share it, plus a
/// Claude plugin of the project and Global winners. Staging also runs when no
/// skill is enabled: the marker is what hides disabled and shadowed plugin
/// skills from Claude.
fn stage_effective_skills(
    data_dir: &str,
    winners: &[&SkillCandidate],
    shadowed_plugin_skills: &[String],
) -> Result<String, String> {
    let entries: Vec<(&str, &str, String)> = winners
        .iter()
        .map(|w| (w.name.as_str(), w.layer.as_str(), dirname(&w.skill_file_path)))
        .collect();
    let content_key = if cfg!(windows) {
        let targets: Vec<&str> = entries.iter().map(|(_, _, t)| t.as_str()).collect();
        hash_skill_folders(&targets)?
    } else {
        String::new()
    };
    let key = json!([
        entries.iter().map(|(n, l, t)| json!([n, l, t])).collect::<Vec<_>>(),
        shadowed_plugin_skills,
        content_key,
    ]);
    let digest = format!("{:x}", Sha256::digest(key.to_string().as_bytes()));
    let hash = &digest[..16];
    let root = join(&[data_dir, "skills-effective"]);
    let staged = join(&[&root, hash]);
    let claude = join(&[&root, &format!("{hash}{CLAUDE_PLUGIN_SUFFIX}")]);

    let stage = || -> Result<(), String> {
        mkdir_all(&root)?;
        let claude_entries: Vec<&(&str, &str, String)> =
            entries.iter().filter(|(_, layer, _)| *layer != "plugin").collect();
        if !claude_entries.is_empty() {
            publish_once(&claude, |temp| {
                mkdir_all(&join(&[temp, ".claude-plugin"]))?;
                mkdir_all(&join(&[temp, "skills"]))?;
                write_file(
                    &join(&[temp, ".claude-plugin", "plugin.json"]),
                    r#"{"name":"coc-skills","description":"Project and Global skills selected by CoC","version":"1.0.0"}"#,
                )?;
                for (name, _, target) in &claude_entries {
                    link_or_copy(target, &join(&[temp, "skills", name]))?;
                }
                Ok(())
            })?;
        }
        // The marker is written last, inside the temp folder, so a published
        // folder is complete.
        publish_once(&staged, |temp| {
            mkdir_all(temp)?;
            for (name, _, target) in &entries {
                link_or_copy(target, &join(&[temp, name]))?;
            }
            let mut marker = Map::new();
            marker.insert("version".into(), json!(1));
            if !claude_entries.is_empty() {
                marker.insert("claudePlugin".into(), json!(claude));
            }
            if !shadowed_plugin_skills.is_empty() {
                marker.insert("shadowedPluginSkills".into(), json!(shadowed_plugin_skills));
            }
            write_file(&join(&[temp, EFFECTIVE_SKILLS_MARKER]), &marker_text(&marker))
        })?;
        touch(&staged);
        prune_staged_skills(&root, hash);
        Ok(())
    };
    stage().map_err(|message| {
        format!(
            "Cannot stage the effective skills in \"{staged}\"; refusing to fall back to the unfiltered skill folders: {message}"
        )
    })?;
    Ok(staged)
}

/// The marker's JSON in the TypeScript's key order.
fn marker_text(marker: &Map<String, Json>) -> String {
    let mut out = String::from("{");
    for (i, key) in ["version", "claudePlugin", "shadowedPluginSkills"].iter().enumerate() {
        let Some(value) = marker.get(*key) else { continue };
        if i > 0 && out.len() > 1 {
            out.push(',');
        }
        out.push_str(&Json::String((*key).to_owned()).to_string());
        out.push(':');
        out.push_str(&value.to_string());
    }
    out.push('}');
    out
}

/// `fs.promises.utimes(dir, now, now)`, failures ignored.
fn touch(dir: &str) {
    let now = SystemTime::now();
    let times = fs::FileTimes::new().set_accessed(now).set_modified(now);
    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
        fs::OpenOptions::new().write(true).custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(dir)
    };
    #[cfg(not(windows))]
    let file = fs::File::open(dir);
    if let Ok(file) = file {
        let _ = file.set_times(times);
    }
}

/// Keep only the most recently used staged folders (and their Claude
/// plugins). Best effort: any failure stops the cleanup.
fn prune_staged_skills(root: &str, keep: &str) {
    let prune = || -> io::Result<()> {
        let mut dirs = Vec::new();
        for entry in read_dir_entries(root)? {
            if entry.is_dir && !entry.name.contains(CLAUDE_PLUGIN_SUFFIX) && entry.name != keep {
                let mtime = fs::metadata(join(&[root, &entry.name]))?.modified()?;
                dirs.push((entry.name, mtime));
            }
        }
        dirs.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(Ordering::Equal));
        for (name, _) in dirs.iter().skip(MAX_STAGED_SKILL_FOLDERS - 1) {
            for suffix in ["", CLAUDE_PLUGIN_SUFFIX, "-claude-plugin-mirrors"] {
                node_fs::remove_all(&join(&[root, &format!("{name}{suffix}")]))
                    .map_err(io::Error::other)?;
            }
        }
        Ok(())
    };
    let _ = prune();
}

// ============================================================================
// Diagnostics
// ============================================================================

/// The inputs of `resolveEffectiveSkillPaths`, as coc resolved them.
pub struct SkillPathsArgs<'a> {
    pub data_dir: Option<&'a str>,
    pub homedir: &'a str,
    /// Live repo-group members: `{ workspaceId, name?, rootPath }`.
    pub repo_group_members: &'a [Json],
    pub workspace_root_path: Option<&'a str>,
    pub extra_skill_folders: Option<&'a [Json]>,
    pub global_extra_folders: Option<&'a [Json]>,
    pub auto_detect_default_folders: bool,
    /// `getBundledSkillsPath()`, `None` when it threw.
    pub bundled_dir: Option<&'a str>,
}

/// Installed skill count: subfolders holding a `SKILL.md`.
fn count_installed_skills(dir: &str) -> usize {
    read_dir_entries(dir).map_or(0, |entries| {
        entries
            .iter()
            .filter(|e| e.is_dir && node_fs::exists(&join(&[dir, &e.name, "SKILL.md"])))
            .count()
    })
}

fn entry(source: &str, scope: &str, status: &str, path: &str) -> Map<String, Json> {
    let mut map = Map::new();
    map.insert("source".into(), json!(source));
    map.insert("scope".into(), json!(scope));
    map.insert("status".into(), json!(status));
    map.insert("path".into(), json!(path));
    map
}

/// `describeSkillDir`: available / no-skills / missing, with a skill count.
fn describe_skill_dir(path: &str, source: &str, scope: &str) -> Map<String, Json> {
    if !node_fs::exists(path) {
        return entry(source, scope, "missing", path);
    }
    let count = count_installed_skills(path);
    let mut map = entry(source, scope, if count > 0 { "available" } else { "no-skills" }, path);
    map.insert("skillCount".into(), json!(count));
    map
}

fn status_of(map: &Map<String, Json>) -> &str {
    map.get("status").and_then(Json::as_str).unwrap_or("")
}

/// `describeSkillFolderCandidates`: the populated candidates under a
/// supplied folder, else the existing ones, else the base's missing entry.
fn describe_skill_folder_candidates(
    base: &str,
    source: &str,
    scope: &str,
) -> Vec<Map<String, Json>> {
    let described: Vec<Map<String, Json>> = expand_skill_folder_candidates(base)
        .iter()
        .map(|c| describe_skill_dir(c, source, scope))
        .collect();
    let available: Vec<_> =
        described.iter().filter(|e| status_of(e) == "available").cloned().collect();
    if !available.is_empty() {
        return available;
    }
    let existing: Vec<_> =
        described.iter().filter(|e| status_of(e) != "missing").cloned().collect();
    if existing.is_empty() {
        vec![described[0].clone()]
    } else {
        existing
    }
}

fn with_configured(mut entries: Vec<Map<String, Json>>, folder: &str) -> Vec<Json> {
    for e in &mut entries {
        e.insert("configured".into(), json!(folder));
    }
    entries.into_iter().map(Json::Object).collect()
}

fn skipped(source: &str, scope: &str, folder: &str, note: &str) -> Json {
    let mut map = entry(source, scope, "skipped", folder);
    map.insert("configured".into(), json!(folder));
    map.insert("note".into(), json!(note));
    Json::Object(map)
}

fn is_wsl_path(host: &Host, path: &str) -> bool {
    matches!(host.resolve_context(Some(path)), ExecutionContext::Wsl { .. })
}

/// A configured folder entry worth looking at: a string with non-space text.
fn folder_text(value: &Json) -> Option<&str> {
    value.as_str().filter(|s| !js_trim(s).is_empty())
}

/// `resolveEffectiveSkillPaths`: the agent's skill search order as
/// diagnostic entries — repo-group members, repo-local, managed Global,
/// configured Global extras, per-repo extras, auto-detected OneDrive (only
/// when present) and bundled.
pub fn effective_skill_paths(args: &SkillPathsArgs) -> Vec<Json> {
    let host = Host::current();
    let mut entries: Vec<Json> = Vec::new();

    for member in args.repo_group_members {
        let root_path = member.get("rootPath").and_then(Json::as_str).unwrap_or("");
        let Ok(path) =
            host.resolve_path_for_host_filesystem(root_path, &[REPO_SKILLS_INSTALL_PATH])
        else {
            continue;
        };
        let mut map = describe_skill_dir(&path, "repo-group-member", "workspace");
        map.insert("sourceRepoId".into(), member.get("workspaceId").cloned().unwrap_or(Json::Null));
        if let Some(name) = member.get("name").and_then(Json::as_str).filter(|n| !n.is_empty()) {
            map.insert("sourceRepoName".into(), json!(name));
        }
        entries.push(Json::Object(map));
    }

    if let Some(root) = args.workspace_root_path.filter(|r| !r.is_empty()) {
        if let Ok(path) = host.resolve_path_for_host_filesystem(root, &[REPO_SKILLS_INSTALL_PATH]) {
            entries.push(Json::Object(describe_skill_dir(&path, "repo", "workspace")));
        }
    }

    if let Some(data_dir) = args.data_dir.filter(|d| !d.is_empty()) {
        let path = join(&[data_dir, "skills"]);
        entries.push(Json::Object(describe_skill_dir(&path, "managed-global", "global")));
    }

    for folder in args.global_extra_folders.unwrap_or_default().iter().filter_map(folder_text) {
        let expanded = expand_home_path(folder, args.homedir);
        if !(is_absolute(&expanded) || is_wsl_path(&host, &expanded)) {
            entries.push(skipped(
                "configured",
                "global",
                folder,
                "Global extra folders must be absolute paths",
            ));
            continue;
        }
        match host.resolve_path_for_host_filesystem(&expanded, &[]) {
            Ok(path) => entries.extend(with_configured(
                describe_skill_folder_candidates(&path, "configured", "global"),
                folder,
            )),
            Err(_) => {
                entries.push(skipped("configured", "global", folder, "Path could not be resolved"))
            }
        }
    }

    if let (Some(root), Some(extras)) =
        (args.workspace_root_path.filter(|r| !r.is_empty()), args.extra_skill_folders)
    {
        for folder in extras.iter().filter_map(folder_text) {
            let path = if is_absolute(folder) || is_wsl_path(&host, folder) {
                host.resolve_path_for_host_filesystem(folder, &[])
            } else {
                host.resolve_path_for_host_filesystem(root, &[folder])
            };
            match path {
                Ok(path) => entries.extend(with_configured(
                    describe_skill_folder_candidates(&path, "repo-extra", "workspace"),
                    folder,
                )),
                Err(_) => entries.push(skipped(
                    "repo-extra",
                    "workspace",
                    folder,
                    "Path could not be resolved",
                )),
            }
        }
    }

    if args.auto_detect_default_folders {
        let candidates = default_onedrive_skill_dirs(args.homedir);
        for chunk in candidates.chunks(SKILL_ROOT_SUBDIRS.len()) {
            let root = dirname(&chunk[chunk.len() - 1]);
            let existing: Vec<Json> = chunk
                .iter()
                .map(|c| describe_skill_dir(c, "auto-detected", "global"))
                .filter(|e| status_of(e) != "missing")
                .map(Json::Object)
                .collect();
            if !existing.is_empty() {
                entries.extend(existing);
            } else if node_fs::exists(&root) {
                let mut map = entry("auto-detected", "global", "skipped", &chunk[0]);
                map.insert(
                    "note".into(),
                    json!("OneDrive root exists but has neither .github/skills nor skills folder"),
                );
                entries.push(Json::Object(map));
            }
        }
    }

    if let Some(bundled) = args.bundled_dir {
        entries.push(Json::Object(describe_skill_dir(bundled, "bundled", "global")));
    }

    entries
}
