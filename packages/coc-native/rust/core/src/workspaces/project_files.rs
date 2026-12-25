//! A project's shared files: the `files/` folder in the project's own CoC
//! folder. Paths are relative to it, with forward slashes, and checked so that
//! nothing (`..`, absolute paths or a symlink pointing out) reaches outside.

use std::cmp::Ordering;
use std::fs::{self, Metadata};
use std::time::UNIX_EPOCH;

use super::{join, make_dir, write_file, OpError, Outcome};
use crate::forge_skills::node_fs;
use crate::forge_skills::node_path::{basename, dirname};
use crate::forge_utils::js_trim;
use crate::image_file::node_extname;
use crate::language_servers::runtimes::native::native_realpath;
use crate::providers::util::iso_from_millis;
use crate::ralph::json::Js;
use crate::repo_files::locale_compare;
use crate::repo_groups::values::normalize_file_path;

/// Largest file accepted by an upload.
pub const MAX_BYTES: usize = 50 * 1024 * 1024;

/// Most entries walked when summing storage, so a huge tree can't stall a request.
const STORAGE_WALK_MAX_ENTRIES: usize = 20_000;

fn invalid<T>(message: impl Into<String>) -> Result<T, OpError> {
    Err(OpError::new("path", message))
}

fn missing() -> OpError {
    OpError::new("missing", "File not found")
}

/// The Content-Type a project file is served with, by extension.
pub fn content_type(file: &str) -> &'static str {
    match node_extname(file).to_lowercase().as_str() {
        ".txt" | ".yaml" | ".yml" | ".ts" | ".js" | ".py" => "text/plain; charset=utf-8",
        ".md" => "text/markdown; charset=utf-8",
        ".json" => "application/json; charset=utf-8",
        ".csv" => "text/csv; charset=utf-8",
        ".html" | ".htm" => "text/html; charset=utf-8",
        ".svg" => "image/svg+xml",
        ".png" => "image/png",
        ".jpg" | ".jpeg" => "image/jpeg",
        ".gif" => "image/gif",
        ".webp" => "image/webp",
        ".pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

/// A checked path: where it is, and how it is named in the folder.
#[derive(Clone, Debug, PartialEq)]
pub struct Target {
    pub absolute: String,
    pub relative: String,
}

fn realpath_or_self(p: &str) -> String {
    native_realpath(p).unwrap_or_else(|| coc_base::workspace::node_path_resolve(cfg!(windows), p))
}

/// Resolves a relative path inside `root`; the empty path is the folder
/// itself. Refuses anything that is not a plain relative path, or whose
/// nearest existing ancestor leads (through symlinks) out of the folder.
pub fn resolve(root: &str, relative: &str) -> Result<Target, OpError> {
    let relative = if js_trim(relative).is_empty() {
        String::new()
    } else {
        match normalize_file_path(relative) {
            Some(path) => path,
            None => return invalid("Invalid path"),
        }
    };
    // One spelling of the folder, so the walk up below stops at it on Windows
    // even when it was given with forward slashes.
    let root = coc_base::workspace::node_path_resolve(cfg!(windows), root);
    let absolute = if relative.is_empty() {
        root.clone()
    } else {
        join(&root, &relative.split('/').collect::<Vec<_>>())
    };
    let real_root = realpath_or_self(&root);
    let mut probe = absolute.clone();
    while !node_fs::exists(&probe) && probe != root && dirname(&probe) != probe {
        probe = dirname(&probe);
    }
    let real_probe = realpath_or_self(&probe);
    let inside = real_probe
        .strip_prefix(&real_root)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with(std::path::MAIN_SEPARATOR));
    if !inside {
        return invalid("Path is outside the project files folder");
    }
    Ok(Target { absolute, relative })
}

/// `stat.mtime.toISOString()`.
fn modified_at(meta: &Metadata) -> String {
    let ms = meta.modified().map_or(0.0, |time| match time.duration_since(UNIX_EPOCH) {
        Ok(after) => after.as_secs_f64() * 1000.0,
        Err(before) => -before.duration().as_secs_f64() * 1000.0,
    });
    iso_from_millis(crate::devtunnel::js::round(ms) as i64)
}

fn entry(meta: &Metadata, relative: String, name: String) -> Js {
    let folder = meta.is_dir();
    let mut fields = vec![
        ("path", Js::Str(relative)),
        ("name", Js::Str(name)),
        ("type", Js::str(if folder { "folder" } else { "file" })),
    ];
    if meta.is_file() {
        fields.push(("size", Js::Num(meta.len() as f64)));
    }
    fields.push(("modifiedAt", Js::Str(modified_at(meta))));
    Js::obj(fields)
}

