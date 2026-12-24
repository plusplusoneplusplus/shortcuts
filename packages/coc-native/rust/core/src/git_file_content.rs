//! Both full-text sides of one changed file, for the Monaco diff viewer. Was
//! coc's `server/git/working-tree-file-content.ts`, `ref-file-content.ts` and
//! the local-object and provider-result parts of
//! `pull-request-file-content.ts`.
//!
//! - Working tree ([`resolve_working_tree_sources`] then
//!   [`build_working_tree_content`]): `unstaged` reads the index against the
//!   disk, `staged` HEAD against the index, `untracked` nothing against the
//!   disk. The two steps are split so the caller can key its cache on the
//!   resolved [`WorkingTreeSources::fingerprint`] before any bytes are read.
//! - Git refs ([`resolve_commit_file_refs`], [`resolve_branch_range_refs`],
//!   [`load_changed_file_content`]): a commit against its first parent, a
//!   branch range against its merge base, a pull request's base and head.
//! - [`snapshot_matches_working_copy`]: a snapshot's new side equals the
//!   bytes on disk.
//! - [`build_provider_content`]: both sides fetched through a provider API.
//!
//! Content is returned exactly as stored: no line-ending normalization and no
//! trailing-newline trimming. Symlinks, submodules and directories read as
//! binary; a side past 10 MiB is never read. Git runs through the caller's
//! [`ContentGit`] (`execGitAsync` and `readGitBlob`), the disk through
//! `std::fs` (`lstat`, never following a symlink).

use serde::{Deserialize, Serialize};

use crate::forge_utils::{is_js_whitespace, js_trim};
use crate::git_file_history::{resolve_working_tree_path, to_repo_relative};
use crate::language_servers::runtimes::npath::NodePath;
use crate::transcripts::json::Json;

/// Same guard as the commit file-content route.
pub const MAX_CONTENT_BYTES: u64 = 10 * 1024 * 1024;
/// Git's own binary heuristic looks for a NUL in the first 8000 bytes.
const BINARY_SNIFF_BYTES: usize = 8000;
/// Literal `ref` for a side read from the index.
pub const INDEX_REF: &str = "INDEX";
/// Literal `ref` for a side read from disk.
pub const WORKTREE_REF: &str = "WORKTREE";
/// The working-tree reads' git deadline.
pub const WORKING_TREE_GIT_TIMEOUT_MS: u64 = 10_000;
/// The 400 a path outside the workspace, or a NUL, answers.
pub const OUTSIDE_WORKSPACE: &str = "Path is outside the workspace or invalid";

const GIT_MODE_SYMLINK: &str = "120000";
const GIT_MODE_SUBMODULE: &str = "160000";

/// Git for one repository.
pub trait ContentGit {
    /// `execGitAsync`: stdout with one trailing line ending removed, or the
    /// failure message. `timeout_ms` overrides the 30 s default.
    fn exec(&self, args: &[String], timeout_ms: Option<u64>) -> Result<String, String>;
    /// `readGitBlob` capped at [`MAX_CONTENT_BYTES`] with the working-tree deadline.
    fn read_blob(&self, sha: &str) -> Result<Vec<u8>, String>;
}

/// `execGitAsync` and `readGitBlob` on a repository's own route.
impl ContentGit for crate::forge_git::repo::RepoGit<'_> {
    fn exec(&self, args: &[String], timeout_ms: Option<u64>) -> Result<String, String> {
        let mut options = crate::forge_git::repo::ExecOptions::exec();
        if let Some(timeout_ms) = timeout_ms {
            options.timeout_ms = timeout_ms;
        }
        crate::forge_git::repo::RepoGit::exec(self, args, &options).map_err(|e| e.to_string())
    }

    fn read_blob(&self, sha: &str) -> Result<Vec<u8>, String> {
        crate::forge_git::repo::RepoGit::read_blob(
            self,
            sha,
            MAX_CONTENT_BYTES as usize,
            WORKING_TREE_GIT_TIMEOUT_MS,
        )
        .map_err(|error| {
            if error.kind == crate::git::GitErrorKind::BlobTooLarge {
                format!("Git blob exceeds {MAX_CONTENT_BYTES} bytes")
            } else {
                error.to_string()
            }
        })
    }
}

