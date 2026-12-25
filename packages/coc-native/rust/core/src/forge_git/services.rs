//! forge's `WorkingTreeService` and `GitRangeService` (was
//! `git/working-tree-service.ts` and `git/git-range-service.ts`), and the
//! local patch loaders' entry points, as one operation dispatcher.
//!
//! Operation names are `wt.<method>`, `range.<method>` and `patch.<loader>`.
//! Each answers the JSON the TypeScript resolved with (key order included)
//! plus the error lines it logged (`getLogger().error('Git', ...)`), which
//! the wrapper forwards. Git runs through [`RepoGit`], so a repository inside
//! a WSL distro works the same way as one on the host. The default-branch
//! cache stays in the wrapper: it belongs to one service instance.
//!
//! Pinned to the TypeScript by `tests/fixtures/forge_git_services/golden.json`.

use std::cell::RefCell;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use coc_base::workspace::{node_path_join, node_path_resolve, win32_normalize};

use crate::forge_git::branch_service::{mkdtemp, node_fs_error, node_is_absolute};
use crate::forge_git::local_patch::{
    commit_file_json, commit_files_json, load_commit_metadata, load_local_patch, local_patch_json,
    parse_full_diff_json, LocalPatchOptions, LocalPatchSource,
};
use crate::forge_git::repo::{ExecOptions, RepoGit};
use crate::forge_utils::{is_js_whitespace, js_trim};
use crate::git::patch::PatchResult;
use crate::git::range::BaseMode;
use crate::repo_files::locale_compare;
use crate::transcripts::json::Json;

/// What a cancelled operation rejects with; the wrapper throws the signal's
/// reason instead.
pub const ABORTED: &str = "The operation was aborted";

/// Bytes read from one untracked file for a commit diff; the rest is elided.
const UNTRACKED_PREVIEW_BYTES: u64 = 8 * 1024;
/// Total untracked-file bytes read; later files are listed without content.
const UNTRACKED_TOTAL_BYTES: u64 = 64 * 1024;
/// `git commit` may run hooks.
const COMMIT_TIMEOUT_MS: u64 = 120_000;
/// `loadCommitFiles`' default.
const COMMIT_FILES_TIMEOUT_MS: u64 = 30_000;

/// The answer when fresh status no longer matches what the caller confirmed.
pub const WORKING_TREE_REVERT_STALE: &str =
    "This file changed since the list was loaded. Refresh and try again.";

// ─────────────────────────────────────────────────────────────────────────────
// JSON and Node path helpers
// ─────────────────────────────────────────────────────────────────────────────

fn obj(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

fn s(text: impl Into<String>) -> Json {
    Json::Str(text.into())
}

fn n(value: f64) -> Json {
    Json::Num(value)
}

fn ok() -> Json {
    obj(vec![("success", Json::Bool(true))])
}

fn fail(error: impl Into<String>) -> Json {
    obj(vec![("success", Json::Bool(false)), ("error", s(error))])
}

fn field<'a>(input: &'a Json, key: &str) -> Option<&'a Json> {
    match input.get(key) {
        Some(Json::Null) | None => None,
        other => other,
    }
}

fn text(input: &Json, key: &str) -> String {
    field(input, key).and_then(Json::as_str).unwrap_or("").to_owned()
}

fn opt_text(input: &Json, key: &str) -> Option<String> {
    field(input, key).and_then(Json::as_str).map(str::to_owned)
}

fn number(input: Option<&Json>, key: &str) -> Option<f64> {
    match input.and_then(|i| field(i, key)) {
        Some(Json::Num(value)) => Some(*value),
        _ => None,
    }
}

