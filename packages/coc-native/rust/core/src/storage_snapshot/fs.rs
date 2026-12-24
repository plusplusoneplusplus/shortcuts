//! The Node `fs` calls the storage domains made, with Node's error messages.

use std::fs;
use std::io::Read;

use crate::forge_skills::node_fs::{self, node_error};
use crate::forge_skills::node_path;

use super::json::{JsJson, ParseError};

/// `fs.existsSync(path)`.
pub fn exists(path: &str) -> bool {
    node_fs::exists(path)
}

/// snapshot-fs `isDirectory`: exists and is a directory, never throws.
pub fn is_directory(path: &str) -> bool {
    node_fs::is_directory(path)
}

/// `fs.readFileSync(path, 'utf-8')` and its Node error message.
pub fn read_text(path: &str) -> Result<String, String> {
    if is_directory(path) {
        return Err("EISDIR: illegal operation on a directory, read".to_owned());
    }
    let mut file = fs::File::open(path).map_err(|e| node_error(&e, "open", Some(path), None))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(|e| node_error(&e, "read", None, None))?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// What `JSON.parse(fs.readFileSync(path, 'utf-8'))` did.
pub enum ReadJson {
    Value(JsJson),
    /// `readFileSync` threw this message.
    ReadError(String),
    /// `JSON.parse` threw on this text.
    BadJson(String),
}

pub fn read_json(path: &str) -> ReadJson {
    match read_text(path) {
        Err(message) => ReadJson::ReadError(message),
        Ok(text) => match JsJson::parse(&text) {
            Ok(value) => ReadJson::Value(value),
            Err(ParseError::Syntax | ParseError::TooDeep) => ReadJson::BadJson(text),
        },
    }
}

/// `fs.readdirSync(dir)` names in JavaScript's default `.sort()` order
/// (UTF-16 code units).
pub fn read_dir_sorted(dir: &str) -> Result<Vec<String>, String> {
    let mut names: Vec<String> = node_fs::read_dir(dir)
        .map_err(|e| node_error(&e, "scandir", Some(dir), None))?
        .into_iter()
        .map(|entry| entry.name)
        .collect();
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    Ok(names)
}

/// coc's `atomicWriteJson`: parent created when missing, the text written to
/// `<file>.tmp`, then renamed over `<file>`.
pub fn atomic_write_text(file: &str, text: &str) -> Result<(), String> {
    let tmp = format!("{file}.tmp");
    let dir = node_path::dirname(file);
    if !exists(&dir) {
        fs::create_dir_all(&dir).map_err(|e| node_error(&e, "mkdir", Some(&dir), None))?;
    }
    fs::write(&tmp, text.as_bytes()).map_err(|e| node_error(&e, "open", Some(&tmp), None))?;
    fs::rename(&tmp, file).map_err(|e| node_error(&e, "rename", Some(&tmp), Some(file)))
}

/// Wait for the changes other processes and threads make under the lock file
/// `path`; held until dropped.
pub fn lock_file(path: &str) -> Result<fs::File, String> {
    let dir = node_path::dirname(path);
    fs::create_dir_all(&dir).map_err(|e| node_error(&e, "mkdir", Some(&dir), None))?;
    // Not `append`: Windows refuses to lock a file opened only for that.
    let file = fs::File::options().create(true).truncate(false).write(true).open(path);
    let file = file.and_then(|file| file.lock().map(|()| file));
    file.map_err(|e| node_error(&e, "lock", Some(path), None))
}

/// `atomicWriteJson(file, value)` where `undefined` (`None`) makes
/// `writeFileSync` throw after the directory was made.
pub fn atomic_write_json(file: &str, value: Option<&JsJson>) -> Result<(), String> {
    match value {
        Some(value) => atomic_write_text(file, &value.stringify_pretty()),
        None => {
            let dir = node_path::dirname(file);
            if !exists(&dir) {
                fs::create_dir_all(&dir).map_err(|e| node_error(&e, "mkdir", Some(&dir), None))?;
            }
            Err("The \"data\" argument must be of type string or an instance of Buffer, TypedArray, or DataView. Received undefined".to_owned())
        }
    }
}

/// `fs.unlinkSync(path)`'s Node error message.
pub fn unlink(path: &str) -> Result<(), String> {
    fs::remove_file(path).map_err(|e| node_error(&e, "unlink", Some(path), None))
}

/// `fs.unlinkSync(path)` that also reports whether it failed for `ENOENT`.
pub fn unlink_missing_ok(path: &str) -> Result<(), String> {
    match fs::remove_file(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        other => other.map_err(|e| node_error(&e, "unlink", Some(path), None)),
    }
}

/// `fs.rmSync(path, { recursive: true, force: true })`.
pub fn remove_all(path: &str) -> Result<(), String> {
    node_fs::remove_all(path)
}