/// How a read failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContentError {
    /// A 400 with this message.
    BadRequest(String),
    /// A 404 for this resource (`<resource> not found`).
    NotFound(String),
    /// Anything else, with the message the TypeScript threw.
    Failed(String),
}

impl ContentError {
    pub fn message(&self) -> String {
        match self {
            ContentError::BadRequest(message) | ContentError::Failed(message) => message.clone(),
            ContentError::NotFound(resource) => format!("{resource} not found"),
        }
    }
}

type Res<T> = Result<T, ContentError>;

fn failed(message: String) -> ContentError {
    ContentError::Failed(message)
}

fn strings(args: &[&str]) -> Vec<String> {
    args.iter().map(|arg| (*arg).to_owned()).collect()
}

// ─────────────────────────────────────────────────────────────────────────────
// Answer shape
// ─────────────────────────────────────────────────────────────────────────────

/// One side of the diff.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileSide {
    pub content: String,
    /// Resolved commit hash, `INDEX`, `WORKTREE`, or `""` when there is no ref at all.
    pub git_ref: String,
    pub exists: bool,
}

impl FileSide {
    fn to_json(&self) -> Json {
        Json::Obj(vec![
            ("content".into(), Json::Str(self.content.clone())),
            ("ref".into(), Json::Str(self.git_ref.clone())),
            ("exists".into(), Json::Bool(self.exists)),
        ])
    }
}

/// `WorkingTreeFileContent`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileContent {
    pub path: String,
    pub file_name: String,
    pub language: String,
    pub base: FileSide,
    pub head: FileSide,
    pub binary: bool,
    pub too_large: bool,
}

impl FileContent {
    pub fn to_json(&self) -> Json {
        Json::Obj(vec![
            ("path".into(), Json::Str(self.path.clone())),
            ("fileName".into(), Json::Str(self.file_name.clone())),
            ("language".into(), Json::Str(self.language.clone())),
            ("base".into(), self.base.to_json()),
            ("head".into(), self.head.to_json()),
            ("binary".into(), Json::Bool(self.binary)),
            ("tooLarge".into(), Json::Bool(self.too_large)),
        ])
    }
}

/// `path.extname(p)` lower-cased, without its dot.
pub fn language_from_path(np: NodePath, file_path: &str) -> String {
    let ext = np.extname(file_path).to_lowercase();
    ext.strip_prefix('.').map(str::to_owned).unwrap_or(ext)
}

/// A NUL in the first 8000 bytes.
pub fn is_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(BINARY_SNIFF_BYTES).any(|&b| b == 0)
}

fn decode(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

// ─────────────────────────────────────────────────────────────────────────────
// Git output parsers
// ─────────────────────────────────────────────────────────────────────────────

/// One entry from `git ls-tree` / `git ls-files -s`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlobEntry {
    pub mode: String,
    pub sha: String,
}

fn is_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// `^(\d{6}) ` — the mode and the rest after its space.
fn take_mode(line: &str) -> Option<(&str, &str)> {
    let b = line.as_bytes();
    if b.len() < 7 || !b[..6].iter().all(u8::is_ascii_digit) || b[6] != b' ' {
        return None;
    }
    Some((&line[..6], &line[7..]))
}

