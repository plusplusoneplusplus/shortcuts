//! The Node `fs` calls forge's skills code made, with Node's semantics where
//! they show: `existsSync` follows links, `readdirSync` lists names in libuv's
//! byte order (Unix), `readFileSync(.., 'utf-8')` decodes lossily, and errors
//! read like Node's (`ENOENT: no such file or directory, open '<path>'`).

use std::fs;
use std::io::{self, ErrorKind};

/// libuv's code and description for an OS error.
pub fn uv_code(error: &io::Error) -> Option<(&'static str, &'static str)> {
    #[cfg(unix)]
    if let Some(raw) = error.raw_os_error() {
        let found = match raw {
            libc::ENOENT => ("ENOENT", "no such file or directory"),
            libc::EACCES => ("EACCES", "permission denied"),
            libc::EISDIR => ("EISDIR", "illegal operation on a directory"),
            libc::ENOTDIR => ("ENOTDIR", "not a directory"),
            libc::EEXIST => ("EEXIST", "file already exists"),
            libc::EPERM => ("EPERM", "operation not permitted"),
            libc::ENOTEMPTY => ("ENOTEMPTY", "directory not empty"),
            libc::ELOOP => ("ELOOP", "too many symbolic links encountered"),
            libc::EMFILE => ("EMFILE", "too many open files"),
            libc::ENOSPC => ("ENOSPC", "no space left on device"),
            libc::EROFS => ("EROFS", "read-only file system"),
            libc::EBUSY => ("EBUSY", "resource busy or locked"),
            libc::EIO => ("EIO", "i/o error"),
            libc::EINVAL => ("EINVAL", "invalid argument"),
            libc::EXDEV => ("EXDEV", "cross-device link not permitted"),
            libc::ENAMETOOLONG => ("ENAMETOOLONG", "name too long"),
            _ => return None,
        };
        return Some(found);
    }
    Some(match error.kind() {
        ErrorKind::NotFound => ("ENOENT", "no such file or directory"),
        ErrorKind::PermissionDenied => ("EPERM", "operation not permitted"),
        ErrorKind::AlreadyExists => ("EEXIST", "file already exists"),
        ErrorKind::IsADirectory => ("EISDIR", "illegal operation on a directory"),
        ErrorKind::NotADirectory => ("ENOTDIR", "not a directory"),
        ErrorKind::DirectoryNotEmpty => ("ENOTEMPTY", "directory not empty"),
        _ => return None,
    })
}

/// Node's `err.message` for a failed `syscall` on `path` (and `dest`).
pub fn node_error(
    error: &io::Error,
    syscall: &str,
    path: Option<&str>,
    dest: Option<&str>,
) -> String {
    let Some((code, description)) = uv_code(error) else {
        return error.to_string();
    };
    let mut message = format!("{code}: {description}, {syscall}");
    if let Some(path) = path {
        message.push_str(&format!(" '{path}'"));
    }
    if let Some(dest) = dest {
        message.push_str(&format!(" -> '{dest}'"));
    }
    message
}

/// `fs.existsSync`: links followed, any error is `false`.
pub fn exists(path: &str) -> bool {
    !path.is_empty() && fs::metadata(path).is_ok()
}

/// `fs.statSync(path).isDirectory()`, links followed.
pub fn is_directory(path: &str) -> bool {
    fs::metadata(path).is_ok_and(|m| m.is_dir())
}

/// One `readdirSync` entry: its name and `Dirent` type (links not followed).
pub struct Entry {
    pub name: String,
    pub is_dir: bool,
    pub is_file: bool,
}

