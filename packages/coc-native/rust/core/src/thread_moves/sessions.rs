//! The AI provider's own files of a chat, which it needs to go on with the
//! conversation: packed on one server and put where the provider looks for
//! them on another.
//!
//! - Claude: `<config>/projects/<folder>/<id>.jsonl` and what sits beside it
//!   in `<id>/`. The folder's name is made from the chat's working directory.
//! - Codex: `<sessions>/<year>/<month>/<day>/rollout-<time>-<id>.jsonl`.
//! - Copilot: `<session-state>/<id>/`.
//!
//! A chat whose files are missing can't be moved: there is no way to go on
//! with less than the whole conversation.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::sandbox_manager::real_path;

/// Claude shortens the folder name of a longer path in a way of its own.
const CLAUDE_FOLDER_MAX: usize = 200;

/// Where a provider keeps its sessions on this computer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Store {
    /// The `projects` folder of Claude's settings folder.
    Claude(PathBuf),
    /// Codex's `sessions` folder.
    Codex(PathBuf),
    /// Copilot's `session-state` folder.
    Copilot(PathBuf),
}

impl Store {
    /// Copies the files of the session `id`, of a chat that works in `cwd`,
    /// into the new folder `to`.
    pub fn pack(&self, id: &str, cwd: &str, to: &Path) -> Result<(), String> {
        check_id(id)?;
        let failed = |error: io::Error| format!("The AI session can't be read: {error}");
        let missing = || format!("The AI session of a {} chat is missing", self.name());
        fs::create_dir_all(to).map_err(failed)?;
        match self {
            Store::Claude(projects) => {
                let log = format!("{id}.jsonl");
                // Other folders can hold copies from the chat's earlier stays here.
                let folder = projects.join(claude_folder(&real_path(cwd))?);
                if !folder.join(&log).is_file() {
                    return Err(missing());
                }
                fs::copy(folder.join(&log), to.join(&log)).map_err(failed)?;
                if folder.join(id).is_dir() {
                    copy_folder(&folder.join(id), &to.join(id)).map_err(failed)?;
                }
            }
            Store::Codex(sessions) => {
                let rollout = find_rollout(sessions, id, 3).map_err(failed)?.ok_or_else(missing)?;
                let path = rollout.strip_prefix(sessions).map_err(|error| error.to_string())?;
                copy_file(&rollout, &to.join(path)).map_err(failed)?;
            }
            Store::Copilot(state) => {
                if !state.join(id).join("events.jsonl").is_file() {
                    return Err(missing());
                }
                copy_folder(&state.join(id), &to.join(id)).map_err(failed)?;
            }
        }
        Ok(())
    }

    /// Puts what [`pack`](Self::pack) copied into `from` where the provider
    /// finds it for a chat that works in `cwd`. An older copy of the session,
    /// from before it moved away, is replaced.
    pub fn unpack(&self, id: &str, cwd: &str, from: &Path) -> Result<(), String> {
        check_id(id)?;
        let failed = |error: io::Error| format!("The AI session can't be written: {error}");
        match self {
            Store::Claude(projects) => {
                let folder = projects.join(claude_folder(&real_path(cwd))?);
                replace_folder(&from.join(id), &folder.join(id)).map_err(failed)?;
                let log = format!("{id}.jsonl");
                // Last: with it, Claude knows the session.
                copy_file(&from.join(&log), &folder.join(&log)).map_err(failed)
            }
            Store::Codex(sessions) => {
                let rollout = find_rollout(from, id, 3).map_err(failed)?;
                let rollout = rollout.ok_or("The packed AI session is empty")?;
                let path = rollout.strip_prefix(from).map_err(|error| error.to_string())?;
                copy_file(&rollout, &sessions.join(path)).map_err(failed)
            }
            Store::Copilot(state) => {
                replace_folder(&from.join(id), &state.join(id)).map_err(failed)
            }
        }
    }