/// `[0-9a-f]{40,64}` followed by `next`; the sha and the rest after `next`.
fn take_sha(text: &str, next: u8) -> Option<(&str, &str)> {
    let b = text.as_bytes();
    let run = b.iter().take_while(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f')).count();
    if !(40..=64).contains(&run) || b.get(run) != Some(&next) {
        return None;
    }
    Some((&text[..run], &text[run + 1..]))
}

/// `\w+ ` — the rest after the word and its space.
fn take_word(text: &str) -> Option<&str> {
    let b = text.as_bytes();
    let run = b.iter().take_while(|c| is_word(**c)).count();
    if run == 0 || b.get(run) != Some(&b' ') {
        return None;
    }
    Some(&text[run + 1..])
}

/// `<mode> <type> <sha>\t<path>` → the entry and the path.
fn parse_ls_tree_record(line: &str) -> Option<(BlobEntry, &str)> {
    let (mode, rest) = take_mode(line)?;
    let rest = take_word(rest)?;
    let (sha, path) = take_sha(rest, b'\t')?;
    Some((BlobEntry { mode: mode.into(), sha: sha.into() }, path))
}

/// `<mode> <type> <sha>\t<path>`.
pub fn parse_ls_tree_line(line: &str) -> Option<BlobEntry> {
    parse_ls_tree_record(line).map(|(entry, _)| entry)
}

/// `<mode> <sha> <stage>\t<path>`: only stage 0 is the index proper; 1–3 are conflict stages.
pub fn parse_ls_files_stage_line(line: &str) -> Option<BlobEntry> {
    let (mode, rest) = take_mode(line)?;
    let (sha, rest) = take_sha(rest, b' ')?;
    let b = rest.as_bytes();
    if b.len() < 2 || !b[0].is_ascii_digit() || b[1] != b'\t' {
        return None;
    }
    (b[0] == b'0').then(|| BlobEntry { mode: mode.into(), sha: sha.into() })
}

/// One changed file of `git diff --name-status -z`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RefFileChange {
    /// `None` when the output ended before the path.
    pub path: Option<String>,
    pub old_path: Option<String>,
}

/// NUL-delimited git output keeps spaces, tabs, newlines, and quoted filenames literal.
pub fn parse_ref_file_changes(output: &str) -> Vec<RefFileChange> {
    let fields: Vec<&str> = output.split('\0').collect();
    let field = |i: usize| fields.get(i).map(|f| (*f).to_owned());
    let mut files = Vec::new();
    let mut i = 0;
    while i < fields.len() && !fields[i].is_empty() {
        let status = fields[i];
        let first = field(i + 1);
        i += 2;
        if status.starts_with('R') || status.starts_with('C') {
            files.push(RefFileChange { old_path: first, path: field(i) });
            i += 1;
        } else {
            files.push(RefFileChange { path: first, old_path: None });
        }
    }
    files
}

// ─────────────────────────────────────────────────────────────────────────────
// Sides
// ─────────────────────────────────────────────────────────────────────────────

/// `lstat` of a file on disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiskEntry {
    pub size: u64,
    /// Modification and change times, only compared for equality.
    pub stamp: String,
    pub is_file: bool,
}

/// `lstat` without following a symlink; `None` when it cannot be read.
pub fn stat_disk(abs_path: &str) -> Option<DiskEntry> {
    let meta = std::fs::symlink_metadata(abs_path).ok()?;
    Some(DiskEntry { size: meta.len(), stamp: stamp(&meta), is_file: meta.is_file() })
}

#[cfg(unix)]
fn stamp(meta: &std::fs::Metadata) -> String {
    use std::os::unix::fs::MetadataExt;
    format!("{}.{}:{}.{}", meta.mtime(), meta.mtime_nsec(), meta.ctime(), meta.ctime_nsec())
}

#[cfg(windows)]
fn stamp(meta: &std::fs::Metadata) -> String {
    use std::os::windows::fs::MetadataExt;
    format!("{}:{}", meta.last_write_time(), meta.creation_time())
}

#[cfg(not(any(unix, windows)))]
fn stamp(meta: &std::fs::Metadata) -> String {
    format!("{:?}", meta.modified().ok())
}

/// Where one side's bytes come from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum SideSource {
    Missing {
        #[serde(rename = "ref")]
        git_ref: String,
    },
    Blob {
        #[serde(rename = "ref")]
        git_ref: String,
        entry: BlobEntry,
    },
    Disk {
        abs_path: String,
        disk: DiskEntry,
    },
}

impl SideSource {
    fn from_entry(git_ref: &str, entry: Option<BlobEntry>) -> SideSource {
        match entry {
            Some(entry) => SideSource::Blob { git_ref: git_ref.into(), entry },
            None => SideSource::Missing { git_ref: git_ref.into() },
        }
    }

