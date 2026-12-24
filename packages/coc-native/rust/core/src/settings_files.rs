//! Writes of the settings files: `config.yaml`, `<dataDir>/preferences.json`
//! and `<dataDir>/repos/<workspaceId>/preferences.json`.
//!
//! Any process may read them: a write replaces a file atomically and nothing
//! is cached. One process owns the writes (`settings` in
//! `coc_base::store_owner`), and each is a compare-and-swap on the text the
//! change was computed from, so no change undoes another one.

use std::fs;
use std::sync::Mutex;

use crate::forge_skills::node_fs::{exists, node_error, read_text};
use crate::forge_skills::node_path::dirname;

static WRITES: Mutex<()> = Mutex::new(());

/// The file's text; `None` when it does not exist.
pub fn current_text(file_path: &str) -> Result<Option<String>, String> {
    exists(file_path)
        .then(|| read_text(file_path))
        .transpose()
        .map_err(|e| node_error(&e, "open", Some(file_path), None))
}

/// Replace `file_path` with what `change` makes of its text (`None`: it does
/// not exist). Only for the process that owns the writes.
pub fn change(file_path: &str, change: impl FnOnce(Option<&str>) -> String) -> Result<(), String> {
    try_change(file_path, |text| Ok::<_, std::convert::Infallible>(change(text)))
        .map(|changed| changed.unwrap_or_else(|never| match never {}))
}

/// [`change`] for a change that may refuse: then nothing is written, and the
/// inner `Err` says why. The outer `Err` is a failed read or write.
pub fn try_change<E>(
    file_path: &str,
    change: impl FnOnce(Option<&str>) -> Result<String, E>,
) -> Result<Result<(), E>, String> {
    let _writing = WRITES.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    match change(current_text(file_path)?.as_deref()) {
        Ok(text) => write_atomic(file_path, &text).map(Ok),
        Err(refused) => Ok(Err(refused)),
    }
}

/// Replace `file_path` with `content` if it still holds `expected` (`None`: it
/// does not exist). Answers whether it did.
pub fn swap(file_path: &str, expected: Option<&str>, content: &str) -> Result<bool, String> {
    let _writing = WRITES.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if current_text(file_path)?.as_deref() != expected {
        return Ok(false);
    }
    write_atomic(file_path, content)?;
    Ok(true)
}

/// `mkdir -p` the parent, write a temporary file beside it, rename that over the
/// file. Each write has its own, so two at once both succeed and the last wins.
pub fn write_atomic(file_path: &str, text: &str) -> Result<(), String> {
    let dir = dirname(file_path);
    fs::create_dir_all(&dir).map_err(|e| node_error(&e, "mkdir", Some(&dir), None))?;
    let tmp = format!("{file_path}.{}.tmp", uuid::Uuid::new_v4().simple());
    let written = fs::write(&tmp, text.as_bytes())
        .map_err(|e| node_error(&e, "open", Some(&tmp), None))
        .and_then(|()| {
            fs::rename(&tmp, file_path)
                .map_err(|e| node_error(&e, "rename", Some(&tmp), Some(file_path)))
        });
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    // Windows may refuse to replace a file that another write is replacing.
    #[cfg(unix)]
    #[test]
    fn writes_at_the_same_time_all_succeed_and_leave_one_file() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("kept.json");
        let file = file.to_str().unwrap();
        std::thread::scope(|scope| {
            for writer in 0..8 {
                scope.spawn(move || {
                    for _ in 0..100 {
                        write_atomic(file, &writer.to_string()).unwrap();
                    }
                });
            }
        });
        assert_eq!(read_text(file).unwrap().len(), 1);
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 1);
    }

    #[test]
    fn a_change_of_outdated_text_is_not_written() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("new").join("config.yaml");
        let file = file.to_str().unwrap();
        assert_eq!(swap(file, Some(""), "a"), Ok(false));
        assert!(!exists(file));
        assert_eq!(swap(file, None, "a: 1\n"), Ok(true));
        assert_eq!(swap(file, None, "b: 1\n"), Ok(false));
        assert_eq!(swap(file, Some("b: 1\n"), "b: 2\n"), Ok(false));
        assert_eq!(read_text(file).unwrap(), "a: 1\n");
        assert_eq!(swap(file, Some("a: 1\n"), "é\r\n"), Ok(true));
        assert_eq!(swap(file, Some("é\r\n"), ""), Ok(true));
        assert_eq!(swap(file, Some(""), "c"), Ok(true));
    }

    #[test]
    fn simultaneous_changes_are_all_kept() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("preferences.json").to_str().unwrap().to_owned();
        std::thread::scope(|scope| {
            for i in 0..8 {
                let file = &file;
                scope.spawn(move || loop {
                    let current = exists(file).then(|| read_text(file).unwrap());
                    let next = format!("{}{i}", current.as_deref().unwrap_or_default());
                    if swap(file, current.as_deref(), &next).unwrap() {
                        break;
                    }
                });
            }
        });
        let mut kept: Vec<char> = read_text(&file).unwrap().chars().collect();
        kept.sort_unstable();
        assert_eq!(kept.iter().collect::<String>(), "01234567");
    }
}