fn entry_for(target: &Target) -> Outcome {
    let meta = fs::metadata(&target.absolute)
        .map_err(|e| OpError::fs(&e, "stat", &target.absolute, None))?;
    Ok(entry(&meta, target.relative.clone(), basename(&target.absolute)))
}

/// A folder's entries: folders first, then files, each by name. A missing
/// folder is empty.
pub fn list(root: &str, relative: &str) -> Result<Vec<Js>, OpError> {
    let Target { absolute, relative: base } = resolve(root, relative)?;
    let dirents = match node_fs::read_dir(&absolute) {
        Ok(dirents) => dirents,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(OpError::fs(&e, "scandir", &absolute, None)),
    };
    let mut entries: Vec<(bool, String, Js)> = Vec::new();
    for dirent in dirents {
        let Ok(meta) = fs::metadata(join(&absolute, &[&dirent.name])) else { continue };
        if !meta.is_file() && !meta.is_dir() {
            continue;
        }
        let path =
            if base.is_empty() { dirent.name.clone() } else { format!("{base}/{}", dirent.name) };
        entries.push((meta.is_file(), dirent.name.clone(), entry(&meta, path, dirent.name)));
    }
    entries.sort_by(|a, b| match a.0.cmp(&b.0) {
        Ordering::Equal => locale_compare(&a.1, &b.1),
        folders_first => folders_first,
    });
    Ok(entries.into_iter().map(|(_, _, js)| js).collect())
}

/// Every entry under a folder, depth first, a folder before its contents.
fn walk(root: &str, relative: &str) -> Result<Vec<Js>, OpError> {
    let mut out = Vec::new();
    for item in list(root, relative)? {
        let folder = item.prop("type") == Js::str("folder");
        let path = item.prop("path").js_string();
        out.push(item);
        if folder {
            out.extend(walk(root, &path)?);
        }
    }
    Ok(out)
}

/// Bytes used under the folder (walk capped) and free bytes on its disk.
fn storage(root: &str) -> Js {
    let mut used = 0u64;
    let mut seen = 0;
    let mut stack = vec![root.to_owned()];
    while seen < STORAGE_WALK_MAX_ENTRIES {
        let Some(dir) = stack.pop() else { break };
        for dirent in node_fs::read_dir(&dir).unwrap_or_default() {
            seen += 1;
            if seen > STORAGE_WALK_MAX_ENTRIES {
                break;
            }
            let full = join(&dir, &[&dirent.name]);
            if dirent.is_dir {
                stack.push(full);
            } else if dirent.is_file {
                used += fs::metadata(full).map_or(0, |meta| meta.len());
            }
        }
    }
    let on_disk = if node_fs::exists(root) { root.to_owned() } else { dirname(root) };
    let free = crate::sandbox_manager::free_space(on_disk.as_ref()).ok();
    Js::obj(vec![("usedBytes", Js::Num(used as f64)), ("freeBytes", Js::opt_num(free))])
}

/// Writes a file, creating its folders. Refuses the folder itself and
/// existing folders.
pub fn write(root: &str, relative: &str, data: &[u8]) -> Outcome {
    if data.len() > MAX_BYTES {
        return invalid(format!("Files can be at most {} MB", MAX_BYTES / (1024 * 1024)));
    }
    make_dir(root)?;
    let target = resolve(root, relative)?;
    if target.relative.is_empty() {
        return invalid("A file path is required");
    }
    if node_fs::is_directory(&target.absolute) {
        return invalid("A folder with that name exists");
    }
    make_dir(&dirname(&target.absolute))?;
    write_file(&target.absolute, data)?;
    entry_for(&target)
}

/// Refuse text writes to an existing file that is not valid UTF-8.
pub fn check_text(root: &str, relative: &str) -> Result<(), OpError> {
    let target = resolve(root, relative)?;
    match fs::metadata(&target.absolute) {
        Ok(metadata) if !metadata.is_file() => return Ok(()),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(OpError::fs(&error, "stat", &target.absolute, None)),
    }
    match fs::read(&target.absolute) {
        Ok(bytes) if std::str::from_utf8(&bytes).is_err() => invalid("File is not UTF-8 text"),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(OpError::fs(&error, "open", &target.absolute, None)),
    }
}

/// Write text only when an existing file can be represented as UTF-8.
pub fn write_text(root: &str, relative: &str, content: &str) -> Outcome {
    check_text(root, relative)?;
    write(root, relative, content.as_bytes())
}

fn create_folder(root: &str, relative: &str) -> Outcome {
    make_dir(root)?;
    let target = resolve(root, relative)?;
    if target.relative.is_empty() {
        return invalid("A folder path is required");
    }
    if node_fs::exists(&target.absolute) && !node_fs::is_directory(&target.absolute) {
        return invalid("A file with that name exists");
    }
    make_dir(&target.absolute)?;
    entry_for(&target)
}

