//! Changes to one task file or folder. Paths are relative to a task folder;
//! markdown files of the repo outside it can be read, written, renamed and
//! given a status too.

use std::fs;
use std::io::ErrorKind;

use regress::Regex;

use super::{
    is_within, missing, on, refuse, stat, stat_or, TaskRepo, OUTSIDE_TASKS, SETTINGS_FILE,
};
use crate::dreams::now_millis;
use crate::forge_skills::node_fs::{exists, node_error, read_dir, remove_all};
use crate::forge_utils::js_trim;
use crate::notes_files::Failure;
use crate::notes_fs::{js_round, unix_millis_f64};

const MAX_READ_BYTES: u64 = 4 * 1024 * 1024;
const STATUSES: [&str; 4] = ["pending", "in-progress", "done", "future"];
const DEFAULT_EXTRA_FOLDER: &str = ".vscode/tasks";

#[derive(Clone, Debug, PartialEq)]
pub struct TaskText {
    pub content: String,
    /// `stat.mtimeMs`.
    pub mtime: f64,
    pub invalid_utf8: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum WriteOutcome {
    /// Written; the new `stat.mtimeMs`.
    Written(f64),
    /// The file changed since the caller read it: the file as it is now.
    Conflict(TaskText),
}

/// Where an item ended up, relative to its task folder.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ItemPath {
    pub path: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TaskFolderSettings {
    /// Extra task folders, relative to the repo or absolute.
    pub folder_paths: Vec<String>,
    /// `folder_paths` is the `.vscode/tasks` default, not a saved setting.
    pub is_default: bool,
    pub task_root_path: String,
}

fn mtime(path: &str) -> Result<f64, Failure> {
    let modified = stat(path).and_then(|m| m.modified()).map_err(on("stat", path));
    Ok(unix_millis_f64(modified.map_err(Failure::Io)?))
}

fn is_markdown(path: &str) -> bool {
    path.to_lowercase().ends_with(".md")
}

/// `path`, or with a timestamp before its extension when something is there.
fn free_path(repo: &TaskRepo, path: String) -> String {
    if !exists(&path) {
        return path;
    }
    let ext = repo.np().extname(&path);
    format!("{}-{}{ext}", &path[..path.len() - ext.len()], now_millis())
}

fn copy_recursive(repo: &TaskRepo, from: &str, to: &str) -> Result<(), String> {
    if !stat(from).map_err(on("stat", from))?.is_dir() {
        return crate::forge_skills::node_fs::copy_file(from, to);
    }
    fs::create_dir_all(to).map_err(on("mkdir", to))?;
    for entry in read_dir(from).map_err(on("scandir", from))? {
        let np = repo.np();
        copy_recursive(repo, &np.join(&[from, &entry.name]), &np.join(&[to, &entry.name]))?;
    }
    Ok(())
}

/// `content` with `status:` set in its frontmatter, which is added when the
/// text has none.
pub(super) fn with_status(content: &str, status: &str) -> String {
    let frontmatter = content
        .strip_prefix("---\n")
        .and_then(|rest| rest.find("\n---").map(|end| (&rest[..end], &rest[end..])));
    let Some((frontmatter, after)) = frontmatter else {
        return format!("---\nstatus: {status}\n---\n{content}");
    };
    // JavaScript's line rules: `\s*` may reach over a line break.
    let line = Regex::with_flags(r"^status:\s*.+$", "m").expect("a valid pattern");
    let changed = match line.find(frontmatter) {
        Some(found) => {
            let range = found.range();
            format!("{}status: {status}{}", &frontmatter[..range.start], &frontmatter[range.end..])
        }
        None => format!("{frontmatter}\nstatus: {status}"),
    };
    format!("---\n{changed}{after}")
}

impl TaskRepo {
    /// `target` as a path relative to `folder`, when it is inside it.
    fn relative_inside(&self, folder: &str, target: &str) -> Result<String, Failure> {
        let relative = self.np().relative(folder, target);
        match self.inside(folder, &relative) {
            Some(_) => Ok(relative),
            None => Err(refuse(403, OUTSIDE_TASKS)),
        }
    }

