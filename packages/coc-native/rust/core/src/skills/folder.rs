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
    /// `None` for an empty or unreadable `SKILL.md`: the TypeScript then set
    /// no fields at all.
    pub parsed: Option<ParsedSkillMd>,
    pub references: Vec<String>,
    pub scripts: Vec<String>,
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
    }
}

/// One entry of [`read_skill_folder`]: `None` when `SKILL.md` does not exist;
/// a `SKILL.md` that exists but cannot be read gives a skill without details.
fn read_folder_skill(skill_dir: &Path, name: String) -> Option<SkillEntry> {
    let content = match fs::read(skill_dir.join(SKILL_FILE)) {
        Ok(bytes) => decode_utf8(&bytes),
        Err(error) if error.kind() == ErrorKind::NotFound => return None,
        Err(_) => JsText::new(),
    };
    Some(build_skill(skill_dir, name, content))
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

/// `getSkillDetail(installPath, name)` with the join done by the caller:
/// `None` unless `<skill_dir>/SKILL.md` `stat`s (`fs.existsSync`); a
/// `SKILL.md` that cannot be read gives a skill without details.
pub fn read_skill_directory(skill_dir: &Path, name: &str) -> Option<SkillEntry> {
    let skill_file = skill_dir.join(SKILL_FILE);
    fs::metadata(&skill_file).ok()?;
    let content = fs::read(&skill_file).map(|bytes| decode_utf8(&bytes)).unwrap_or_default();
    Some(build_skill(skill_dir, name.to_owned(), content))
}
