//! A workspace file's identity on its owning filesystem (was coc's
//! `server/language-servers/file-identity.ts`): the directory spelling of a
//! requested relative path, without coalescing symlinks or hard links.
//!
//! An exact name wins. Otherwise a name that folds to the same text is only a
//! candidate: the filesystem must prove, by device and inode, that the
//! requested spelling opens that very entry (a case-insensitive volume does;
//! a case-sensitive directory does not). Every step is rechecked against the
//! workspace's real path, so a link cannot lead outside it.
//!
//! The filesystem is a trait so both path flavours can be checked anywhere.

use unicode_normalization::UnicodeNormalization;

use super::file_match::normalize_relative_path;
use super::uri_mapping::{is_absolute, is_inside_root, resolve, PathFlavor};

pub const INVALID_PATH: &str = "Invalid workspace file path.";
pub const AMBIGUOUS: &str = "File identity is ambiguous. Retry opening the file.";
pub const ESCAPES: &str = "File identity escapes the workspace.";
pub const NOT_A_FILE: &str = "File identity requires a regular file.";

/// A file's identity as `lstat` reports it.
#[derive(Debug)]
pub enum FileId {
    /// Device and inode; an inode of 0 proves nothing.
    Inode { dev: u64, ino: u64 },
    /// An open handle compared by volume and file index (Windows).
    #[cfg(windows)]
    Handle(same_file::Handle),
}

impl FileId {
    fn proves_same(&self, other: &FileId) -> bool {
        match (self, other) {
            (FileId::Inode { dev, ino }, FileId::Inode { dev: d2, ino: i2 }) => {
                *ino != 0 && ino == i2 && dev == d2
            }
            #[cfg(windows)]
            (FileId::Handle(a), FileId::Handle(b)) => a == b,
            #[cfg(windows)]
            _ => false,
        }
    }
}

/// The filesystem calls identity makes. Errors carry the platform's text.
pub trait IdentityFs {
    fn lstat(&self, path: &str) -> Result<FileId, String>;
    fn read_dir(&self, path: &str) -> Result<Vec<String>, String>;
    fn realpath(&self, path: &str) -> Result<String, String>;
    fn is_file(&self, path: &str) -> Result<bool, String>;
}

/// The host's own filesystem.
pub struct HostFs;

impl IdentityFs for HostFs {
    fn lstat(&self, path: &str) -> Result<FileId, String> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let meta = std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
            Ok(FileId::Inode { dev: meta.dev(), ino: meta.ino() })
        }
        #[cfg(windows)]
        {
            std::fs::symlink_metadata(path).map_err(|e| e.to_string())?;
            same_file::Handle::from_path(path).map(FileId::Handle).map_err(|e| e.to_string())
        }
    }

    fn read_dir(&self, path: &str) -> Result<Vec<String>, String> {
        std::fs::read_dir(path)
            .map_err(|e| e.to_string())?
            .map(|entry| {
                entry
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .map_err(|e| e.to_string())
            })
            .collect()
    }

    fn realpath(&self, path: &str) -> Result<String, String> {
        let real = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
        let text = real.to_string_lossy().into_owned();
        // `realpathSync.native` never answers in the `\\?\` form.
        Ok(match text.strip_prefix(r"\\?\UNC\") {
            Some(rest) => format!(r"\\{rest}"),
            None => text.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(text),
        })
    }

    fn is_file(&self, path: &str) -> Result<bool, String> {
        std::fs::metadata(path).map(|m| m.is_file()).map_err(|e| e.to_string())
    }
}

fn join(flavor: PathFlavor, parent: &str, name: &str) -> String {
    let sep = if flavor.win32 { '\\' } else { '/' };
    resolve(flavor, &[&format!("{parent}{sep}{name}")])
}

/// `value.replace(/[ .]+$/g, '').toUpperCase().toLowerCase().normalize('NFC')`.
fn fold(value: &str) -> String {
    value.trim_end_matches([' ', '.']).to_uppercase().to_lowercase().nfc().collect()
}

/// The directory spelling of `relative` under `root`, `/`-separated.
pub fn resolve_file_identity(
    fs: &dyn IdentityFs,
    flavor: PathFlavor,
    root: &str,
    relative: &str,
) -> Result<String, String> {
    let normalized = normalize_relative_path(relative);
    let components: Vec<&str> = normalized.split('/').collect();
    let drive = relative.as_bytes();
    if relative.is_empty()
        || relative.starts_with(['/', '\\'])
        || is_absolute(flavor, relative)
        || (drive.len() >= 2 && drive[0].is_ascii_alphabetic() && drive[1] == b':')
        || components
            .iter()
            .any(|part| part.is_empty() || *part == ".." || *part == "." || part.contains('\0'))
    {
        return Err(INVALID_PATH.to_owned());
    }
    let canonical_root = fs.realpath(root)?;
    let sep = if flavor.win32 { "\\" } else { "/" };
    let boundary = format!("{}{sep}", canonical_root.trim_end_matches(['/', '\\']));
    let mut parent = resolve(flavor, &[root]);
    let mut spelling = Vec::with_capacity(components.len());
    for component in components {
        let requested = join(flavor, &parent, component);
        let info = fs.lstat(&requested)?;
        let entries = fs.read_dir(&parent)?;
        let name = match entries.iter().find(|entry| *entry == component) {
            Some(name) => name.clone(),
            None => {
                let wanted = fold(component);
                let mut matches = Vec::new();
                for entry in &entries {
                    if fold(entry) != wanted {
                        continue;
                    }
                    let candidate = fs.lstat(&join(flavor, &parent, entry))?;
                    if info.proves_same(&candidate) {
                        matches.push(entry.clone());
                    }
                }
                if matches.len() != 1 {
                    return Err(AMBIGUOUS.to_owned());
                }
                matches.remove(0)
            }
        };
        parent = join(flavor, &parent, &name);
        spelling.push(name);
        let canonical = fs.realpath(&parent)?;
        if !is_inside_root(flavor, &canonical_root, &canonical)
            || (canonical != canonical_root && !canonical.starts_with(&boundary))
        {
            return Err(ESCAPES.to_owned());
        }
    }
    if !fs.is_file(&parent)? {
        return Err(NOT_A_FILE.to_owned());
    }
    Ok(spelling.join("/"))
}