    /// An item of the repo's own task folder, or a markdown file of the repo.
    fn item(&self, tasks_folder: &str, item_path: &str) -> Result<String, Failure> {
        if item_path.is_empty() {
            return Err(refuse(400, "Missing required field: path"));
        }
        self.inside(tasks_folder, item_path)
            .or_else(|| self.inside(&self.root_path, item_path).filter(|p| p.ends_with(".md")))
            .ok_or_else(|| refuse(403, "Access denied: path is outside workspace"))
    }

    /// `root` is a configured task folder, or a folder in the repo or a
    /// trusted one.
    pub fn read(&self, file_path: &str, root: &str) -> Result<TaskText, Failure> {
        if file_path.is_empty() {
            return Err(refuse(400, "Missing required query parameter: path"));
        }
        let task_root = self.primary_root();
        let np = self.np();
        let folder =
            if root.is_empty() { task_root.clone() } else { np.resolve(&[&self.root_path, root]) };
        if !root.is_empty()
            && !is_within(&folder, &self.root_path)
            && !self.is_trusted(&folder)
            && self.matching_root(root).is_none()
        {
            return Err(refuse(403, OUTSIDE_TASKS));
        }
        let path = np.resolve(&[&folder, file_path]);
        // What `write` accepts can be read back.
        let repo_markdown = is_markdown(&path) && is_within(&path, &self.root_path);
        if !is_within(&path, &folder)
            && !self.is_trusted(&path)
            && !is_within(&path, &task_root)
            && !repo_markdown
        {
            return Err(refuse(403, OUTSIDE_TASKS));
        }
        let meta = stat_or(&path, "File not found", "Failed to read file")?;
        if !meta.is_file() {
            return Err(refuse(404, "Not a file"));
        }
        if meta.len() > MAX_READ_BYTES {
            return Err(refuse(400, "File too large (max 4MB)"));
        }
        let mtime = mtime(&path)?;
        let bytes = fs::read(&path).map_err(on("open", &path)).map_err(Failure::Io)?;
        let invalid_utf8 = std::str::from_utf8(&bytes).is_err();
        let content = String::from_utf8_lossy(&bytes).into_owned();
        Ok(TaskText { content, mtime, invalid_utf8 })
    }

    /// The existing file a write means: under the named root, then the
    /// repo's own, then any configured one, then a markdown file of the repo.
    fn write_target(&self, file_path: &str, root: &str) -> Result<String, Failure> {
        let named = (!root.is_empty())
            .then(|| self.matching_root(root))
            .flatten()
            .and_then(|folder| self.inside(&folder, file_path));
        if let Some(path) = named {
            return Ok(path);
        }
        // `all_roots` starts with the repo's own.
        self.all_roots()
            .iter()
            .filter_map(|r| self.inside(&r.absolute_path, file_path))
            .find(|path| exists(path))
            .or_else(|| self.inside(&self.root_path, file_path).filter(|p| is_markdown(p)))
            .ok_or_else(|| refuse(403, OUTSIDE_TASKS))
    }

    /// Replace an existing file; nothing is created. With `expected_mtime`,
    /// a file that changed since is left alone.
    pub fn write(
        &self,
        file_path: &str,
        content: &str,
        expected_mtime: Option<f64>,
        root: &str,
    ) -> Result<WriteOutcome, Failure> {
        if file_path.is_empty() {
            return Err(refuse(400, "Missing required field: path"));
        }
        let path = self.write_target(file_path, root)?;
        if !stat_or(&path, "File not found", "Failed to access file")?.is_file() {
            return Err(refuse(400, "Path is not a file"));
        }
        let bytes = fs::read(&path).map_err(on("open", &path)).map_err(Failure::Io)?;
        let current_content =
            String::from_utf8(bytes).map_err(|_| refuse(400, "File is not UTF-8 text"))?;
        if let Some(expected) = expected_mtime {
            let current = mtime(&path)?;
            if js_round(current) != js_round(expected) {
                return Ok(WriteOutcome::Conflict(TaskText {
                    content: current_content,
                    mtime: current,
                    invalid_utf8: false,
                }));
            }
        }
        fs::write(&path, content)
            .map_err(on("open", &path))
            .map_err(|e| refuse(500, format!("Failed to write file: {e}")))?;
        Ok(WriteOutcome::Written(mtime(&path)?))
    }

