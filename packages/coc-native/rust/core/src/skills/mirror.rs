//! Copies the bundled skills installed in CoC's global skills folder into the
//! folder a provider loads its own skills from.
//!
//! A marker file tells CoC's copies from the user's own files. The user's are
//! left alone; CoC's are replaced only by a newer version.

use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

use crate::forge_skills::bundled::version_from_file;
use crate::forge_skills::node_fs::{copy_file, exists, node_error, read_dir, remove_all};
use crate::forge_skills::node_path::{dirname, join, resolve};
use crate::forge_utils::version::compare_versions;

/// How a provider keeps its skills.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Layout {
    /// Each `SKILL.md` as `<name>.md`, marked by `.coc-<name>.json` beside it
    /// (Claude's slash commands).
    Commands,
    /// Each skill's whole folder, marked by `.coc-skill.json` inside it (Codex).
    Folders,
}

impl Layout {
    fn target(self, dir: &str, name: &str) -> String {
        match self {
            Layout::Commands => join(&[dir, &format!("{name}.md")]),
            Layout::Folders => join(&[dir, name]),
        }
    }

    fn marker(self, dir: &str, name: &str) -> String {
        match self {
            Layout::Commands => join(&[dir, &format!(".coc-{name}.json")]),
            Layout::Folders => join(&[dir, name, ".coc-skill.json"]),
        }
    }

    /// The file that carries the copy's version.
    fn version_file(self, target: &str) -> String {
        match self {
            Layout::Commands => target.to_owned(),
            Layout::Folders => join(&[target, "SKILL.md"]),
        }
    }

    fn copy(self, source: &str, to: &str) -> Result<(), String> {
        match self {
            Layout::Commands => copy_file(&join(&[source, "SKILL.md"]), to),
            Layout::Folders => copy_tree(source, to, false),
        }
    }
}

/// What happened to a skill that was not simply left alone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Mirrored {
    Copied,
    Updated,
    Failed(String),
}

/// Mirror every skill folder in `skills_dir` into `dir`, and report the ones
/// that changed or failed. A missing `skills_dir` has nothing to mirror.
pub fn mirror_skills(
    layout: Layout,
    skills_dir: &str,
    dir: &str,
) -> Result<Vec<(String, Mirrored)>, String> {
    if !exists(skills_dir) {
        return Ok(Vec::new());
    }
    let entries =
        read_dir(skills_dir).map_err(|e| node_error(&e, "scandir", Some(skills_dir), None))?;
    Ok(entries
        .into_iter()
        .filter(|entry| entry.is_dir && entry.name != ".system")
        .filter_map(|entry| {
            let done = mirror_skill(layout, skills_dir, dir, &entry.name);
            Some((entry.name, done.unwrap_or_else(|error| Some(Mirrored::Failed(error)))?))
        })
        .collect())
}

fn mirror_skill(
    layout: Layout,
    skills_dir: &str,
    dir: &str,
    name: &str,
) -> Result<Option<Mirrored>, String> {
    let source = join(&[skills_dir, name]);
    let skill_file = join(&[&source, "SKILL.md"]);
    if !exists(&skill_file) {
        return Err("Source skill does not exist".to_owned());
    }
    fs::create_dir_all(dir).map_err(|e| node_error(&e, "mkdir", Some(dir), None))?;
    let version = version_from_file(&skill_file);
    let target = layout.target(dir, name);
    let outcome = if !exists(&target) {
        Mirrored::Copied
    } else if has_marker(&layout.marker(dir, name)) && is_newer(&version, layout, &target) {
        Mirrored::Updated
    } else {
        return Ok(None);
    };
    install(layout, &source, dir, name, version.as_deref())?;
    Ok(Some(outcome))
}

fn is_newer(version: &Option<String>, layout: Layout, target: &str) -> bool {
    let installed = version_from_file(&layout.version_file(target));
    match (version, installed) {
        (Some(ours), Some(theirs)) => compare_versions(ours, &theirs) == Some(1),
        _ => false,
    }
}

fn has_marker(file: &str) -> bool {
    let Some(marker) =
        fs::read(file).ok().and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
    else {
        return false;
    };
    marker["source"] == "coc-bundled" && marker["name"].as_str().is_some_and(|n| !n.is_empty())
}

/// Copy beside the target, swap it in with a rename, then write the marker.
fn install(
    layout: Layout,
    source: &str,
    dir: &str,
    name: &str,
    version: Option<&str>,
) -> Result<(), String> {
    let target = layout.target(dir, name);
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis());
    let temp = join(&[dir, &format!(".{name}.tmp.{now}")]);
    let swapped = layout.copy(source, &temp).and_then(|()| remove_all(&target)).and_then(|()| {
        fs::rename(&temp, &target).map_err(|e| node_error(&e, "rename", Some(&temp), Some(&target)))
    });
    if swapped.is_err() {
        let _ = remove_all(&temp);
    }
    swapped?;
    let version =
        version.map_or(String::new(), |v| format!(",\n  \"version\": {}", Value::from(v)));
    let file = layout.marker(dir, name);
    let name = Value::from(name);
    let text = format!("{{\n  \"source\": \"coc-bundled\",\n  \"name\": {name}{version}\n}}");
    fs::write(&file, text).map_err(|e| node_error(&e, "open", Some(&file), None))
}

/// `fs.cpSync(source, to, { recursive: true })` into a new folder: links stay
/// links, pointing at the absolute path they resolved to unless
/// `verbatim_links`.
pub(crate) fn copy_tree(source: &str, to: &str, verbatim_links: bool) -> Result<(), String> {
    fs::create_dir_all(to).map_err(|e| node_error(&e, "mkdir", Some(to), None))?;
    let entries = read_dir(source).map_err(|e| node_error(&e, "scandir", Some(source), None))?;
    for entry in entries {
        let from = join(&[source, &entry.name]);
        let dest = join(&[to, &entry.name]);
        if entry.is_dir {
            copy_tree(&from, &dest, verbatim_links)?;
        } else if entry.is_file {
            copy_file(&from, &dest)?;
        } else {
            copy_link(&from, &dest, verbatim_links)?;
        }
    }
    Ok(())
}

/// Copy a link; anything else that is no file or folder is left out.
fn copy_link(from: &str, dest: &str, verbatim: bool) -> Result<(), String> {
    let Ok(link) = fs::read_link(from) else { return Ok(()) };
    let resolved = resolve(&dirname(from), &[&link.to_string_lossy()]);
    let link = if verbatim { link.to_string_lossy().into_owned() } else { resolved.clone() };
    symlink(Path::new(&link), Path::new(dest), Path::new(&resolved))
        .map_err(|e| node_error(&e, "symlink", Some(&link), Some(dest)))
}

/// `fs.cp(from, dest, { recursive: true })` of a file, folder or link to a
/// path that is not there yet.
pub(crate) fn copy_entry(from: &str, dest: &str) -> Result<(), String> {
    let kind = fs::symlink_metadata(from)
        .map_err(|e| node_error(&e, "lstat", Some(from), None))?
        .file_type();
    if kind.is_dir() {
        copy_tree(from, dest, false)
    } else if kind.is_file() {
        copy_file(from, dest)
    } else {
        copy_link(from, dest, false)
    }
}

#[cfg(unix)]
fn symlink(to: &Path, link: &Path, _resolved: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(to, link)
}

#[cfg(windows)]
fn symlink(to: &Path, link: &Path, resolved: &Path) -> std::io::Result<()> {
    if resolved.is_dir() {
        std::os::windows::fs::symlink_dir(to, link)
    } else {
        std::os::windows::fs::symlink_file(to, link)
    }
}
