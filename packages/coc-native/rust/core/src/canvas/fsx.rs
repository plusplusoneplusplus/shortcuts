//! Filesystem pieces of the canvas store with Node's semantics where they
//! show: error texts and classes, sorted `readdirSync`, staged commits
//! (temp files renamed into place), stale-temp sweeping, and the managed-path
//! guard that refuses to delete through a symlink.

use std::fs;
use std::io::{self, ErrorKind, Read};
use std::path::Path;
use std::time::{Duration, SystemTime};

use crate::forge_skills::node_fs::node_error;

/// Prefix marking a partially-written file no reader looks at.
pub const CANVAS_TEMP_PREFIX: &str = ".tmp-";
/// A staging file this old belongs to a dead writer.
const STALE_TEMP_AGE: Duration = Duration::from_secs(5 * 60);

pub fn is_canvas_temp_name(name: &str) -> bool {
    name.starts_with(CANVAS_TEMP_PREFIX)
}

/// A thrown JavaScript error: its class name, Node `code`, and message.
#[derive(Clone, Debug, PartialEq)]
pub struct Failure {
    pub class: &'static str,
    pub code: Option<String>,
    pub message: String,
}

impl Failure {
    pub fn error(message: impl Into<String>) -> Self {
        Failure { class: "Error", code: None, message: message.into() }
    }

    pub fn class(class: &'static str, message: impl Into<String>) -> Self {
        Failure { class, code: None, message: message.into() }
    }

    /// A failed `fs` call, worded like Node's.
    pub fn io(error: &io::Error, syscall: &str, path: &str, dest: Option<&str>) -> Self {
        let message = node_error(error, syscall, Some(path), dest);
        let code = message
            .split_once(": ")
            .map(|(head, _)| head)
            .filter(|head| {
                !head.is_empty()
                    && head
                        .bytes()
                        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
            })
            .map(str::to_owned);
        Failure { class: "Error", code, message }
    }

    /// ENOENT / ENOTDIR: the file is simply not there.
    pub fn is_absent(&self) -> bool {
        matches!(self.code.as_deref(), Some("ENOENT") | Some("ENOTDIR"))
    }
}

/// `path.join` for this platform.
pub fn join(parts: &[&str]) -> String {
    coc_base::workspace::node_path_join(cfg!(windows), parts)
}

pub fn dirname(path: &str) -> String {
    Path::new(path).parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| ".".into())
}

pub fn basename(path: &str) -> String {
    Path::new(path).file_name().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default()
}

/// `fs.existsSync`.
pub fn exists(path: &str) -> bool {
    fs::metadata(path).is_ok()
}

/// `fs.readdirSync(dir)`: names, byte-sorted except on Windows.
pub fn read_dir(dir: &str) -> Result<Vec<String>, Failure> {
    let entries = fs::read_dir(dir).map_err(|e| Failure::io(&e, "scandir", dir, None))?;
    let mut names = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|e| Failure::io(&e, "scandir", dir, None))?;
        names.push(entry.file_name().to_string_lossy().into_owned());
    }
    if cfg!(not(windows)) {
        names.sort();
    }
    Ok(names)
}

/// `fs.readFileSync(path, 'utf-8')` (invalid UTF-8 decodes lossily).
pub fn read_text(path: &str) -> Result<String, Failure> {
    let bytes = fs::read(path)
        .map_err(|e| Failure::io(&e, if is_dir_error(&e) { "read" } else { "open" }, path, None))?;
    Ok(match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
    })
}

fn is_dir_error(error: &io::Error) -> bool {
    error.kind() == ErrorKind::IsADirectory
}