/// Renames or moves a file or folder. Refuses to overwrite and to move a
/// folder into itself.
fn move_entry(root: &str, from: &str, to: &str) -> Outcome {
    let source = resolve(root, from)?;
    let target = resolve(root, to)?;
    if source.relative.is_empty() || target.relative.is_empty() {
        return invalid("Both paths are required");
    }
    if !node_fs::exists(&source.absolute) {
        return Err(missing());
    }
    if target.relative != source.relative {
        if target.relative.starts_with(&format!("{}/", source.relative)) {
            return invalid("A folder cannot move into itself");
        }
        if node_fs::exists(&target.absolute) {
            return invalid("Something with that name already exists");
        }
        make_dir(&dirname(&target.absolute))?;
        fs::rename(&source.absolute, &target.absolute).map_err(|e| {
            OpError::fs(&e, "rename", &source.absolute, Some(target.absolute.as_str()))
        })?;
    }
    Ok(Js::obj(vec![("from", Js::Str(source.relative)), ("to", Js::Str(target.relative))]))
}

/// Deletes a file, or a folder with everything in it.
fn remove(root: &str, relative: &str) -> Outcome {
    let target = resolve(root, relative)?;
    if target.relative.is_empty() {
        return invalid("A path is required");
    }
    if !node_fs::exists(&target.absolute) {
        return Err(missing());
    }
    node_fs::remove_all(&target.absolute).map_err(|message| OpError::new("fs", message))?;
    Ok(Js::Str(target.relative))
}

/// A file's absolute path for reading; missing when it is not a file.
fn for_read(root: &str, relative: &str) -> Outcome {
    let target = resolve(root, relative)?;
    match fs::metadata(&target.absolute) {
        Ok(meta) if meta.is_file() => Ok(Js::obj(vec![
            ("absolute", Js::Str(target.absolute)),
            ("size", Js::Num(meta.len() as f64)),
        ])),
        _ => Err(missing()),
    }
}

/// The entry at a path; `undefined` for the folder itself and when nothing is
/// there.
fn find(root: &str, relative: &str) -> Outcome {
    let Target { relative, .. } = resolve(root, relative)?;
    if relative.is_empty() {
        return Ok(Js::Undef);
    }
    let parent = relative.rfind('/').map_or("", |i| &relative[..i]);
    let path = Js::str(&relative);
    let found = list(root, parent)?.into_iter().find(|item| item.prop("path") == path);
    Ok(found.unwrap_or(Js::Undef))
}

/// The chat context section for a project's files: where the folder is and
/// which files are pinned (named by path, never inlined). No listing, so the
/// block only changes when the pins do.
pub fn context_section(root: &str, pinned: &[String]) -> String {
    let mut lines = vec![
        format!("Project files: {root}"),
        "A folder shared by every chat in this project and kept after chats end. Look there for material the user or other threads left; save files that other threads or the user should keep (plans, specs, outputs) there.".to_owned(),
    ];
    if !pinned.is_empty() {
        lines.push(
            "Pinned files (the user pinned these for every chat; read them before you start):"
                .to_owned(),
        );
        lines.extend(
            pinned
                .iter()
                .map(|pin| format!("- {}", join(root, &pin.split('/').collect::<Vec<_>>()))),
        );
    }
    lines.join("\n")
}

/// Runs one operation on the folder; `op` names it.
pub fn run(root: &str, op: &Js) -> Outcome {
    let text = |key: &str| match op.get(key) {
        Some(Js::Str(value)) => value.clone(),
        _ => String::new(),
    };
    let path = text("path");
    match text("op").as_str() {
        "resolve" => resolve(root, &path).map(|target| {
            Js::obj(vec![
                ("absolute", Js::Str(target.absolute)),
                ("relative", Js::Str(target.relative)),
            ])
        }),
        "list" => list(root, &path).map(Js::Arr),
        "walk" => {
            let start = resolve(root, &path)?.relative;
            walk(root, &start).map(Js::Arr)
        }
        "find" => find(root, &path),
        "read" => for_read(root, &path),
        "storage" => Ok(storage(root)),
        "createFolder" => create_folder(root, &path),
        "move" => move_entry(root, &text("from"), &text("to")),
        "remove" => remove(root, &path),
        "contextSection" => {
            let pinned = match op.prop("pinned") {
                Js::Arr(items) => items.iter().map(Js::js_string).collect(),
                _ => Vec::new(),
            };
            Ok(Js::Str(context_section(root, &pinned)))
        }
        other => Err(OpError::new("error", format!("unknown project files operation {other}"))),
    }
}