/// `fs.readdirSync(dir, { withFileTypes: true })`: byte order on Unix (libuv
/// sorts), the filesystem's order on Windows.
pub fn read_dir(dir: &str) -> io::Result<Vec<Entry>> {
    if dir.is_empty() {
        return Err(io::Error::from(ErrorKind::NotFound));
    }
    let mut entries = fs::read_dir(dir)?.collect::<io::Result<Vec<_>>>()?;
    if cfg!(not(windows)) {
        entries.sort_by_key(|entry| entry.file_name());
    }
    Ok(entries
        .into_iter()
        .map(|entry| {
            let kind = entry.file_type().ok();
            let reparse = is_reparse_point(&entry);
            Entry {
                name: entry.file_name().to_string_lossy().into_owned(),
                is_dir: !reparse && kind.is_some_and(|t| t.is_dir()),
                is_file: !reparse && kind.is_some_and(|t| t.is_file()),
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

/// `fs.readFileSync(path, 'utf-8')`, decoded as Node does (invalid bytes
/// become U+FFFD, a BOM is kept).
pub fn read_text(path: &str) -> io::Result<String> {
    if path.is_empty() {
        return Err(io::Error::from(ErrorKind::NotFound));
    }
    fs::read(path).map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// forge's `ensureDirectoryExists`: `mkdir -p` unless the path exists; the
/// result is the error message, which callers mostly ignored.
pub fn ensure_directory(dir: &str) -> Result<(), String> {
    if exists(dir) {
        return Ok(());
    }
    fs::create_dir_all(dir).map_err(|e| node_error(&e, "mkdir", Some(dir), None))
}

/// Windows removes a folder's symlink or junction as a folder, not as a file.
#[cfg(windows)]
fn is_directory_link(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::FileTypeExt;
    meta.file_type().is_symlink_dir()
}

#[cfg(not(windows))]
fn is_directory_link(_: &fs::Metadata) -> bool {
    false
}

/// `fs.rmSync(path, { recursive: true, force: true })`.
pub fn remove_all(path: &str) -> Result<(), String> {
    let result = match fs::symlink_metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        Err(e) => Err(e),
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(path),
        Ok(meta) if is_directory_link(&meta) => fs::remove_dir(path),
        Ok(_) => fs::remove_file(path),
    };
    result.map_err(|e| node_error(&e, "rm", Some(path), None))
}

/// `fs.copyFileSync(src, dest)` (links followed, mode copied).
pub fn copy_file(src: &str, dest: &str) -> Result<(), String> {
    fs::copy(src, dest).map(|_| ()).map_err(|e| node_error(&e, "copyfile", Some(src), Some(dest)))
}

/// forge's `safeWriteFile(path, text)`: parent created, failure ignored by
/// every caller here.
pub fn write_text(path: &str, text: &str) {
    let parent = super::node_path::dirname(path);
    if ensure_directory(&parent).is_ok() {
        let _ = fs::write(path, text.as_bytes());
    }
}

/// forge's `copySkillDirectory` / the installer's `installFromLocal`: links
/// followed (`statSync`), entries that cannot be stat'ed skipped, anything
/// neither file nor directory skipped.
pub fn copy_skill_directory(source: &str, target: &str) -> Result<(), String> {
    let _ = ensure_directory(target);
    let Ok(entries) = read_dir(source) else {
        return Err(format!("Failed to read source directory: {source}"));
    };
    for entry in entries {
        let item_source = super::node_path::join(&[source, &entry.name]);
        let item_target = super::node_path::join(&[target, &entry.name]);
        let Ok(meta) = fs::metadata(&item_source) else {
            continue;
        };
        if meta.is_dir() {
            copy_skill_directory(&item_source, &item_target)?;
        } else if meta.is_file() {
            let copied = ensure_directory(&super::node_path::dirname(&item_target))
                .and_then(|()| copy_file(&item_source, &item_target));
            if let Err(error) = copied {
                return Err(format!("Failed to copy file {}: Error: {error}", entry.name));
            }
        }
    }
    Ok(())
}

/// The updater's `copyDirectorySync`: `Dirent` types (links skipped), Node
/// errors thrown as they come.
pub fn copy_directory_sync(source: &str, dest: &str) -> Result<(), String> {
    fs::create_dir_all(dest).map_err(|e| node_error(&e, "mkdir", Some(dest), None))?;
    let entries = read_dir(source).map_err(|e| node_error(&e, "scandir", Some(source), None))?;
    for entry in entries {
        let src = super::node_path::join(&[source, &entry.name]);
        let dst = super::node_path::join(&[dest, &entry.name]);
        if entry.is_dir {
            copy_directory_sync(&src, &dst)?;
        } else if entry.is_file {
            copy_file(&src, &dst)?;
        }
    }
    Ok(())
}