fn truthy(value: Option<&Json>) -> bool {
    match value {
        None | Some(Json::Null) => false,
        Some(Json::Bool(b)) => *b,
        Some(Json::Num(n)) => *n != 0.0 && !n.is_nan(),
        Some(Json::Str(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

fn strings(input: &Json, key: &str) -> Vec<String> {
    field(input, key)
        .and_then(Json::as_array)
        .map(|items| items.iter().map(|v| v.as_str().unwrap_or("").to_owned()).collect())
        .unwrap_or_default()
}

fn win32() -> bool {
    cfg!(windows)
}

fn is_sep(c: char) -> bool {
    c == '/' || (win32() && c == '\\')
}

/// Node's `path.join` on this host.
fn join(base: &str, rel: &str) -> String {
    node_path_join(win32(), &[base, rel])
}

/// Node's `path.normalize` on this host.
fn normalize(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    if win32() {
        win32_normalize(path)
    } else {
        // `path.posix.join` of one part is its normalisation.
        node_path_join(false, &[path])
    }
}

/// Node's `path.basename` on this host.
fn basename(path: &str) -> String {
    let trimmed = path.trim_end_matches(is_sep);
    let trimmed = if trimmed.is_empty() { path } else { trimmed };
    let start = trimmed.rfind(is_sep).map_or(0, |i| i + 1);
    let mut name = &trimmed[start..];
    if win32() && start == 0 && name.len() >= 2 && name.as_bytes()[1] == b':' {
        name = &name[2..];
    }
    name.to_owned()
}

/// Node's `path.relative` on this host.
fn relative(from: &str, to: &str) -> String {
    let from = node_path_resolve(win32(), from);
    let to = node_path_resolve(win32(), to);
    let sep = if win32() { '\\' } else { '/' };
    let fold = |p: &str| if win32() { p.to_lowercase() } else { p.to_owned() };
    if fold(&from) == fold(&to) {
        return String::new();
    }
    let split = |p: &str| -> Vec<String> {
        p.split(sep).filter(|seg| !seg.is_empty()).map(str::to_owned).collect()
    };
    let (a, b) = (split(&from), split(&to));
    if win32() && a.first().map(|x| fold(x)) != b.first().map(|x| fold(x)) {
        return to;
    }
    let common = a.iter().zip(&b).take_while(|(x, y)| fold(x) == fold(y)).count();
    let mut parts: Vec<String> = vec!["..".into(); a.len() - common];
    parts.extend(b[common..].iter().cloned());
    parts.join(&sep.to_string())
}

/// JS `a < b` order (UTF-16 code units).
fn js_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

/// JS `text.replace(/\s+$/, '')`.
fn trim_end_js(text: &str) -> &str {
    text.trim_end_matches(is_js_whitespace)
}

// ─────────────────────────────────────────────────────────────────────────────
// Working-tree rows
// ─────────────────────────────────────────────────────────────────────────────

/// One `GitChange`.
#[derive(Debug, Clone)]
struct Change {
    file_path: String,
    original_path: Option<String>,
    status: String,
    stage: String,
    stats: Option<(bool, u32, u32)>,
}

impl Change {
    fn json(&self, root: &str, name: &str) -> Json {
        let mut entries = vec![("filePath", s(&self.file_path))];
        if let Some(original) = &self.original_path {
            entries.push(("originalPath", s(original)));
        }
        entries.extend([
            ("status", s(&self.status)),
            ("stage", s(&self.stage)),
            ("repositoryRoot", s(root)),
            ("repositoryName", s(name)),
        ]);
        if let Some((binary, additions, deletions)) = self.stats {
            entries.push(("isBinary", Json::Bool(binary)));
            if !binary {
                entries.push(("additions", n(f64::from(additions))));
                entries.push(("deletions", n(f64::from(deletions))));
            }
        }
        obj(entries)
    }
}

/// The status fields a revert plan reads (`WorkingTreeRevertRow`).
struct RevertRow {
    file_path: String,
    stage: String,
    status: String,
    original_path: Option<String>,
}

fn revert_kind(stage: &str, status: &str) -> Option<&'static str> {
    if stage == "untracked" {
        return Some("delete-untracked");
    }
    if stage == "staged" {
        return ["modified", "added", "deleted", "renamed", "copied"]
            .contains(&status)
            .then_some("restore-from-head");
    }
    // An unstaged `added` row is an intent-to-add file: `checkout --` would empty it.
    if status == "added" {
        return Some("restore-from-head");
    }
    (status == "modified" || status == "deleted").then_some("discard-unstaged")
}

fn revert_key(row: &RevertRow) -> String {
    Json::Arr(vec![
        s(normalize(&row.file_path)),
        s(&row.stage),
        s(&row.status),
        row.original_path
            .as_deref()
            .filter(|p| !p.is_empty())
            .map_or(Json::Null, |p| s(normalize(p))),
    ])
    .stringify()
}

// ─────────────────────────────────────────────────────────────────────────────
// The services
// ─────────────────────────────────────────────────────────────────────────────

/// One log line: the message and the error's message.
pub struct LogLine {
    pub message: String,
    pub error: Option<String>,
}

/// One repository's working-tree, range and patch operations.
pub struct GitServices<'a> {
    repo: &'a RepoGit<'a>,
    cancellation: Arc<AtomicBool>,
    logs: RefCell<Vec<LogLine>>,
}

type Answer = Result<Json, String>;

impl<'a> GitServices<'a> {
    /// `cancellation` is the caller's abort flag (range and patch reads).
    pub fn new(repo: &'a RepoGit<'a>, cancellation: Arc<AtomicBool>) -> Self {
        GitServices { repo, cancellation, logs: RefCell::new(Vec::new()) }
    }

    pub fn take_logs(&self) -> Vec<LogLine> {
        std::mem::take(&mut self.logs.borrow_mut())
    }

    fn log(&self, message: impl Into<String>, error: Option<&str>) {
        self.logs
            .borrow_mut()
            .push(LogLine { message: message.into(), error: error.map(str::to_owned) });
    }

    fn root(&self) -> &str {
        self.repo.repo_root()
    }

    fn name(&self) -> String {
        basename(self.root())
    }

    fn aborted(&self) -> bool {
        self.cancellation.load(Ordering::Acquire)
    }

    fn check_aborted(&self) -> Result<(), String> {
        if self.aborted() {
            Err(ABORTED.into())
        } else {
            Ok(())
        }
    }

    /// The working-tree runner: 30 s unless `timeout`, arguments translated
    /// for a WSL distro, no `safe.directory` write.
    fn run_git(&self, args: &[&str], timeout_ms: Option<u64>) -> Result<String, String> {
        let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
        let mut options = ExecOptions::working_tree();
        if let Some(timeout_ms) = timeout_ms {
            options.timeout_ms = timeout_ms;
        }
        self.repo.exec(&args, &options).map_err(|e| e.to_string())
    }

    fn patch(
        &self,
        source: LocalPatchSource,
        file: Option<&str>,
        options: LocalPatchOptions,
        cancellation: Arc<AtomicBool>,
    ) -> Result<PatchResult, String> {
        load_local_patch(self.repo, &source, file, options, cancellation)
    }

    // ── WorkingTreeService ──────────────────────────────────────────────────

    fn get_all_changes(
        &self,
        include_stats: bool,
        throw_on_error: bool,
    ) -> Result<Vec<Change>, String> {
        let root = self.root().to_owned();
        let absolute = |value: &str| {
            if node_is_absolute(value) {
                value.to_owned()
            } else {
                join(&root, value)
            }
        };
        let entries = match self.repo.status_entries() {
            Ok(entries) => entries,
            Err(error) => {
                let message = error.to_string();
                self.log("getAllChanges failed", Some(&message));
                return if throw_on_error { Err(message) } else { Ok(Vec::new()) };
            }
        };
        let mut changes: Vec<Change> = entries
            .into_iter()
            .map(|entry| Change {
                file_path: absolute(&entry.path),
                original_path: entry
                    .original_path
                    .as_deref()
                    .filter(|p| !p.is_empty())
                    .map(absolute),
                status: entry.status.as_str().to_owned(),
                stage: entry.stage.as_str().to_owned(),
                stats: None,
            })
            .collect();
        if include_stats {
            // One batched patch per populated section, never one diff per row.
            for stage in ["staged", "unstaged"] {
                if !changes.iter().any(|c| c.stage == stage && c.status != "conflict") {
                    continue;
                }
                let loaded = self.patch(
                    LocalPatchSource::WorkingTree {
                        scope: stage.into(),
                        headings: false,
                        old_path: None,
                    },
                    None,
                    LocalPatchOptions { context_lines: Some(0), max_lines: Some(0) },
                    Arc::new(AtomicBool::new(false)),
                );
                match loaded {
                    Ok(patch) => {
                        for change in changes
                            .iter_mut()
                            .filter(|c| c.stage == stage && c.status != "conflict")
                        {
                            // A Map: the last file with a joined path wins.
                            if let Some(file) = patch
                                .files
                                .iter()
                                .rev()
                                .find(|f| join(&root, &f.path) == change.file_path)
                            {
                                change.stats =
                                    Some((file.is_binary, file.additions, file.deletions));
                            }
                        }
                    }
                    Err(error) => {
                        self.log(format!("{stage} line counts unavailable"), Some(&error));
                    }
                }
            }
        }
        Ok(changes)
    }

    fn changes_json(&self, changes: &[Change]) -> Json {
        let (root, name) = (self.root(), self.name());
        Json::Arr(changes.iter().map(|c| c.json(root, &name)).collect())
    }

    fn stage_file(&self, file: &str) -> Json {
        match self.run_git(&["add", "--", file], None) {
            Ok(_) => ok(),
            Err(error) => {
                self.log(format!("stageFile failed: {file}"), Some(&error));
                fail(error)
            }
        }
    }

    fn stage_files(&self, files: &[String]) -> Json {
        let mut errors: Vec<String> = Vec::new();
        if !files.is_empty() {
            let mut args = vec!["add", "--"];
            args.extend(files.iter().map(String::as_str));
            if self.run_git(&args, None).is_err() {
                for file in files {
                    if let Err(error) = self.run_git(&["add", "--", file], None) {
                        errors.push(format!("{file}: {error}"));
                    }
                }
            }
        }
        obj(vec![
            ("success", Json::Bool(errors.is_empty())),
            ("staged", n((files.len() - errors.len()) as f64)),
            ("errors", Json::Arr(errors.into_iter().map(Json::Str).collect())),
        ])
    }

    fn unstage_file(&self, file: &str) -> Json {
        match self.unstage_paths(&[file.to_owned()]).into_iter().next() {
            None => ok(),
            Some(error) => {
                self.log(format!("unstageFile failed: {file}"), Some(&error));
                fail(error)
            }
        }
    }

    fn unstage_paths(&self, files: &[String]) -> Vec<String> {
        if files.is_empty() {
            return Vec::new();
        }
        let changes = match self.get_all_changes(false, true) {
            Ok(changes) => changes,
            Err(error) => return files.iter().map(|file| format!("{file}: {error}")).collect(),
        };
        let paths_for = |file: &str| {
            let absolute =
                if node_is_absolute(file) { file.to_owned() } else { join(self.root(), file) };
            let mut paths = vec![file.to_owned()];
            for change in changes.iter().filter(|change| {
                change.stage == "staged"
                    && change.status == "renamed"
                    && normalize(&change.file_path) == normalize(&absolute)
            }) {
                if let Some(original) = &change.original_path {
                    if !paths.contains(original) {
                        paths.push(original.clone());
                    }
                }
            }
            paths
        };
        let paths: Vec<Vec<String>> = files.iter().map(|file| paths_for(file)).collect();
        let mut args = vec!["reset", "HEAD", "--"];
        args.extend(paths.iter().flatten().map(String::as_str));
        let mut errors = Vec::new();
        if self.run_git(&args, None).is_err() {
            for (file, paths) in files.iter().zip(&paths) {
                let mut args = vec!["reset", "HEAD", "--"];
                args.extend(paths.iter().map(String::as_str));
                if self.run_git(&args, None).is_err() {
                    let mut args = vec!["rm", "--cached", "--"];
                    args.extend(paths.iter().map(String::as_str));
                    if let Err(error) = self.run_git(&args, None) {
                        errors.push(format!("{file}: {error}"));
                    }
                }
            }
        }
        errors
    }

    fn unstage_files(&self, files: &[String]) -> Json {
        let errors = self.unstage_paths(files);
        obj(vec![
            ("success", Json::Bool(errors.is_empty())),
            ("unstaged", n((files.len() - errors.len()) as f64)),
            ("errors", Json::Arr(errors.into_iter().map(Json::Str).collect())),
        ])
    }

    fn discard_changes(&self, file: &str) -> Json {
        let changes = match self.get_all_changes(false, true) {
            Ok(changes) => changes,
            Err(error) => return fail(error),
        };
        let absolute =
            if node_is_absolute(file) { file.to_owned() } else { join(self.root(), file) };
        let same = |change: &&Change| normalize(&change.file_path) == normalize(&absolute);
        if changes
            .iter()
            .filter(same)
            .any(|change| change.stage == "staged" && change.status == "renamed")
        {
            return fail("This rename is staged. Unstage it before discarding.");
        }
        match self.run_git(&["checkout", "--", file], None) {
            Ok(_) => ok(),
            Err(error) => {
                self.log(format!("discardChanges failed: {file}"), Some(&error));
                fail(error)
            }
        }
    }

    /// `git checkout -- <paths>`, per file when the batch fails.
    fn discard_paths(&self, files: &[String]) -> (usize, Vec<String>) {
        let mut errors = Vec::new();
        if files.is_empty() {
            return (0, errors);
        }
        let mut args = vec!["checkout", "--"];
        args.extend(files.iter().map(String::as_str));
        if self.run_git(&args, None).is_err() {
            for file in files {
                if let Err(error) = self.run_git(&["checkout", "--", file], None) {
                    errors.push(format!("{file}: {error}"));
                }
            }
        }
        (files.len() - errors.len(), errors)
    }

    fn discard_all(&self) -> Json {
        let unique = |changes: &[Change], stage: &str| -> Vec<String> {
            let mut out: Vec<String> = Vec::new();
            for change in changes.iter().filter(|c| c.stage == stage) {
                if !out.contains(&change.file_path) {
                    out.push(change.file_path.clone());
                }
            }
            out
        };
        let initial = match self.get_all_changes(false, true) {
            Ok(changes) => changes,
            Err(error) => {
                return obj(vec![
                    ("success", Json::Bool(false)),
                    ("discarded", n(0.0)),
                    ("errors", Json::Arr(vec![s(error)])),
                ])
            }
        };
        if initial.is_empty() {
            return obj(vec![
                ("success", Json::Bool(true)),
                ("discarded", n(0.0)),
                ("errors", Json::Arr(Vec::new())),
            ]);
        }
        let mut errors: Vec<String> = Vec::new();
        let staged = unique(&initial, "staged");
        if !staged.is_empty() {
            errors.extend(self.unstage_paths(&staged).into_iter().map(|e| format!("unstage {e}")));
        }
        let remaining = if staged.is_empty() {
            initial
        } else {
            match self.get_all_changes(false, true) {
                Ok(changes) => changes,
                Err(error) => {
                    return obj(vec![
                        ("success", Json::Bool(false)),
                        ("discarded", n(0.0)),
                        ("errors", Json::Arr(vec![s(error)])),
                    ])
                }
            }
        };
        let (discarded, discard_errors) = self.discard_paths(&unique(&remaining, "unstaged"));
        errors.extend(discard_errors.into_iter().map(|e| format!("discard {e}")));
        let mut deleted = 0;
        for file in unique(&remaining, "untracked") {
            match self.delete_untracked_file(&file).get("error").and_then(Json::as_str) {
                None => deleted += 1,
                Some(error) => errors.push(format!("delete {file}: {error}")),
            }
        }
        match self.get_all_changes(false, true) {
            Ok(changes) if !changes.is_empty() => {
                let mut paths = Vec::new();
                for change in &changes {
                    if !paths.contains(&change.file_path) {
                        paths.push(change.file_path.clone());
                    }
                }
                let paths =
                    paths.iter().map(|path| relative(self.root(), path)).collect::<Vec<_>>();
                let shown = paths.iter().take(3).cloned().collect::<Vec<_>>();
                let more = paths.len().saturating_sub(shown.len());
                let suffix = if more == 0 { String::new() } else { format!(" and {more} more") };
                errors.push(format!(
                    "Changes remain after discard all: {}{suffix}.",
                    shown.join(", ")
                ));
            }
            Err(error) => errors.push(format!("check remaining changes: {error}")),
            _ => {}
        }
        obj(vec![
            ("success", Json::Bool(errors.is_empty())),
            ("discarded", n((discarded + deleted) as f64)),
            ("errors", Json::Arr(errors.into_iter().map(Json::Str).collect())),
        ])
    }

    fn wt_file_diff(&self, file: &str, staged: bool) -> Json {
        let scope = if staged { "staged" } else { "unstaged" };
        match self.patch(
            LocalPatchSource::WorkingTree { scope: scope.into(), headings: false, old_path: None },
            Some(file),
            LocalPatchOptions { context_lines: Some(99_999), max_lines: None },
            Arc::new(AtomicBool::new(false)),
        ) {
            Ok(patch) => s(patch.content.raw),
            Err(error) => {
                self.log(format!("getFileDiff failed: {file}"), Some(&error));
                s("")
            }
        }
    }

    /// `deleteUntrackedFile` minus its logging.
    fn delete_untracked(&self, file: &str) -> Result<(), String> {
        let Ok(meta) = std::fs::metadata(file) else {
            return Err(format!("File does not exist: {file}"));
        };
        if meta.is_dir() {
            std::fs::remove_dir_all(file).map_err(|e| node_fs_error(&e, "rm", file))
        } else {
            std::fs::remove_file(file).map_err(|e| node_fs_error(&e, "unlink", file))
        }
    }

    fn delete_untracked_file(&self, file: &str) -> Json {
        match self.delete_untracked(file) {
            Ok(()) => ok(),
            Err(error) => {
                if !error.starts_with("File does not exist: ") {
                    self.log(format!("deleteUntrackedFile failed: {file}"), Some(&error));
                }
                fail(error)
            }
        }
    }

    fn revert_change(&self, request: &Json) -> Json {
        let file = text(request, "filePath");
        match self.try_revert(request, &file) {
            Ok(answer) => answer,
            Err(error) => {
                self.log(format!("revertChange failed: {file}"), Some(&error));
                fail(error)
            }
        }
    }

    fn try_revert(&self, request: &Json, file: &str) -> Result<Json, String> {
        let stage = text(request, "stage");
        let fresh = self.get_all_changes(false, true)?;
        let Some(target) = fresh
            .iter()
            .find(|row| row.stage == stage && normalize(&row.file_path) == normalize(file))
        else {
            return Ok(fail(WORKING_TREE_REVERT_STALE));
        };
        let Some(kind) = revert_kind(&target.stage, &target.status) else {
            return Ok(fail(if target.status == "conflict" {
                "Resolve the merge conflict before reverting this file.".to_owned()
            } else {
                format!("Cannot revert a {} change.", target.status)
            }));
        };
        let mut paths = vec![target.file_path.clone()];
        if kind == "restore-from-head" && target.status == "renamed" {
            if let Some(original) = target.original_path.clone().filter(|p| !p.is_empty()) {
                paths.push(original);
            }
        }
        let touched: Vec<String> = paths.iter().map(|p| normalize(p)).collect();
        let related: Vec<&Change> = fresh
            .iter()
            .filter(|row| {
                touched.contains(&normalize(&row.file_path))
                    || row.original_path.as_ref().is_some_and(|o| touched.contains(&normalize(o)))
            })
            .collect();
        let mut expected: Vec<String> = field(request, "expected")
            .and_then(Json::as_array)
            .unwrap_or(&[])
            .iter()
            .map(|row| {
                revert_key(&RevertRow {
                    file_path: text(row, "filePath"),
                    stage: text(row, "stage"),
                    status: text(row, "status"),
                    original_path: opt_text(row, "originalPath"),
                })
            })
            .collect();
        let mut actual: Vec<String> = related
            .iter()
            .map(|row| {
                revert_key(&RevertRow {
                    file_path: row.file_path.clone(),
                    stage: row.stage.clone(),
                    status: row.status.clone(),
                    original_path: row.original_path.clone(),
                })
            })
            .collect();
        expected.sort_by(|a, b| js_cmp(a, b));
        actual.sort_by(|a, b| js_cmp(a, b));
        if expected != actual {
            return Ok(fail(WORKING_TREE_REVERT_STALE));
        }
        for p in &paths {
            let rel = relative(self.root(), p);
            if rel.is_empty() || rel.starts_with("..") || node_is_absolute(&rel) {
                return Ok(fail(format!("Path is outside the repository: {p}")));
            }
        }
        if kind == "delete-untracked" {
            let meta = std::fs::symlink_metadata(&target.file_path)
                .map_err(|e| node_fs_error(&e, "lstat", &target.file_path))?;
            if meta.is_dir() {
                return Ok(fail(format!("Not deleting a directory: {}", target.file_path)));
            }
            std::fs::remove_file(&target.file_path)
                .map_err(|e| node_fs_error(&e, "unlink", &target.file_path))?;
            return Ok(ok());
        }
        if kind == "discard-unstaged" {
            self.run_git(&["restore", "--worktree", "--", &target.file_path], None)?;
            return Ok(ok());
        }
        if related.iter().any(|row| row.stage == "untracked") {
            return Ok(fail(
                "An untracked file at this path would be overwritten. Move or delete it first.",
            ));
        }
        if related.iter().any(|row| row.status == "conflict") {
            return Ok(fail("Resolve the merge conflict before reverting this file."));
        }
        let mut args = vec!["restore", "--source=HEAD", "--staged", "--worktree", "--"];
        args.extend(paths.iter().map(String::as_str));
        self.run_git(&args, None)?;
        Ok(ok())
    }

    /// A `git diff`-shaped section for one untracked file, content capped.
    fn untracked_section(&self, file: &str, budget: &mut u64) -> String {
        let sep = if win32() { "\\" } else { "/" };
        let rel = relative(self.root(), file).split(sep).collect::<Vec<_>>().join("/");
        let header = format!("diff --git a/{rel} b/{rel}\nnew file (untracked)\n");
        if *budget == 0 {
            return format!("{header}(content omitted)\n");
        }
        let mut read = || -> std::io::Result<String> {
            let meta = std::fs::metadata(file)?;
            if !meta.is_file() {
                return Ok(format!("{header}(not a regular file)\n"));
            }
            let size = meta.len().min(UNTRACKED_PREVIEW_BYTES).min(*budget);
            let mut buffer = vec![0u8; size as usize];
            let mut handle = std::fs::File::open(file)?;
            let mut filled = 0;
            while filled < buffer.len() {
                match std::io::Read::read(&mut handle, &mut buffer[filled..])? {
                    0 => break,
                    count => filled += count,
                }
            }
            if buffer.contains(&0) {
                return Ok(format!("{header}Binary file\n"));
            }
            *budget -= size;
            let text = String::from_utf8_lossy(&buffer).replace("\r\n", "\n");
            let lines: Vec<String> = text.split('\n').map(|line| format!("+{line}")).collect();
            let truncated = if meta.len() > size { "(truncated)\n" } else { "" };
            Ok(format!("{header}+++ b/{rel}\n{}\n{truncated}", lines.join("\n")))
        };
        read().unwrap_or_else(|_| format!("{header}(unreadable)\n"))
    }

    fn commit_mode(changes: &[Change]) -> &'static str {
        if changes.iter().any(|c| c.stage == "staged") {
            "staged"
        } else {
            "all"
        }
    }

    fn get_commit_context(&self) -> Answer {
        let changes = self.get_all_changes(false, true)?;
        let mode = Self::commit_mode(&changes);
        let files: Vec<Change> = if mode == "staged" {
            changes.into_iter().filter(|c| c.stage == "staged").collect()
        } else {
            changes
        };
        let mut parts: Vec<String> = Vec::new();
        let mut args = vec!["diff", "--no-color", "--no-ext-diff"];
        if mode == "staged" {
            args.push("--cached");
        }
        let tracked = self.run_git(&args, None)?;
        if !js_trim(&tracked).is_empty() {
            parts.push(trim_end_js(&tracked).to_owned());
        }
        if mode == "all" {
            let mut budget = UNTRACKED_TOTAL_BYTES;
            for change in files.iter().filter(|c| c.stage == "untracked") {
                let section = self.untracked_section(&change.file_path, &mut budget);
                parts.push(section.strip_suffix('\n').unwrap_or(&section).to_owned());
            }
        }
        let diff = if parts.is_empty() { String::new() } else { format!("{}\n", parts.join("\n")) };
        Ok(obj(vec![("mode", s(mode)), ("files", self.changes_json(&files)), ("diff", s(diff))]))
    }

    fn commit_changes(&self, message: &str) -> Json {
        let normalized = js_trim(&message.replace("\r\n", "\n")).to_owned();
        if normalized.is_empty() {
            return fail("Commit message must not be empty");
        }
        let mut temp: Option<std::path::PathBuf> = None;
        let result = (|| -> Answer {
            let changes = self.get_all_changes(false, true)?;
            if changes.is_empty() {
                return Ok(fail("Nothing to commit"));
            }
            let mode = Self::commit_mode(&changes);
            let count = if mode == "staged" {
                changes.iter().filter(|c| c.stage == "staged").count()
            } else {
                changes.len()
            };
            if mode == "all" {
                self.run_git(&["add", "-A"], None)?;
            }
            let dir = mkdtemp(&std::env::temp_dir(), "coc-commit-")?;
            temp = Some(dir.clone());
            let message_path = dir.join("COMMIT_EDITMSG");
            let message_text = message_path.to_string_lossy().into_owned();
            std::fs::write(&message_path, format!("{normalized}\n"))
                .map_err(|e| node_fs_error(&e, "open", &message_text))?;
            self.run_git(&["commit", "-F", &message_text], Some(COMMIT_TIMEOUT_MS))?;
            let hash = js_trim(&self.run_git(&["rev-parse", "HEAD"], None)?).to_owned();
            Ok(obj(vec![
                ("success", Json::Bool(true)),
                ("hash", s(hash)),
                ("mode", s(mode)),
                ("fileCount", n(count as f64)),
            ]))
        })();
        if let Some(dir) = temp {
            let _ = std::fs::remove_dir_all(dir);
        }
        result.unwrap_or_else(|error| {
            self.log("commitChanges failed", Some(&error));
            fail(error)
        })
    }

    // ── GitRangeService ─────────────────────────────────────────────────────

    fn root_exists(&self) -> bool {
        Path::new(self.root()).exists()
    }

    fn current_branch(&self) -> String {
        match self.repo.current_branch() {
            Ok(branch) => branch.filter(|b| !b.is_empty()).unwrap_or_else(|| "HEAD".into()),
            Err(error) => {
                self.log("Failed to get current branch", Some(&error.to_string()));
                "HEAD".into()
            }
        }
    }

    fn default_remote_branch(&self) -> Json {
        if !self.root_exists() {
            return Json::Null;
        }
        match self.repo.default_branch() {
            Ok(Some(found)) => {
                obj(vec![("name", s(found.name)), ("fromRemote", Json::Bool(found.from_remote))])
            }
            Ok(None) => Json::Null,
            Err(error) => {
                self.log("Failed to detect default branch", Some(&error.to_string()));
                Json::Null
            }
        }
    }

    fn upstream_branch(&self) -> Json {
        if !self.root_exists() {
            return Json::Null;
        }
        match self.repo.upstream_branch() {
            Ok(Some(upstream)) => s(upstream),
            _ => Json::Null,
        }
    }

    fn merge_base(&self, one: &str, two: &str) -> Option<String> {
        match self.repo.merge_base(one, two) {
            Ok(base) => base,
            Err(error) => {
                self.log(
                    format!("Failed to get merge base for {one}..{two}"),
                    Some(&error.to_string()),
                );
                None
            }
        }
    }

    fn count_ahead(&self, base: &str, head: &str) -> f64 {
        match self.repo.count_ahead(base, head) {
            Ok(count) => count,
            Err(error) => {
                self.log(
                    format!("Failed to count commits ahead for {base}..{head}"),
                    Some(&error.to_string()),
                );
                0.0
            }
        }
    }

    /// `getRangeMetadata`: `(files, additions, deletions)`.
    fn range_metadata(&self, base: &str, head: &str) -> Result<(Vec<Json>, f64, f64), String> {
        self.check_aborted()?;
        let loaded = self.patch(
            LocalPatchSource::Revision {
                mode: "range".into(),
                base: base.into(),
                head: Some(head.into()),
            },
            None,
            LocalPatchOptions::default(),
            self.cancellation.clone(),
        );
        match loaded {
            Ok(patch) => {
                let mut files: Vec<_> = patch.files.iter().collect();
                files.sort_by(|a, b| locale_compare(&a.path, &b.path));
                let files = files
                    .into_iter()
                    .map(|file| {
                        let mut entries = vec![
                            ("path", s(&file.path)),
                            ("status", s(&file.status)),
                            ("additions", n(f64::from(file.additions))),
                            ("deletions", n(f64::from(file.deletions))),
                        ];
                        if let Some(original) = &file.original_path {
                            entries.push(("oldPath", s(original)));
                        }
                        entries.push(("repositoryRoot", s(self.root())));
                        obj(entries)
                    })
                    .collect();
                Ok((files, f64::from(patch.summary.additions), f64::from(patch.summary.deletions)))
            }
            Err(error) => {
                self.check_aborted()?;
                self.log(format!("Failed to get range metadata for {base}...{head}"), Some(&error));
                Ok((Vec::new(), 0.0, 0.0))
            }
        }
    }

    /// `(baseRef, baseMode, fallback)`.
    fn resolve_base_ref(&self, mode: &str) -> (Option<String>, &'static str, bool) {
        match self.repo.resolve_base_ref(BaseMode::from_name(mode)) {
            Ok(resolved) => {
                (resolved.base_ref, resolved.base_mode.as_str(), resolved.base_mode_fallback)
            }
            Err(error) => {
                self.log("Failed to resolve base ref", Some(&error.to_string()));
                (None, "default-branch", mode == "upstream")
            }
        }
    }

    fn base_ref_json(resolved: (Option<String>, &str, bool)) -> Json {
        let mut entries = vec![
            ("baseRef", resolved.0.map_or(Json::Null, Json::Str)),
            ("baseMode", s(resolved.1)),
        ];
        if resolved.2 {
            entries.push(("baseModeFallback", Json::Bool(true)));
        }
        obj(entries)
    }

    fn detect_commit_range(&self, mode: &str, max_files: f64) -> Answer {
        self.check_aborted()?;
        if !self.root_exists() {
            return Ok(Json::Null);
        }
        let branch = self.current_branch();
        self.check_aborted()?;
        let (base_ref, base_mode, fallback) = self.resolve_base_ref(mode);
        self.check_aborted()?;
        let Some(base_ref) = base_ref else { return Ok(Json::Null) };
        let merge_base = self.merge_base("HEAD", &base_ref);
        self.check_aborted()?;
        let Some(merge_base) = merge_base else { return Ok(Json::Null) };
        let count = self.count_ahead(&base_ref, "HEAD");
        self.check_aborted()?;
        if count == 0.0 && base_mode != "upstream" {
            return Ok(Json::Null);
        }
        let (mut files, additions, deletions) = self.range_metadata(&base_ref, "HEAD")?;
        let len = files.len() as f64;
        if len > max_files {
            // `slice(0, maxFiles)`.
            let end =
                if max_files < 0.0 { (len + max_files.ceil()).max(0.0) } else { max_files.trunc() };
            files.truncate(end as usize);
        }
        let mut entries = vec![
            ("baseRef", s(&base_ref)),
            ("headRef", s("HEAD")),
            ("commitCount", n(count)),
            ("files", Json::Arr(files)),
            ("additions", n(additions)),
            ("deletions", n(deletions)),
            ("mergeBase", s(merge_base)),
        ];
        if branch != "HEAD" {
            entries.push(("branchName", s(branch)));
        }
        entries.extend([
            ("repositoryRoot", s(self.root())),
            ("repositoryName", s(self.name())),
            ("baseMode", s(base_mode)),
        ]);
        if fallback {
            entries.push(("baseModeFallback", Json::Bool(true)));
        }
        Ok(obj(entries))
    }

    fn range_file_diff(&self, base: &str, head: &str, file: &str) -> Answer {
        self.check_aborted()?;
        let git_path = file.replace('\\', "/");
        match self.patch(
            LocalPatchSource::Revision {
                mode: "range".into(),
                base: base.into(),
                head: Some(head.into()),
            },
            Some(&git_path),
            LocalPatchOptions { context_lines: Some(99_999), max_lines: None },
            self.cancellation.clone(),
        ) {
            Ok(patch) => Ok(s(patch.content.raw)),
            Err(error) => {
                self.check_aborted()?;
                self.log(format!("Failed to get file diff for {file}"), Some(&error));
                Ok(s(""))
            }
        }
    }

    fn range_diff(&self, base: &str, head: &str) -> Answer {
        self.check_aborted()?;
        match self.patch(
            LocalPatchSource::Revision {
                mode: "range".into(),
                base: base.into(),
                head: Some(head.into()),
            },
            None,
            LocalPatchOptions::default(),
            self.cancellation.clone(),
        ) {
            Ok(patch) => Ok(s(patch.content.raw)),
            Err(error) => {
                self.check_aborted()?;
                self.log(format!("Failed to get range diff for {base}...{head}"), Some(&error));
                Ok(s(""))
            }
        }
    }

    // ── patch loaders ───────────────────────────────────────────────────────

    fn load(&self, source: LocalPatchSource, input: &Json) -> Answer {
        self.check_aborted()?;
        let options = field(input, "options");
        let options = LocalPatchOptions::from_numbers(
            number(options, "contextLines"),
            number(options, "maxLines"),
        );
        let file = opt_text(input, "filePath");
        let result = self.patch(source, file.as_deref(), options, self.cancellation.clone());
        self.check_aborted()?;
        result.map(|patch| local_patch_json(&patch))
    }

    // ── dispatch ────────────────────────────────────────────────────────────

    /// Run one operation by name. `Err` is a rejection.
    pub fn call(&self, op: &str, input: &Json) -> Answer {
        let t = |key: &str| text(input, key);
        let options = field(input, "options");
        Ok(match op {
            "wt.getAllChanges" => {
                let changes = self.get_all_changes(
                    truthy(options.and_then(|o| o.get("includeStats"))),
                    truthy(options.and_then(|o| o.get("throwOnError"))),
                )?;
                self.changes_json(&changes)
            }
            "wt.stageFile" => self.stage_file(&t("filePath")),
            "wt.stageFiles" => self.stage_files(&strings(input, "filePaths")),
            "wt.unstageFile" => self.unstage_file(&t("filePath")),
            "wt.unstageFiles" => self.unstage_files(&strings(input, "filePaths")),
            "wt.discardChanges" => self.discard_changes(&t("filePath")),
            "wt.discardAll" => self.discard_all(),
            "wt.getFileDiff" => self.wt_file_diff(&t("filePath"), truthy(input.get("staged"))),
            "wt.deleteUntrackedFile" => self.delete_untracked_file(&t("filePath")),
            "wt.revertChange" => {
                self.revert_change(field(input, "request").unwrap_or(&Json::Obj(Vec::new())))
            }
            "wt.getCommitContext" => self.get_commit_context()?,
            "wt.commitChanges" => self.commit_changes(&t("message")),
            "range.getCurrentBranch" => s(self.current_branch()),
            "range.getDefaultRemoteBranch" => self.default_remote_branch(),
            "range.getUpstreamBranch" => self.upstream_branch(),
            "range.getMergeBase" => {
                self.merge_base(&t("ref1"), &t("ref2")).map_or(Json::Null, Json::Str)
            }
            "range.countCommitsAhead" => n(self.count_ahead(&t("baseRef"), &t("headRef"))),
            "range.getChangedFiles" => {
                Json::Arr(self.range_metadata(&t("baseRef"), &t("headRef"))?.0)
            }
            "range.getDiffStats" => {
                let (_, additions, deletions) =
                    self.range_metadata(&t("baseRef"), &t("headRef"))?;
                obj(vec![("additions", n(additions)), ("deletions", n(deletions))])
            }
            "range.resolveBaseRef" => {
                let mode = opt_text(input, "baseMode").unwrap_or_else(|| "default-branch".into());
                Self::base_ref_json(self.resolve_base_ref(&mode))
            }
            "range.detectCommitRange" => {
                let mode = options
                    .and_then(|o| opt_text(o, "baseMode"))
                    .unwrap_or_else(|| "default-branch".into());
                let max_files = number(field(input, "config"), "maxFiles").unwrap_or(100.0);
                self.detect_commit_range(&mode, max_files)?
            }
            "range.getFileDiff" => {
                self.range_file_diff(&t("baseRef"), &t("headRef"), &t("filePath"))?
            }
            "range.getFileAtRef" => {
                let git_path = t("filePath").replace('\\', "/");
                match self.repo.file_at_ref(&t("ref"), &git_path) {
                    Ok(Some(content)) => s(content),
                    _ => s(""),
                }
            }
            "range.getRangeDiff" => self.range_diff(&t("baseRef"), &t("headRef"))?,
            "patch.loadRangePatch" | "patch.loadComparisonPatch" => {
                let mode = if op == "patch.loadRangePatch" { "range" } else { "comparison" };
                self.load(
                    LocalPatchSource::Revision {
                        mode: mode.into(),
                        base: t("base"),
                        head: Some(t("head")),
                    },
                    input,
                )?
            }
            "patch.loadCommitPatch" | "patch.loadCommitShowPatch" => {
                let mode = if op == "patch.loadCommitPatch" { "commit" } else { "show" };
                self.load(
                    LocalPatchSource::Revision { mode: mode.into(), base: t("commit"), head: None },
                    input,
                )?
            }
            "patch.loadWorkingTreePatch" => self.load(
                LocalPatchSource::WorkingTree {
                    scope: t("scope"),
                    headings: false,
                    old_path: opt_text(input, "oldPath").filter(|path| !path.is_empty()),
                },
                input,
            )?,
            "patch.loadCommitMetadata" | "patch.loadCommitFiles" => {
                let timeout = number(Some(input), "timeout")
                    .filter(|t| t.is_finite() && *t >= 0.0)
                    .map_or(COMMIT_FILES_TIMEOUT_MS, |t| t as u64);
                let metadata = load_commit_metadata(self.repo, &t("commit"), timeout)?;
                if op == "patch.loadCommitFiles" {
                    Json::Arr(
                        metadata.files.iter().map(|f| Json::Obj(commit_file_json(f))).collect(),
                    )
                } else {
                    commit_files_json(&metadata)
                }
            }
            "patch.parseFullDiffAsync" => parse_full_diff_json(&t("raw")),
            other => return Err(format!("Unknown git service operation: {other}")),
        })
    }
}

/// Run one operation and render `{"result": ...}` or `{"error": ...}`, with
/// `"logs": [...]`, as JSON text. A rejection keeps the lines logged before it.
pub fn call_json(services: &GitServices<'_>, op: &str, input_json: &str) -> String {
    let input = Json::parse(input_json).unwrap_or(Json::Obj(Vec::new()));
    let outcome = match services.call(op, &input) {
        Ok(result) => ("result", result),
        Err(error) => ("error", s(error)),
    };
    let logs = services
        .take_logs()
        .into_iter()
        .map(|line| {
            let mut entries = vec![("message", s(line.message))];
            if let Some(error) = line.error {
                entries.push(("error", s(error)));
            }
            obj(entries)
        })
        .collect();
    obj(vec![outcome, ("logs", Json::Arr(logs))]).stringify()
}