/// The first `limit` bytes of a file, decoded lossily.
pub fn read_head(path: &str, limit: usize) -> Result<String, Failure> {
    let mut file = fs::File::open(path).map_err(|e| Failure::io(&e, "open", path, None))?;
    let mut buffer = vec![0u8; limit];
    let mut filled = 0;
    while filled < limit {
        match file.read(&mut buffer[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == ErrorKind::Interrupted => {}
            Err(e) => return Err(Failure::io(&e, "read", path, None)),
        }
    }
    Ok(String::from_utf8_lossy(&buffer[..filled]).into_owned())
}

pub fn mkdir_p(dir: &str) -> Result<(), Failure> {
    fs::create_dir_all(dir).map_err(|e| Failure::io(&e, "mkdir", dir, None))
}

pub fn rename(from: &str, to: &str) -> Result<(), Failure> {
    fs::rename(from, to).map_err(|e| Failure::io(&e, "rename", from, Some(to)))
}

pub fn unlink(path: &str) -> Result<(), Failure> {
    fs::remove_file(path).map_err(|e| Failure::io(&e, "unlink", path, None))
}

fn random_hex8() -> String {
    let id = uuid::Uuid::new_v4();
    id.as_bytes()[..4].iter().map(|b| format!("{b:02x}")).collect()
}

fn temp_path_for(target: &str) -> String {
    join(&[
        &dirname(target),
        &format!("{CANVAS_TEMP_PREFIX}{}-{}", basename(target), random_hex8()),
    ])
}

/// Write one file through a temp and a rename.
pub fn write_file_atomic(path: &str, data: &[u8]) -> Result<(), Failure> {
    let tmp = temp_path_for(path);
    fs::write(&tmp, data).map_err(|e| Failure::io(&e, "open", &tmp, None))?;
    rename(&tmp, path)
}

/// File writes prepared as temps and renamed into place in staging order.
#[derive(Default)]
pub struct StagedCommit {
    files: Vec<(String, String)>,
    committed: bool,
}

impl StagedCommit {
    pub fn stage(&mut self, target: &str, data: &[u8]) -> Result<(), Failure> {
        mkdir_p(&dirname(target))?;
        let tmp = temp_path_for(target);
        fs::write(&tmp, data).map_err(|e| Failure::io(&e, "open", &tmp, None))?;
        self.files.push((tmp, target.to_owned()));
        Ok(())
    }

    pub fn commit(&mut self) -> Result<(), Failure> {
        if self.committed {
            return Ok(());
        }
        self.committed = true;
        for (tmp, target) in &self.files {
            rename(tmp, target)?;
        }
        Ok(())
    }

    pub fn rollback(&mut self) {
        for (tmp, _) in self.files.drain(..) {
            let _ = fs::remove_file(tmp);
        }
    }

    /// Commit, or discard the temps and fail.
    pub fn commit_or_rollback(mut self) -> Result<(), Failure> {
        let result = self.commit();
        if result.is_err() {
            self.rollback();
        }
        result
    }
}

/// Delete staging files older than five minutes; failures go to `report`.
pub fn cleanup_stale_temps(dir: &str, mut report: impl FnMut(&str, Failure)) {
    let Ok(entries) = read_dir(dir) else { return };
    let cutoff = SystemTime::now().checked_sub(STALE_TEMP_AGE);
    for entry in entries {
        if !is_canvas_temp_name(&entry) {
            continue;
        }
        let full = join(&[dir, &entry]);
        let result = fs::metadata(&full)
            .map_err(|e| Failure::io(&e, "stat", &full, None))
            .and_then(|meta| {
                let fresh = match (meta.modified(), cutoff) {
                    (Ok(modified), Some(cutoff)) => modified > cutoff,
                    _ => false,
                };
                if fresh {
                    Ok(())
                } else {
                    unlink(&full)
                }
            });
        if let Err(error) = result {
            report(&entry, error);
        }
    }
}

/// `assertManagedPath`: `target` lies strictly inside `data_dir` and no
/// existing component on the way is a symlink.
pub fn assert_managed_path(data_dir: &str, target: &str) -> Result<(), Failure> {
    let win32 = cfg!(windows);
    let root = coc_base::workspace::node_path_resolve(win32, data_dir);
    let absolute = coc_base::workspace::node_path_resolve(win32, target);
    let host = coc_base::workspace::Host::current();
    if !host.is_within_directory(&absolute, &root) || absolute == root {
        return Err(Failure::error("Managed path escapes data directory"));
    }
    let sep = if win32 { '\\' } else { '/' };
    let relative = absolute.get(root.len()..).unwrap_or("").trim_start_matches(sep);
    let mut cursor = root.clone();
    for segment in relative.split(sep) {
        cursor = join(&[&cursor, segment]);
        match fs::symlink_metadata(&cursor) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(Failure::error("Managed path contains a symlink"));
            }
            Ok(_) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => break,
            Err(e) => return Err(Failure::io(&e, "lstat", &cursor, None)),
        }
    }
    Ok(())
}

/// `removeManagedPath`: the guard, then `rmSync(target, { recursive, force })`.
pub fn remove_managed_path(data_dir: &str, target: &str) -> Result<(), Failure> {
    assert_managed_path(data_dir, target)?;
    match fs::symlink_metadata(target) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(Failure::io(&e, "rm", target, None)),
        Ok(meta) if meta.is_dir() => {
            fs::remove_dir_all(target).map_err(|e| Failure::io(&e, "rm", target, None))
        }
        Ok(_) => fs::remove_file(target).map_err(|e| Failure::io(&e, "rm", target, None)),
    }
}