    fn fingerprint(&self) -> String {
        match self {
            SideSource::Missing { git_ref } => format!("none@{git_ref}"),
            SideSource::Blob { git_ref, entry } => {
                format!("{}:{}@{git_ref}", entry.mode, entry.sha)
            }
            SideSource::Disk { disk, .. } => format!(
                "disk:{}:{}:{}",
                disk.size,
                disk.stamp,
                if disk.is_file { "f" } else { "x" }
            ),
        }
    }

    /// Symlinks, submodules and directories: nothing git or the disk hands over as text.
    fn unrenderable(&self) -> bool {
        match self {
            SideSource::Blob { entry, .. } => {
                entry.mode == GIT_MODE_SYMLINK || entry.mode == GIT_MODE_SUBMODULE
            }
            SideSource::Disk { disk, .. } => !disk.is_file,
            SideSource::Missing { .. } => false,
        }
    }

    fn side_ref(&self) -> String {
        match self {
            SideSource::Disk { .. } => WORKTREE_REF.into(),
            SideSource::Missing { git_ref } | SideSource::Blob { git_ref, .. } => git_ref.clone(),
        }
    }

    fn exists(&self) -> bool {
        !matches!(self, SideSource::Missing { .. })
    }

    fn size(&self, git: &dyn ContentGit) -> Res<f64> {
        match self {
            SideSource::Blob { entry, .. } => {
                let out = git
                    .exec(
                        &strings(&["cat-file", "-s", &entry.sha]),
                        Some(WORKING_TREE_GIT_TIMEOUT_MS),
                    )
                    .map_err(failed)?;
                Ok(parse_int(js_trim(&out)))
            }
            SideSource::Disk { disk, .. } => Ok(disk.size as f64),
            SideSource::Missing { .. } => Ok(0.0),
        }
    }

    fn bytes(&self, git: &dyn ContentGit) -> Res<Vec<u8>> {
        match self {
            SideSource::Blob { entry, .. } => git.read_blob(&entry.sha).map_err(failed),
            SideSource::Disk { abs_path, .. } => {
                std::fs::read(abs_path).map_err(|e| failed(fs_error(&e, "open", abs_path)))
            }
            SideSource::Missing { .. } => Ok(Vec::new()),
        }
    }
}

/// Node's `fs` error message shape: `CODE: description, syscall 'path'`.
fn fs_error(error: &std::io::Error, syscall: &str, path: &str) -> String {
    let code = match error.kind() {
        std::io::ErrorKind::NotFound => "ENOENT: no such file or directory",
        std::io::ErrorKind::PermissionDenied => "EACCES: permission denied",
        _ => return format!("{error}, {syscall} '{path}'"),
    };
    format!("{code}, {syscall} '{path}'")
}

/// `parseInt(text, 10)`: leading decimal digits (with a sign), else `NaN`.
fn parse_int(text: &str) -> f64 {
    let t = text.trim_start();
    let (sign, digits) = match t.as_bytes().first() {
        Some(b'-') => (-1.0, &t[1..]),
        Some(b'+') => (1.0, &t[1..]),
        _ => (1.0, t),
    };
    let run: String = digits.chars().take_while(char::is_ascii_digit).collect();
    if run.is_empty() {
        return f64::NAN;
    }
    sign * run.parse::<f64>().unwrap_or(f64::NAN)
}

fn missing_side(git_ref: String) -> FileSide {
    FileSide { content: String::new(), git_ref, exists: false }
}