    pub fn create_folder(&self, parent: &str, name: &str) -> Result<ItemPath, Failure> {
        let name = js_trim(name);
        if name.is_empty() {
            return Err(refuse(400, "Missing required field: name"));
        }
        let tasks = self.primary_root();
        let parent = self.inside(&tasks, parent).ok_or_else(|| refuse(403, OUTSIDE_TASKS))?;
        let folder = self.np().join(&[&parent, name]);
        let path = self.relative_inside(&tasks, &folder)?;
        fs::create_dir_all(&folder)
            .map_err(on("mkdir", &folder))
            .map_err(|e| refuse(500, format!("Failed to create folder: {e}")))?;
        Ok(ItemPath { path, name: name.to_owned() })
    }

    /// A pending task named `<name>.md`, or `<name>.<docType>.md`.
    pub fn create_task(
        &self,
        folder: &str,
        name: &str,
        doc_type: Option<&str>,
    ) -> Result<ItemPath, Failure> {
        let name = js_trim(name);
        if name.is_empty() {
            return Err(refuse(400, "Missing required field: name"));
        }
        let tasks = self.primary_root();
        let dir = self.inside(&tasks, folder).ok_or_else(|| refuse(403, OUTSIDE_TASKS))?;
        let file_name = match doc_type.filter(|t| !t.is_empty()) {
            Some(doc_type) => format!("{name}.{doc_type}.md"),
            None => format!("{name}.md"),
        };
        let file = self.np().join(&[&dir, &file_name]);
        let path = self.relative_inside(&tasks, &file)?;
        if exists(&file) {
            return Err(refuse(409, "File already exists"));
        }
        fs::create_dir_all(&dir)
            .map_err(on("mkdir", &dir))
            .and_then(|()| {
                fs::write(&file, format!("---\nstatus: pending\n---\n\n# {name}\n"))
                    .map_err(on("open", &file))
            })
            .map_err(|e| refuse(500, format!("Failed to create task: {e}")))?;
        Ok(ItemPath { path, name: name.to_owned() })
    }

    /// Rename in place, keeping the extension; a document group
    /// (`name.docType.md`) moves with every member.
    pub fn rename(&self, item_path: &str, new_name: &str) -> Result<ItemPath, Failure> {
        let tasks = self.primary_root();
        let path = self.item(&tasks, item_path)?;
        let name = js_trim(new_name);
        if name.is_empty() {
            return Err(refuse(400, "Missing required field: newName"));
        }
        if name.contains(['/', '\\', ':', '*', '?', '<', '>', '|']) {
            return Err(refuse(400, "New name contains invalid characters: / \\ : * ? < > |"));
        }
        // Double quotes are invalid on Windows: keep them as single quotes.
        let name = name.replace('"', "'");
        let meta = stat(&path).map_err(|e| {
            if missing(&e) {
                refuse(404, "File or folder not found")
            } else {
                refuse(500, format!("Failed to rename: {}", on("stat", &path)(e)))
            }
        })?;
        let np = self.np();
        let dir = np.dirname(&path);
        let done =
            |target: &str| ItemPath { path: np.relative(&tasks, target), name: name.clone() };
        let rename = |from: &str, to: &str| {
            fs::rename(from, to)
                .map_err(|e| Failure::Io(node_error(&e, "rename", Some(from), Some(to))))
        };
        let single = |target: String, taken: &str| {
            self.relative_inside(&tasks, &target)?;
            if exists(&target) {
                return Err(refuse(409, taken));
            }
            rename(&path, &target)?;
            Ok(done(&target))
        };

        if meta.is_dir() {
            let taken = "A file or folder with that name already exists";
            return single(np.join(&[&dir, &name]), taken);
        }
        let file_name = np.basename(&path);
        let ext = np.extname(&file_name);
        // A name without an extension counts as having no document type.
        let stem = if ext.is_empty() { "" } else { &file_name[..file_name.len() - ext.len()] };
        let Some((group, doc_type)) = stem.split_once('.') else {
            return single(
                np.join(&[&dir, &format!("{name}{ext}")]),
                "A file with that name already exists",
            );
        };
        let entries = read_dir(&dir).map_err(on("scandir", &dir)).map_err(Failure::Io)?;
        let members = |group: &str| {
            let prefix = format!("{group}.");
            entries
                .iter()
                .map(|e| e.name.as_str())
                .filter(|n| n.starts_with(&prefix) && n.ends_with(".md"))
                .collect::<Vec<_>>()
        };
        if !members(&name).is_empty() {
            return Err(refuse(409, "A document group with that name already exists"));
        }
        for member in members(group) {
            let to = format!("{name}{}", &member[group.len()..]);
            rename(&np.join(&[&dir, member]), &np.join(&[&dir, &to]))?;
        }
        Ok(done(&np.join(&[&dir, &format!("{name}.{doc_type}{ext}")])))
    }

