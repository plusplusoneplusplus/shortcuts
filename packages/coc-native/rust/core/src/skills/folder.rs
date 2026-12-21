//! Skill folder reads, ported from `readInstalledSkills` and `getSkillDetail`
//! in `packages/coc/src/server/skills/skill-handler.ts`.
//!
//! Directory entries are classified the way libuv's `readdir` reports them to
//! Node: a symlink is never a skill directory, and on Windows neither is any
//! other reparse point (libuv reports every reparse point as a link).

use std::fs::{self, DirEntry};
use std::io::ErrorKind;
use std::path::Path;

use super::parse::{decode_utf8, parse_skill_md, JsText, ParsedSkillMd};

/// The skill file every skill directory holds.
pub const SKILL_FILE: &str = "SKILL.md";

/// One skill directory: its `SKILL.md` fields and the files in `references/`
/// and `scripts/`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SkillEntry {
    /// The directory name, decoded as Node decodes it (lossy UTF-8).
    pub name: String,
    /// `None` for an empty or unreadable `SKILL.md`.
    pub parsed: Option<ParsedSkillMd>,
    pub references: Vec<String>,
    pub scripts: Vec<String>,
    pub read_error: Option<String>,
}

#[cfg(windows)]
fn is_reparse_point(entry: &DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    entry.metadata().is_ok_and(|m| m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
}

#[cfg(not(windows))]
fn is_reparse_point(entry: &DirEntry) -> bool {
    entry.file_type().is_ok_and(|t| t.is_symlink())
}

/// `Dirent.isDirectory()`.
fn dirent_is_directory(entry: &DirEntry) -> bool {
    !is_reparse_point(entry) && entry.file_type().is_ok_and(|t| t.is_dir())
}

/// `Dirent.isFile()`, or a link whose target `stat`s as a file.
fn dirent_is_file(entry: &DirEntry) -> bool {
    if is_reparse_point(entry) {
        return fs::metadata(entry.path()).is_ok_and(|m| m.is_file());
    }
    entry.file_type().is_ok_and(|t| t.is_file())
}

/// `fs.promises.readdir`: every entry or nothing. Unix names come back in
/// byte order, as libuv sorts them; Windows keeps the filesystem's order.
fn read_dir_entries(dir: &Path) -> Option<Vec<DirEntry>> {
    let mut entries = fs::read_dir(dir).ok()?.collect::<Result<Vec<_>, _>>().ok()?;
    if cfg!(not(windows)) {
        entries.sort_by_key(|entry| entry.file_name());
    }
    Some(entries)
}

fn utf16_order(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// `readDirectoryFiles`: file names (links to files included), sorted as
/// `Array.prototype.sort` sorts strings. Unreadable or missing is empty.
pub fn list_directory_files(dir: &Path) -> Vec<String> {
    if fs::metadata(dir).is_ok_and(|metadata| is_dataless(&metadata)) {
        return Vec::new();
    }
    let mut names: Vec<String> = read_dir_entries(dir)
        .unwrap_or_default()
        .iter()
        .filter(|entry| dirent_is_file(entry))
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort_by(|a, b| utf16_order(a, b));
    names
}

fn build_skill(skill_dir: &Path, name: String, content: JsText) -> SkillEntry {
    SkillEntry {
        name,
        parsed: (!content.is_empty()).then(|| parse_skill_md(&content)),
        references: list_directory_files(&skill_dir.join("references")),
        scripts: list_directory_files(&skill_dir.join("scripts")),
        read_error: None,
    }
}

#[cfg(target_os = "macos")]
fn is_dataless(metadata: &fs::Metadata) -> bool {
    use std::os::macos::fs::MetadataExt;
    mac_dataless_flags(metadata.st_flags())
}

#[cfg(target_os = "macos")]
fn mac_dataless_flags(flags: u32) -> bool {
    const SF_DATALESS: u32 = 0x40000000;
    flags & SF_DATALESS != 0
}

#[cfg(windows)]
fn is_dataless(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    windows_dataless_flags(metadata.file_attributes())
}

#[cfg(windows)]
fn windows_dataless_flags(flags: u32) -> bool {
    const FILE_ATTRIBUTE_OFFLINE: u32 = 0x1000;
    const FILE_ATTRIBUTE_RECALL_ON_OPEN: u32 = 0x40000;
    const FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS: u32 = 0x400000;
    flags
        & (FILE_ATTRIBUTE_OFFLINE
            | FILE_ATTRIBUTE_RECALL_ON_OPEN
            | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)
        != 0
}

#[cfg(not(any(target_os = "macos", windows)))]
fn is_dataless(_metadata: &fs::Metadata) -> bool {
    false
}

/// Inspect filesystem flags without opening or hydrating the file.
pub fn file_is_dataless(file: &Path) -> std::io::Result<bool> {
    fs::metadata(file).map(|metadata| is_dataless(&metadata))
}

pub fn read_error(error: &std::io::Error) -> String {
    #[cfg(unix)]
    if error.raw_os_error() == Some(libc::EIO) {
        return "EIO".to_owned();
    }
    match error.kind() {
        ErrorKind::TimedOut => "ETIMEDOUT".to_owned(),
        _ => error.to_string(),
    }
}

fn read_unless_dataless(
    dataless: bool,
    read: impl FnOnce() -> std::io::Result<Vec<u8>>,
) -> std::io::Result<Vec<u8>> {
    if dataless {
        return Err(std::io::Error::other("dataless placeholder"));
    }
    read()
}

/// One entry of [`read_skill_folder`]: `None` when `SKILL.md` does not exist;
/// a `SKILL.md` that exists but cannot be read gives a skill without details.
fn read_folder_skill(skill_dir: &Path, name: String) -> Option<SkillEntry> {
    let file = skill_dir.join(SKILL_FILE);
    let result = fs::metadata(&file)
        .and_then(|metadata| read_unless_dataless(is_dataless(&metadata), || fs::read(&file)));
    let (content, error) = match result {
        Ok(bytes) => (decode_utf8(&bytes), None),
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            return None
        }
        Err(error) => (JsText::new(), Some(read_error(&error))),
    };
    if error.as_deref() == Some("dataless placeholder") {
        return Some(SkillEntry { name, read_error: error, ..SkillEntry::default() });
    }
    let mut skill = build_skill(skill_dir, name, content);
    skill.read_error = error;
    Some(skill)
}

/// `readInstalledSkills(installPath)`: every directory directly under
/// `install_path` that holds a `SKILL.md`, in readdir order. A missing or
/// unreadable folder lists nothing.
pub fn read_skill_folder(install_path: &Path) -> Vec<SkillEntry> {
    read_dir_entries(install_path)
        .unwrap_or_default()
        .iter()
        .filter(|entry| dirent_is_directory(entry))
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            read_folder_skill(&install_path.join(entry.file_name()), name)
        })
        .collect()
}

/// One skill, or `None` when its `SKILL.md` does not exist.
pub fn read_skill_directory(skill_dir: &Path, name: &str) -> Option<SkillEntry> {
    read_folder_skill(skill_dir, name.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dataless_files_are_not_read() {
        let error = read_unless_dataless(true, || panic!("placeholder was read")).unwrap_err();
        assert_eq!(read_error(&error), "dataless placeholder");
        assert_eq!(read_unless_dataless(false, || Ok(b"local".to_vec())).unwrap(), b"local");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mac_placeholder_flag_is_detected() {
        assert!(mac_dataless_flags(0x40000000));
        assert!(!mac_dataless_flags(0));
    }

    #[cfg(windows)]
    #[test]
    fn windows_placeholder_flags_are_detected() {
        for flag in [0x1000, 0x40000, 0x400000] {
            assert!(windows_dataless_flags(flag));
        }
        assert!(!windows_dataless_flags(0));
    }

    #[test]
    fn timeout_and_io_errors_are_reported() {
        assert_eq!(read_error(&std::io::Error::from(ErrorKind::TimedOut)), "ETIMEDOUT");
        #[cfg(unix)]
        assert_eq!(read_error(&std::io::Error::from_raw_os_error(libc::EIO)), "EIO");
    }
}