/// The shared rules: unrenderable → binary, any side past the guard →
/// too large (sizes first, so it is never read), a NUL → binary.
fn build_content(
    np: NodePath,
    git: &dyn ContentGit,
    request_path: &str,
    abs_path: &str,
    base: &SideSource,
    head: &SideSource,
) -> Res<FileContent> {
    let without_content = |binary: bool, too_large: bool| FileContent {
        path: request_path.into(),
        file_name: np.basename(abs_path),
        language: language_from_path(np, abs_path),
        base: FileSide { content: String::new(), git_ref: base.side_ref(), exists: base.exists() },
        head: FileSide { content: String::new(), git_ref: head.side_ref(), exists: head.exists() },
        binary,
        too_large,
    };
    if base.unrenderable() || head.unrenderable() {
        return Ok(without_content(true, false));
    }
    let (base_size, head_size) = (base.size(git)?, head.size(git)?);
    let limit = MAX_CONTENT_BYTES as f64;
    if base_size > limit || head_size > limit {
        return Ok(without_content(false, true));
    }
    let (base_bytes, head_bytes) = (base.bytes(git)?, head.bytes(git)?);
    if is_binary(&base_bytes) || is_binary(&head_bytes) {
        return Ok(without_content(true, false));
    }
    let side = |source: &SideSource, bytes: &[u8]| match source {
        SideSource::Missing { git_ref } => missing_side(git_ref.clone()),
        _ => FileSide { content: decode(bytes), git_ref: source.side_ref(), exists: true },
    };
    Ok(FileContent {
        base: side(base, &base_bytes),
        head: side(head, &head_bytes),
        ..without_content(false, false)
    })
}

// ─────────────────────────────────────────────────────────────────────────────
// Working tree
// ─────────────────────────────────────────────────────────────────────────────

/// Which pair of sides a working-tree change compares.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    Staged,
    Unstaged,
    Untracked,
}

impl Stage {
    pub fn parse(stage: &str) -> Option<Stage> {
        match stage {
            "staged" => Some(Stage::Staged),
            "unstaged" => Some(Stage::Unstaged),
            "untracked" => Some(Stage::Untracked),
            _ => None,
        }
    }
}

/// Where both sides come from, and a fingerprint of exactly those bytes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkingTreeSources {
    pub base: SideSource,
    pub head: SideSource,
    /// Changes whenever either side does (blob ids, index, disk `lstat`).
    pub fingerprint: String,
}

fn wt_exec(git: &dyn ContentGit, args: &[&str]) -> Res<String> {
    git.exec(&strings(args), Some(WORKING_TREE_GIT_TIMEOUT_MS)).map_err(failed)
}

