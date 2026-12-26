//! Parsing `git status --porcelain` into the working tree's change list.
//!
//! This is a port of the `parsePorcelain` that used to live in
//! `forge/src/git/working-tree-service.ts`, kept deliberately literal: the same
//! short-line skip, the same ` -> ` split for renames and copies, the same rule
//! that a single line can yield two changes when both columns are dirty, and
//! the same silent drop of ignored entries. The Git tab renders whatever comes
//! out of here, so a "cleaner" parse would be a visible behaviour change.
//!
//! Entries carry the repository-relative path. The status is read with `-z`,
//! so names with spaces or non-ASCII bytes come back raw, not C-quoted. Turning that into an absolute path is
//! left to the TypeScript caller, because `path.join` and `path.basename` are
//! what shaped every path the UI has ever shown, and their Windows separator
//! handling is not worth re-deriving here.

use std::path::Path;

use super::{run_git, GitCommandOptions, GitError};

/// Timeout the working-tree read path has always used — shorter than the
/// 30 s default, because a status that slow is a hang the UI should not wait on.
pub const STATUS_TIMEOUT_MS: u64 = 15_000;

/// What happened to a file, as the porcelain status letters describe it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChangeStatus {
    Modified,
    Added,
    Deleted,
    Renamed,
    Copied,
    Untracked,
    Ignored,
    Conflict,
}

#[cfg(feature = "napi")]
impl napi::bindgen_prelude::ToNapiValue for ChangeStatus {
    unsafe fn to_napi_value(
        env: napi::sys::napi_env,
        value: Self,
    ) -> napi::Result<napi::sys::napi_value> {
        // Delegate allocation and encoding to N-API's string conversion.
        unsafe { <&str as napi::bindgen_prelude::ToNapiValue>::to_napi_value(env, value.as_str()) }
    }
}

impl ChangeStatus {
    /// The `GitChangeStatus` string union member this maps to in TypeScript.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Modified => "modified",
            Self::Added => "added",
            Self::Deleted => "deleted",
            Self::Renamed => "renamed",
            Self::Copied => "copied",
            Self::Untracked => "untracked",
            Self::Ignored => "ignored",
            Self::Conflict => "conflict",
        }
    }

    /// Map a `--name-status` code letter, ignoring the similarity score on an
    /// `R100` or a `C075`.
    ///
    /// An unrecognised letter becomes `Modified` rather than dropping the file:
    /// a row missing from a diff is worse than a row with a dull status. That
    /// is the opposite of [`Self::from_column`], which drops, and the
    /// difference is deliberate — porcelain columns include letters that mean
    /// "not a change at all".
    pub fn from_code(code: &str) -> Self {
        match code.chars().next().map(|letter| letter.to_ascii_uppercase()) {
            Some('M') => Self::Modified,
            Some('A') => Self::Added,
            Some('D') => Self::Deleted,
            Some('R') => Self::Renamed,
            Some('C') => Self::Copied,
            Some('U') => Self::Conflict,
            _ => Self::Modified,
        }
    }

    /// Map one porcelain status column. Unknown letters yield `None`, which
    /// drops the change rather than inventing a status for it.
    fn from_column(column: u8) -> Option<Self> {
        match column {
            b'M' => Some(Self::Modified),
            b'A' => Some(Self::Added),
            b'D' => Some(Self::Deleted),
            b'R' => Some(Self::Renamed),
            b'C' => Some(Self::Copied),
            b'U' => Some(Self::Conflict),
            b'?' => Some(Self::Untracked),
            b'!' => Some(Self::Ignored),
            _ => None,
        }
    }
}

/// Which of the three lists in the Git tab a change belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChangeStage {
    Staged,
    Unstaged,
    Untracked,
}

impl ChangeStage {
    /// The `GitChangeStage` string union member this maps to in TypeScript.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Staged => "staged",
            Self::Unstaged => "unstaged",
            Self::Untracked => "untracked",
        }
    }
}

/// One row of the working-tree change list, with git's own path spelling.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatusEntry {
    /// The changed path. For a rename or copy this is the *destination*.
    pub path: String,
    /// The source path of a rename or copy; `None` for everything else.
    pub original_path: Option<String>,
    pub status: ChangeStatus,
    pub stage: ChangeStage,
}