    pub fn set_status(&self, item_path: &str, status: &str) -> Result<(), Failure> {
        let path = self.item(&self.primary_root(), item_path)?;
        if !STATUSES.contains(&status) {
            let valid = STATUSES.join(", ");
            return Err(refuse(400, format!("Invalid status. Must be one of: {valid}")));
        }
        if !stat_or(&path, "File not found", "Failed to access file")?.is_file() {
            return Err(refuse(400, "Status can only be set on files"));
        }
        let bytes = fs::read(&path).map_err(on("open", &path)).map_err(Failure::Io)?;
        let content =
            String::from_utf8(bytes).map_err(|_| refuse(400, "File is not UTF-8 text"))?;
        fs::write(&path, with_status(&content, status))
            .map_err(on("open", &path))
            .map_err(|e| refuse(500, format!("Failed to update status: {e}")))
    }

    pub fn remove(&self, item_path: &str, root: &str) -> Result<(), Failure> {
        if item_path.is_empty() {
            return Err(refuse(400, "Missing required field: path"));
        }
        let path = self
            .inside(&self.named_root(root)?, item_path)
            .ok_or_else(|| refuse(403, OUTSIDE_TASKS))?;
        let failed = |e: String| refuse(500, format!("Failed to delete: {e}"));
        let meta = stat(&path).map_err(|e| {
            if missing(&e) {
                refuse(404, "File or folder not found")
            } else {
                failed(on("stat", &path)(e))
            }
        })?;
        if meta.is_dir() {
            remove_all(&path).map_err(failed)
        } else {
            fs::remove_file(&path).map_err(on("unlink", &path)).map_err(failed)
        }
    }

    /// Move an item into a folder of this repo's task root, or of `other`'s.
    /// A name already taken there gets a timestamp.
    pub fn move_item(
        &self,
        source_path: &str,
        destination_folder: &str,
        other: Option<&TaskRepo>,
    ) -> Result<ItemPath, Failure> {
        if source_path.is_empty() {
            return Err(refuse(400, "Missing required field: sourcePath"));
        }
        let np = self.np();
        let dest_root = other.unwrap_or(self).primary_root();
        let source = self
            .inside(&self.primary_root(), source_path)
            .ok_or_else(|| refuse(403, "Access denied: source path is outside tasks folder"))?;
        let dest = if destination_folder.is_empty() {
            dest_root.clone()
        } else {
            self.inside(&dest_root, destination_folder).ok_or_else(|| {
                refuse(403, "Access denied: destination path is outside tasks folder")
            })?
        };

        stat_or(&source, "Source file or folder not found", "Failed to access source")?;
        match stat(&dest) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => return Err(refuse(400, "Destination is not a directory")),
            Err(e) if !missing(&e) => return Err(refuse(500, "Failed to access destination")),
            // Another repo's task root is created on the first move into it.
            Err(_) if other.is_some() && dest == dest_root => {
                fs::create_dir_all(&dest).map_err(on("mkdir", &dest)).map_err(Failure::Io)?;
            }
            Err(_) => return Err(refuse(404, "Destination folder not found")),
        }

        if other.is_none() {
            if dest == np.dirname(&source) {
                return Err(refuse(400, "Source is already in the destination folder"));
            }
            if is_within(&dest, &source) {
                return Err(refuse(400, "Cannot move a folder into itself or its descendant"));
            }
        }
        let target = np.join(&[&dest, &np.basename(&source)]);
        if self.relative_inside(&dest_root, &target).is_err() {
            return Err(refuse(403, "Access denied: target path is outside tasks folder"));
        }
        let target = free_path(self, target);
        if let Err(e) = fs::rename(&source, &target) {
            if e.kind() != ErrorKind::CrossesDevices {
                let e = node_error(&e, "rename", Some(&source), Some(&target));
                return Err(refuse(500, format!("Failed to move: {e}")));
            }
            copy_recursive(self, &source, &target)
                .and_then(|()| remove_all(&source))
                .map_err(|e| refuse(500, format!("Failed to move (cross-device): {e}")))?;
        }
        Ok(ItemPath { path: np.relative(&dest_root, &target), name: np.basename(&target) })
    }