fn resolve_head(git: &dyn ContentGit) -> Option<String> {
    let sha = wt_exec(git, &["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).ok()?;
    let sha = js_trim(&sha);
    (!sha.is_empty()).then(|| sha.to_owned())
}

fn head_entry(git: &dyn ContentGit, rel_path: &str) -> Res<Option<BlobEntry>> {
    let out = wt_exec(git, &["ls-tree", "--full-tree", "HEAD", "--", rel_path])?;
    Ok(if out.is_empty() { None } else { parse_ls_tree_line(out.split('\n').next().unwrap_or("")) })
}

fn index_entry(git: &dyn ContentGit, rel_path: &str) -> Res<Option<BlobEntry>> {
    let out = wt_exec(git, &["--literal-pathspecs", "ls-files", "-s", "--", rel_path])?;
    Ok(out.split('\n').find_map(parse_ls_files_stage_line))
}

/// Resolve both sides of a working-tree change without reading their bytes.
pub fn resolve_working_tree_sources(
    np: NodePath,
    git: &dyn ContentGit,
    repo_root: &str,
    abs_path: &str,
    base_abs_path: &str,
    stage: Stage,
) -> Res<WorkingTreeSources> {
    let base = match stage {
        Stage::Untracked => SideSource::Missing { git_ref: String::new() },
        Stage::Unstaged => {
            let entry = index_entry(git, &to_repo_relative(np, repo_root, base_abs_path))?;
            SideSource::from_entry(INDEX_REF, entry)
        }
        Stage::Staged => match resolve_head(git) {
            Some(sha) => {
                let entry = head_entry(git, &to_repo_relative(np, repo_root, base_abs_path))?;
                SideSource::from_entry(&sha, entry)
            }
            None => SideSource::Missing { git_ref: String::new() },
        },
    };
    let head = match stage {
        Stage::Staged => {
            let entry = index_entry(git, &to_repo_relative(np, repo_root, abs_path))?;
            SideSource::from_entry(INDEX_REF, entry)
        }
        _ => match stat_disk(abs_path) {
            Some(disk) => SideSource::Disk { abs_path: abs_path.into(), disk },
            None => SideSource::Missing { git_ref: WORKTREE_REF.into() },
        },
    };
    let fingerprint = format!("{}|{}", base.fingerprint(), head.fingerprint());
    Ok(WorkingTreeSources { base, head, fingerprint })
}

/// Read both resolved sides of a working-tree change.
pub fn build_working_tree_content(
    np: NodePath,
    git: &dyn ContentGit,
    request_path: &str,
    abs_path: &str,
    sources: &WorkingTreeSources,
) -> Res<FileContent> {
    build_content(np, git, request_path, abs_path, &sources.base, &sources.head)
}

// ─────────────────────────────────────────────────────────────────────────────
// Git refs
// ─────────────────────────────────────────────────────────────────────────────

/// A request path as a repository-relative path, or the 400.
pub fn resolve_content_path(np: NodePath, repo_root: &str, request_path: &str) -> Res<String> {
    match resolve_working_tree_path(np, repo_root, request_path) {
        Some(abs) if !request_path.contains('\0') => Ok(to_repo_relative(np, repo_root, &abs)),
        _ => Err(ContentError::BadRequest(OUTSIDE_WORKSPACE.into())),
    }
}

/// The refs a commit's file diff compares.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedRefs {
    /// Repository-relative path of the file.
    pub file_path: String,
    /// The commit (or the branch range's HEAD).
    pub head_ref: String,
    /// The first parent, `""` for a root commit (or the merge base).
    pub base_ref: String,
}

fn is_hash_shaped(hash: &str) -> bool {
    (4..=64).contains(&hash.len()) && hash.bytes().all(|b| b.is_ascii_hexdigit())
}

/// A commit's hash and first parent, after validating the hash and path.
pub fn resolve_commit_file_refs(
    np: NodePath,
    git: &dyn ContentGit,
    repo_root: &str,
    hash: &str,
    request_path: &str,
) -> Res<ResolvedRefs> {
    if !is_hash_shaped(hash) {
        return Err(ContentError::BadRequest("Invalid commit hash".into()));
    }
    let file_path = resolve_content_path(np, repo_root, request_path)?;
    let ancestry = git
        .exec(&strings(&["rev-list", "--parents", "-n", "1", hash, "--"]), None)
        .map_err(|_| ContentError::BadRequest("Failed to resolve commit hash".into()))?;
    let mut parts = ancestry.split(is_js_whitespace).filter(|p| !p.is_empty());
    let head_ref = parts.next().unwrap_or("").to_owned();
    if head_ref.is_empty() {
        return Err(ContentError::NotFound("Commit".into()));
    }
    let base_ref = parts.next().unwrap_or("").to_owned();
    Ok(ResolvedRefs { file_path, head_ref, base_ref })
}

/// HEAD and its merge base with `base_ref`.
pub fn resolve_branch_range_refs(
    np: NodePath,
    git: &dyn ContentGit,
    repo_root: &str,
    base_ref: &str,
    request_path: &str,
) -> Res<ResolvedRefs> {
    let file_path = resolve_content_path(np, repo_root, request_path)?;
    let head_ref =
        git.exec(&strings(&["rev-parse", "--verify", "HEAD^{commit}"]), None).map_err(failed)?;
    let head_ref = js_trim(&head_ref).to_owned();
    let merge_base =
        git.exec(&strings(&["merge-base", base_ref, &head_ref]), None).map_err(failed)?;
    let merge_base = js_trim(&merge_base).to_owned();
    Ok(ResolvedRefs { file_path, head_ref, base_ref: merge_base })
}

/// Which diff names a ref pair's changed files.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChangeSource {
    /// A commit against its first parent (a root commit against nothing).
    Commit,
    /// A branch range against its merge base.
    BranchRange,
    /// A pull request's base and head, read from local objects.
    PullRequest,
}

impl ChangeSource {
    pub fn parse(source: &str) -> Option<ChangeSource> {
        match source {
            "commit" => Some(ChangeSource::Commit),
            "branch-range" => Some(ChangeSource::BranchRange),
            "pull-request" => Some(ChangeSource::PullRequest),
            _ => None,
        }
    }