/// Parse `git status --porcelain` output, in either of its two shapes.
///
/// With `-z` (what this module and the WSL path run), records are NUL
/// separated, paths are never quoted, and a rename or copy is `XY <new>` then
/// a separate `<old>` record. Without `-z`, a line is `XY <path>`, or
/// `XY <old> -> <new>`, and git quotes paths with spaces or non-ASCII bytes;
/// that shape is still accepted for porcelain text produced elsewhere.
///
/// `X` is the index column and `Y` the worktree column. Both columns can be
/// dirty at once (`MM`), and that produces two entries for the one path — the
/// staged and unstaged lists are shown separately, so the file appears in both.
pub fn parse_porcelain(output: &str) -> Vec<StatusEntry> {
    if output.contains('\0') {
        return parse_porcelain_z(output);
    }
    let mut changes = Vec::new();

    for raw_line in output.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        // "XY " plus at least one path character. Anything shorter is the blank
        // tail of the output, not a change.
        if line.len() < 4 {
            continue;
        }
        let bytes = line.as_bytes();
        // bytes[2] is always a space; the first three columns are ASCII, so
        // slicing at 3 always lands on a character boundary.
        let rest = &line[3..];

        let (path, original_path) = match rest.find(" -> ") {
            Some(at) => (rest[at + 4..].to_string(), Some(rest[..at].to_string())),
            None => (rest.to_string(), None),
        };
        push_entries(&mut changes, bytes[0], bytes[1], path, original_path);
    }

    changes
}

/// Parse `git status --porcelain -z` output: NUL-separated records with raw,
/// unquoted paths, where a rename or copy carries its original path in the
/// record that follows.
fn parse_porcelain_z(output: &str) -> Vec<StatusEntry> {
    let mut changes = Vec::new();
    let mut records = output.split('\0');

    while let Some(record) = records.next() {
        if record.len() < 4 || !record.is_char_boundary(3) {
            continue;
        }
        let bytes = record.as_bytes();
        let (index_column, worktree_column) = (bytes[0], bytes[1]);
        let path = record[3..].to_string();
        let renamed = matches!(index_column, b'R' | b'C') || matches!(worktree_column, b'R' | b'C');
        let original_path = if renamed { records.next().map(str::to_string) } else { None };
        push_entries(&mut changes, index_column, worktree_column, path, original_path);
    }

    changes
}

/// The names of a `-z` listing (`ls-files -z`, `--name-only -z`, ...): every
/// name ends with a NUL, so a name keeps its quotes, tabs and line breaks.
pub fn split_nul(output: &str) -> impl Iterator<Item = &str> {
    output.split('\0').filter(|name| !name.is_empty())
}

/// One row of `git diff --name-status -z`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NameStatus {
    /// The status code as git prints it (`M`, `A`, `D`, `R100`, ...).
    pub code: String,
    /// The path; for a rename or copy the destination.
    pub path: String,
    /// The source path of a rename or copy.
    pub original_path: Option<String>,
}

/// Parse `git diff --name-status -z`: a code, then one name, or two for a
/// rename or copy.
pub fn parse_name_status_z(output: &str) -> Vec<NameStatus> {
    let mut names = split_nul(output);
    let mut rows = Vec::new();
    while let Some(code) = names.next() {
        let Some(first) = names.next() else { break };
        let (path, original_path) = if code.starts_with('R') || code.starts_with('C') {
            let Some(new) = names.next() else { break };
            (new, Some(first.to_owned()))
        } else {
            (first, None)
        };
        rows.push(NameStatus { code: code.to_owned(), path: path.to_owned(), original_path });
    }
    rows
}

/// Turn one status record's two columns into its change entries.
fn push_entries(
    changes: &mut Vec<StatusEntry>,
    index_column: u8,
    worktree_column: u8,
    path: String,
    original_path: Option<String>,
) {
    // Untracked: both columns are '?'. It is one entry in its own list, and
    // carries no original path even if the name happens to contain " -> ".
    if index_column == b'?' && worktree_column == b'?' {
        changes.push(StatusEntry {
            path,
            original_path: None,
            status: ChangeStatus::Untracked,
            stage: ChangeStage::Untracked,
        });
        return;
    }

    // Ignored files are never shown, so they never become changes.
    if index_column == b'!' && worktree_column == b'!' {
        return;
    }

    if index_column != b' ' && index_column != b'?' {
        if let Some(status) = ChangeStatus::from_column(index_column) {
            changes.push(StatusEntry {
                path: path.clone(),
                original_path: original_path.clone(),
                status,
                stage: ChangeStage::Staged,
            });
        }
    }

    if worktree_column != b' ' && worktree_column != b'?' {
        if let Some(status) = ChangeStatus::from_column(worktree_column) {
            changes.push(StatusEntry { path, original_path, status, stage: ChangeStage::Unstaged });
        }
    }
}

/// Read the working tree's full change list from a repository.
///
/// `--untracked-files=all` lists every untracked file individually instead of
/// collapsing a fully-untracked directory into one trailing-slash entry
/// (`Plans/`). Collapsed entries give the client's file-tree builder an empty
/// leaf name, and leave the delete-untracked action with nothing per-file to
/// act on.
pub fn status_entries(
    repo_root: &Path,
    options: &GitCommandOptions,
) -> Result<Vec<StatusEntry>, GitError> {
    let args: Vec<String> = ["status", "--porcelain", "-z", "--untracked-files=all"]
        .iter()
        .map(|arg| arg.to_string())
        .collect();
    let output = run_git(repo_root, &args, &super::read_only(options))?;
    Ok(parse_porcelain(&output))
}