    /// Move an item into the root's `archive` folder, or back out of it, at
    /// the same relative path. Returns its new path, with forward slashes.
    pub fn archive(&self, item_path: &str, archived: bool, root: &str) -> Result<String, Failure> {
        if item_path.is_empty() {
            return Err(refuse(400, "Missing required field: path"));
        }
        let np = self.np();
        let tasks = self.named_root(root)?;
        let archive = np.join(&[&tasks, "archive"]);
        let path = self.inside(&tasks, item_path).ok_or_else(|| refuse(403, OUTSIDE_TASKS))?;
        stat_or(&path, "File or folder not found", "Failed to access path")?;
        let target = if archived {
            np.join(&[&archive, &np.relative(&tasks, &path)])
        } else {
            let relative = np.relative(&archive, &path);
            if relative.starts_with("..") {
                return Err(refuse(400, "Path is not inside the archive folder"));
            }
            np.join(&[&tasks, &relative])
        };
        let target = free_path(self, target);
        let parent = np.dirname(&target);
        fs::create_dir_all(&parent)
            .map_err(on("mkdir", &parent))
            .and_then(|()| {
                fs::rename(&path, &target)
                    .map_err(|e| node_error(&e, "rename", Some(&path), Some(&target)))
            })
            .map_err(|e| {
                let verb = if archived { "archive" } else { "unarchive" };
                refuse(500, format!("Failed to {verb}: {e}"))
            })?;
        Ok(np.relative(&tasks, &target).replace('\\', "/"))
    }

    pub fn settings(&self) -> TaskFolderSettings {
        let saved = self.saved_folder_paths();
        // Until something is saved, `.vscode/tasks` is an extra folder when it exists.
        let default_folder = self.np().join(&[&self.root_path, ".vscode", "tasks"]);
        let is_default = saved.is_none() && stat(&default_folder).is_ok_and(|m| m.is_dir());
        TaskFolderSettings {
            folder_paths: if is_default {
                vec![DEFAULT_EXTRA_FOLDER.to_owned()]
            } else {
                saved.unwrap_or_default()
            },
            is_default,
            task_root_path: self.primary_root(),
        }
    }

    /// Save the extra task folders, which must be in the repo or a trusted folder.
    pub fn save_folder_paths(&self, folder_paths: &[String]) -> Result<(), Failure> {
        let np = self.np();
        for path in folder_paths {
            if js_trim(path).is_empty() {
                return Err(refuse(400, "Each folderPath must be a non-empty string"));
            }
            let absolute = np.resolve(&[&self.root_path, path]);
            if !is_within(&absolute, &self.root_path) && !self.is_trusted(&absolute) {
                return Err(refuse(403, format!("Path outside trusted directories: {path}")));
            }
        }
        let dir = np.join(&[&self.data_dir, "repos", &self.workspace_id]);
        let file = np.join(&[&dir, SETTINGS_FILE]);
        let text =
            serde_json::to_string_pretty(&serde_json::json!({ "folderPaths": folder_paths }))
                .map_err(|e| Failure::Io(e.to_string()))?;
        fs::create_dir_all(&dir)
            .map_err(on("mkdir", &dir))
            .and_then(|()| fs::write(&file, text).map_err(on("open", &file)))
            .map_err(Failure::Io)
    }
}

#[cfg(test)]
mod tests {
    use super::with_status;

    #[test]
    fn a_status_change_keeps_dollar_signs_in_the_frontmatter() {
        // The TypeScript used the frontmatter as a replacement pattern, so
        // `$1` in it inserted the frontmatter again.
        assert_eq!(
            with_status("---\nstatus: pending\ncost: $100 $& $$\n---\nbody", "done"),
            "---\nstatus: done\ncost: $100 $& $$\n---\nbody"
        );
    }
}