    fn not_found(self) -> ContentError {
        ContentError::NotFound(
            match self {
                ChangeSource::Commit => "Changed commit file",
                ChangeSource::BranchRange => "Changed branch-range file",
                ChangeSource::PullRequest => "Changed pull-request file",
            }
            .into(),
        )
    }
}

fn read_tree_entry(git: &dyn ContentGit, git_ref: &str, file_path: &str) -> Res<Option<BlobEntry>> {
    if git_ref.is_empty() {
        return Ok(None);
    }
    let out = git
        .exec(
            &strings(&[
                "--literal-pathspecs",
                "ls-tree",
                "-z",
                "--full-tree",
                git_ref,
                "--",
                file_path,
            ]),
            None,
        )
        .map_err(failed)?;
    Ok(out.split('\0').find_map(|record| match parse_ls_tree_record(record) {
        Some((entry, path)) if path == file_path => Some(entry),
        _ => None,
    }))
}

/// Both sides of one changed file between two refs (`loadRefFileContent`).
pub fn load_ref_file_content(
    np: NodePath,
    git: &dyn ContentGit,
    request_path: &str,
    base_ref: &str,
    head_ref: &str,
    change: &RefFileChange,
) -> Res<FileContent> {
    let path = change.path.as_deref().unwrap_or("");
    let base_entry = read_tree_entry(git, base_ref, change.old_path.as_deref().unwrap_or(path))?;
    let head_entry = read_tree_entry(git, head_ref, path)?;
    build_content(
        np,
        git,
        request_path,
        request_path,
        &SideSource::from_entry(base_ref, base_entry),
        &SideSource::from_entry(head_ref, head_entry),
    )
}

fn is_missing_object_error(message: &str) -> bool {
    let message = message.to_lowercase();
    [
        "bad object",
        "unknown revision",
        "invalid object",
        "not a valid object name",
        "needed a single revision",
    ]
    .iter()
    .any(|words| message.contains(words))
}

/// Find `file_path` among the files changed between the refs and read both
/// sides. A pull request whose objects are not local answers `None`.
pub fn load_changed_file_content(
    np: NodePath,
    git: &dyn ContentGit,
    request_path: &str,
    file_path: &str,
    base_ref: &str,
    head_ref: &str,
    source: ChangeSource,
) -> Res<Option<FileContent>> {
    let load = || -> Res<FileContent> {
        let args = if source == ChangeSource::Commit && base_ref.is_empty() {
            strings(&[
                "diff-tree",
                "--root",
                "--no-commit-id",
                "-r",
                "--name-status",
                "-z",
                "-M",
                "-C",
                head_ref,
                "--",
            ])
        } else {
            strings(&["diff", "--name-status", "-z", "-M", "-C", base_ref, head_ref, "--"])
        };
        let output = git.exec(&args, None).map_err(failed)?;
        let change = parse_ref_file_changes(&output)
            .into_iter()
            .find(|change| change.path.as_deref() == Some(file_path))
            .ok_or_else(|| source.not_found())?;
        load_ref_file_content(np, git, request_path, base_ref, head_ref, &change)
    };
    match load() {
        Ok(content) => Ok(Some(content)),
        Err(error)
            if source == ChangeSource::PullRequest && is_missing_object_error(&error.message()) =>
        {
            Ok(None)
        }
        Err(error) => Err(error),
    }
}

/// A snapshot's new side equals the working copy's exact bytes.
pub fn snapshot_matches_working_copy(
    np: NodePath,
    repo_root: &str,
    file_path: &str,
    head_content: Option<&str>,
) -> Res<bool> {
    let Some(head_content) = head_content else { return Ok(false) };
    let abs_path = resolve_working_tree_path(np, repo_root, file_path)
        .ok_or_else(|| ContentError::BadRequest(OUTSIDE_WORKSPACE.into()))?;
    match stat_disk(&abs_path) {
        Some(disk) if disk.is_file && disk.size <= MAX_CONTENT_BYTES => {}
        _ => return Ok(false),
    }
    let bytes = std::fs::read(&abs_path).map_err(|e| failed(fs_error(&e, "open", &abs_path)))?;
    Ok(bytes == head_content.as_bytes())
}