    fn name(&self) -> &'static str {
        match self {
            Store::Claude(_) => "Claude",
            Store::Codex(_) => "Codex",
            Store::Copilot(_) => "Copilot",
        }
    }
}

/// The id becomes part of paths, and can come from another server.
fn check_id(id: &str) -> Result<(), String> {
    let plain = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_';
    if !id.is_empty() && id.bytes().all(plain) {
        return Ok(());
    }
    Err("Invalid AI session id".into())
}

/// Claude's name for the folder of the chats that work in `cwd`.
fn claude_folder(cwd: &str) -> Result<String, String> {
    // Claude counts UTF-16 units, so a character outside the BMP gives two.
    let dashes = |part: char| match part.is_ascii_alphanumeric() {
        true => part.to_string(),
        false => "-".repeat(part.len_utf16()),
    };
    let name: String = cwd.chars().map(dashes).collect();
    if name.len() > CLAUDE_FOLDER_MAX {
        return Err("The sandbox's folder has a path too long for Claude".into());
    }
    Ok(name)
}

fn entries(folder: &Path) -> io::Result<Vec<PathBuf>> {
    match fs::read_dir(folder) {
        Ok(listed) => listed.map(|entry| entry.map(|entry| entry.path())).collect(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error),
    }
}

/// The rollout of `id`, `depth` folders below `folder`.
fn find_rollout(folder: &Path, id: &str, depth: usize) -> io::Result<Option<PathBuf>> {
    let end = format!("-{id}.jsonl");
    for entry in entries(folder)? {
        let name = entry.file_name().unwrap_or_default().to_string_lossy();
        if depth == 0 {
            if name.starts_with("rollout-") && name.ends_with(&end) {
                return Ok(Some(entry));
            }
        } else if entry.is_dir() {
            if let Some(found) = find_rollout(&entry, id, depth - 1)? {
                return Ok(Some(found));
            }
        }
    }
    Ok(None)
}

/// Copies beside `to` first, so a copy that is cut off is never read.
fn copy_file(from: &Path, to: &Path) -> io::Result<()> {
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)?;
    }
    let part = beside(to, "part");
    fs::copy(from, &part)?;
    fs::rename(&part, to)
}

/// Everything in `from` but links, which could lead out of it, and locks.
fn copy_folder(from: &Path, to: &Path) -> io::Result<()> {
    fs::create_dir_all(to)?;
    for entry in entries(from)? {
        let Some(name) = entry.file_name() else { continue };
        let kind = fs::symlink_metadata(&entry)?.file_type();
        if kind.is_dir() {
            copy_folder(&entry, &to.join(name))?;
        } else if kind.is_file() && !name.to_string_lossy().ends_with(".lock") {
            fs::copy(&entry, to.join(name))?;
        }
    }
    Ok(())
}

/// Makes `to` a copy of `from`; gone when `from` is not there.
fn replace_folder(from: &Path, to: &Path) -> io::Result<()> {
    let part = beside(to, "part");
    remove(&part)?;
    if from.is_dir() {
        copy_folder(from, &part)?;
    }
    remove(to)?;
    match part.is_dir() {
        true => fs::rename(&part, to),
        false => Ok(()),
    }
}

fn remove(folder: &Path) -> io::Result<()> {
    match fs::remove_dir_all(folder) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

fn beside(path: &Path, ending: &str) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_owned();
    name.push(format!(".{ending}"));
    path.with_file_name(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "11111111-2222-4333-8444-555555555555";

    fn write(file: &Path, text: &str) {
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }

    fn read(file: &Path) -> String {
        fs::read_to_string(file).unwrap()
    }

    /// Two computers and the folder in between.
    fn places() -> (tempfile::TempDir, PathBuf, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let [from, to, packed] = ["from", "to", "packed"].map(|name| dir.path().join(name));
        (dir, from, to, packed)
    }

    #[test]
    fn a_claude_session_arrives_under_the_new_folders_name() {
        let (dir, from, to, packed) = places();
        // A copy from an earlier stay.
        write(&from.join(format!("-an-older-place/{ID}.jsonl")), "old");
        // On Windows the path, and so the name, starts with a drive.
        let old = claude_folder(&real_path("/old/place")).unwrap();
        assert!(old.ends_with("-old-place"));
        let old = from.join(old);
        write(&old.join(format!("{ID}.jsonl")), "history");
        write(&old.join(format!("{ID}/subagents/a.jsonl")), "helper");
        write(&old.join("other.jsonl"), "someone else's");
        Store::Claude(from).pack(ID, "/old/place", &packed).unwrap();

        let cwd = dir.path().join("sandboxes/sb_1/my app");
        fs::create_dir_all(&cwd).unwrap();
        let name = claude_folder(&real_path(cwd.to_str().unwrap())).unwrap();
        assert!(name.ends_with("-sandboxes-sb-1-my-app"));
        // A copy from before the session moved away.
        write(&to.join(&name).join(format!("{ID}.jsonl")), "old");
        write(&to.join(&name).join(format!("{ID}/old.txt")), "old");
        for _ in 0..2 {
            Store::Claude(to.clone()).unpack(ID, cwd.to_str().unwrap(), &packed).unwrap();
        }
        let folder = to.join(name);
        assert_eq!(read(&folder.join(format!("{ID}.jsonl"))), "history");
        assert_eq!(read(&folder.join(format!("{ID}/subagents/a.jsonl"))), "helper");
        assert_eq!(entries(&folder).unwrap().len(), 2);
        assert!(!folder.join(format!("{ID}/old.txt")).exists());
    }

    #[test]
    fn a_codex_session_keeps_its_day() {
        let (_dir, from, to, packed) = places();
        let path = format!("2026/12/24/rollout-2026-12-24T15-09-08-{ID}.jsonl");
        write(&from.join(&path), "history");
        write(&from.join("2026/12/23/rollout-2026-12-23T00-00-00-other.jsonl"), "x");
        Store::Codex(from).pack(ID, "/anywhere", &packed).unwrap();
        Store::Codex(to.clone()).unpack(ID, "/anywhere", &packed).unwrap();
        assert_eq!(read(&to.join(path)), "history");
        assert!(!to.join("2026/12/23").exists());
    }

    #[test]
    fn a_copilot_session_leaves_its_locks_behind() {
        let (_dir, from, to, packed) = places();
        write(&from.join(ID).join("events.jsonl"), "history");
        write(&from.join(ID).join("files/plan.md"), "plan");
        write(&from.join(ID).join(".workspace-fork.lock"), "");
        Store::Copilot(from).pack(ID, "/anywhere", &packed).unwrap();
        write(&to.join(ID).join("events.jsonl"), "old");
        Store::Copilot(to.clone()).unpack(ID, "/anywhere", &packed).unwrap();
        assert_eq!(read(&to.join(ID).join("events.jsonl")), "history");
        assert_eq!(read(&to.join(ID).join("files/plan.md")), "plan");
        assert_eq!(entries(&to.join(ID)).unwrap().len(), 2);
    }

    #[test]
    fn a_missing_session_is_refused() {
        let (_dir, from, _, packed) = places();
        for store in [Store::Claude(from.clone()), Store::Codex(from.clone()), Store::Copilot(from)]
        {
            let error = store.pack(ID, "/anywhere", &packed).unwrap_err();
            assert_eq!(error, format!("The AI session of a {} chat is missing", store.name()));
            assert_eq!(
                store.pack("../x", "/anywhere", &packed).unwrap_err(),
                "Invalid AI session id"
            );
        }
    }

    #[test]
    fn a_folder_name_claude_would_shorten_is_refused() {
        assert_eq!(claude_folder("/a.b/c_d é").unwrap(), "-a-b-c-d--");
        assert_eq!(claude_folder("/😀").unwrap(), "---");
        assert!(claude_folder(&"/a".repeat(100)).is_ok());
        assert!(claude_folder(&"/a".repeat(101)).is_err());
    }
}