// ─────────────────────────────────────────────────────────────────────────────
// Provider
// ─────────────────────────────────────────────────────────────────────────────

/// Both sides fetched through the provider API (`None`: the side is absent).
pub fn build_provider_content(
    np: NodePath,
    request_path: &str,
    base_sha: &str,
    head_sha: &str,
    base: Option<&[u8]>,
    head: Option<&[u8]>,
) -> FileContent {
    let len = |side: Option<&[u8]>| side.map_or(0, |b| b.len() as u64);
    let too_large = len(base) > MAX_CONTENT_BYTES || len(head) > MAX_CONTENT_BYTES;
    let binary = !too_large && (base.is_some_and(is_binary) || head.is_some_and(is_binary));
    let side = |git_ref: &str, bytes: Option<&[u8]>| FileSide {
        content: match bytes {
            Some(bytes) if !binary && !too_large => decode(bytes),
            _ => String::new(),
        },
        git_ref: git_ref.into(),
        exists: bytes.is_some(),
    };
    FileContent {
        path: request_path.into(),
        file_name: np.basename(request_path),
        language: language_from_path(np, request_path),
        base: side(base_sha, base),
        head: side(head_sha, head),
        binary,
        too_large,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_tree_and_stage_lines() {
        let sha = "a".repeat(40);
        assert_eq!(
            parse_ls_tree_line(&format!("100644 blob {sha}\tsrc/a.ts")),
            Some(BlobEntry { mode: "100644".into(), sha: sha.clone() })
        );
        assert_eq!(parse_ls_tree_line(""), None);
        assert_eq!(parse_ls_tree_line(&format!("100644 blob {}\tx", "a".repeat(39))), None);
        assert_eq!(parse_ls_tree_line(&format!("100644 blob {}\tx", "A".repeat(40))), None);
        assert_eq!(
            parse_ls_files_stage_line(&format!("100755 {sha} 0\tbin/run")),
            Some(BlobEntry { mode: "100755".into(), sha: sha.clone() })
        );
        assert_eq!(parse_ls_files_stage_line(&format!("100644 {sha} 2\tconflict.ts")), None);
    }

    #[test]
    fn parses_changes() {
        let changes = parse_ref_file_changes("M\0a b\0R100\0old\0new\tname\0C75\0src\0dst\0");
        assert_eq!(changes.len(), 3);
        assert_eq!(changes[1].old_path.as_deref(), Some("old"));
        assert_eq!(changes[1].path.as_deref(), Some("new\tname"));
        assert_eq!(parse_ref_file_changes(""), vec![]);
        assert_eq!(parse_ref_file_changes("M"), vec![RefFileChange { path: None, old_path: None }]);
    }

    #[test]
    fn a_working_copy_past_the_size_guard_never_matches() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_str().unwrap();
        let np = NodePath::new(cfg!(windows), root);
        let text = "A".repeat(MAX_CONTENT_BYTES as usize + 1);
        std::fs::write(dir.path().join("a.ts"), &text).unwrap();
        assert_eq!(snapshot_matches_working_copy(np, root, "a.ts", Some(&text)), Ok(false));
        assert_eq!(
            snapshot_matches_working_copy(np, root, "../a.ts", Some("")),
            Err(ContentError::BadRequest(OUTSIDE_WORKSPACE.into()))
        );
    }

    #[test]
    fn sniffs_binary_in_the_first_8000_bytes() {
        assert!(!is_binary(b"plain"));
        assert!(is_binary(b"a\0"));
        let mut late = vec![b'a'; 8000];
        late.push(0);
        assert!(!is_binary(&late));
    }

    #[test]
    fn languages_and_parse_int() {
        let np = NodePath::new(false, "/");
        assert_eq!(language_from_path(np, "src/Foo.TS"), "ts");
        assert_eq!(language_from_path(np, "Makefile"), "");
        assert_eq!(language_from_path(np, ".gitignore"), "");
        assert_eq!(parse_int("42"), 42.0);
        assert!(parse_int("x").is_nan());
    }
}
