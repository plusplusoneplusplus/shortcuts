//! The Git tab's reads of a checkout: commits, file history, blame, commit
//! files and diffs, the branch range against a base, working-tree changes and
//! their diffs, branches, branch status and the stopped operation.
//!
//! Each read composes [`Source`] operations into the JSON the client gets and
//! says how a failure answers: most refuse with a 400 or 404, a few answer
//! empty instead. [`ReadCache`] keeps commits, ranges and file contents until
//! something changes the repository.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::forge_git::branch_service::BranchService;
use crate::forge_git::check_commit;
use crate::forge_git::repo::{ExecOptions, RepoGit};
use crate::forge_git::services::GitServices;
use crate::forge_git::transport::ProcessSpawner;
use crate::forge_utils::js_trim;
use crate::git::log::Commit;
use crate::git_file_content::{
    build_working_tree_content, load_changed_file_content, resolve_branch_range_refs,
    resolve_commit_file_refs, resolve_working_tree_sources, snapshot_matches_working_copy,
    ChangeSource, ContentError, ResolvedRefs, Stage,
};
use crate::git_file_history::{
    load_file_blame, load_file_history, load_renamed_commit_file_patch, resolve_working_tree_path,
    FileReadError,
};
use crate::language_servers::runtimes::npath::NodePath;
use crate::ralph::json::Js;
use crate::refusal::{bad_request, refuse, Refusal};
use crate::repo_files::locale_compare;
use crate::transcripts::json::Json;

/// Lines of one file's diff sent unless the whole diff is asked for.
const DIFF_LINE_LIMIT: f64 = 100_000.0;
const FULL_CONTEXT_LINES: f64 = 99_999.0;
const COMMIT_FILES_TIMEOUT_MS: f64 = 5_000.0;
const MAX_UNTRACKED_FILES: usize = 500;
const MAX_RANGE_COMMITS: f64 = 500.0;

/// How a [`Source`] operation failed.
#[derive(Clone, Debug, PartialEq)]
pub enum SourceError {
    BadRequest(String),
    /// The missing resource.
    NotFound(String),
    Failed(String),
}

impl SourceError {
    fn message(self) -> String {
        match self {
            SourceError::BadRequest(message) | SourceError::Failed(message) => message,
            SourceError::NotFound(resource) => format!("{resource} not found"),
        }
    }
}

impl From<FileReadError> for SourceError {
    fn from(error: FileReadError) -> Self {
        match error {
            FileReadError::BadRequest(message) => SourceError::BadRequest(message),
            FileReadError::Failed(message) => SourceError::Failed(message),
        }
    }
}

impl From<ContentError> for SourceError {
    fn from(error: ContentError) -> Self {
        match error {
            ContentError::BadRequest(message) => SourceError::BadRequest(message),
            ContentError::NotFound(resource) => SourceError::NotFound(resource),
            ContentError::Failed(message) => SourceError::Failed(message),
        }
    }
}

/// The repository a read asks: one named operation, JSON in and out.
pub trait Source {
    fn call(&self, op: &str, input: Json) -> Result<Json, SourceError>;
}

/// Why a read has no answer.
pub enum ReadError {
    /// A 400 or 404 for the client: `{ error: { status, message, code } }`.
    Refused(Js),
    Failed(String),
    Aborted,
}

impl From<Refusal> for ReadError {
    fn from(refusal: Refusal) -> Self {
        ReadError::Refused(refusal.into())
    }
}

/// A failure with its own status keeps it.
impl From<SourceError> for ReadError {
    fn from(error: SourceError) -> Self {
        match error {
            SourceError::BadRequest(message) => bad_request(message).into(),
            SourceError::NotFound(resource) => not_found(&resource),
            SourceError::Failed(message) => ReadError::Failed(message),
        }
    }
}

pub type Answer = Result<Json, ReadError>;

fn not_found(resource: &str) -> ReadError {
    refuse(404, Some("NOT_FOUND"), format!("{resource} not found")).into()
}

/// A 400 whatever the failure was: `<what>: <message>`.
fn failed_to(what: &str, error: SourceError) -> ReadError {
    let message = Some(error.message()).filter(|message| !message.is_empty());
    bad_request(format!("{what}: {}", message.as_deref().unwrap_or("unknown error"))).into()
}

// ── Cache ───────────────────────────────────────────────────────────────────

/// Answers by workspace, then by what was asked.
#[derive(Default)]
pub struct ReadCache(Mutex<HashMap<String, HashMap<String, Arc<Json>>>>);

impl ReadCache {
    fn entries(&self) -> std::sync::MutexGuard<'_, HashMap<String, HashMap<String, Arc<Json>>>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn get(&self, workspace: &str, key: &str) -> Option<Arc<Json>> {
        self.entries().get(workspace)?.get(key).cloned()
    }

    fn set(&self, workspace: &str, key: String, value: &Json) {
        let value = Arc::new(value.clone());
        self.entries().entry(workspace.to_owned()).or_default().insert(key, value);
    }

    /// Keeps `value` as the only answer whose key starts with `prefix`, so an
    /// edited file replaces its old content instead of adding to it.
    fn replace(&self, workspace: &str, prefix: &str, key: String, value: &Json) {
        if let Some(entries) = self.entries().get_mut(workspace) {
            entries.retain(|key, _| !key.starts_with(prefix));
        }
        self.set(workspace, key, value);
    }

    /// Forgets one workspace.
    pub fn invalidate(&self, workspace: &str) {
        self.entries().remove(workspace);
    }

    pub fn clear(&self) {
        self.entries().clear();
    }
}

// ── JSON helpers ────────────────────────────────────────────────────────────

fn obj(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(key, value)| (key.to_owned(), value)).collect())
}

fn s(text: impl Into<String>) -> Json {
    Json::Str(text.into())
}

/// A field's text, `""` when it has none.
fn text<'a>(value: &'a Json, key: &str) -> &'a str {
    value.get(key).and_then(Json::as_str).unwrap_or_default()
}

/// A field's text unless it is missing or empty.
fn filled<'a>(value: &'a Json, key: &str) -> Option<&'a str> {
    Some(text(value, key)).filter(|text| !text.is_empty())
}

fn flag(value: &Json, key: &str) -> bool {
    matches!(value.get(key), Some(Json::Bool(true)))
}

fn items(value: Option<&Json>) -> &[Json] {
    value.and_then(Json::as_array).unwrap_or_default()
}

/// Sets a field in place, or adds it at the end.
fn with(mut value: Json, key: &str, field: Json) -> Json {
    if let Json::Obj(entries) = &mut value {
        match entries.iter_mut().find(|(name, _)| name == key) {
            Some((_, current)) => *current = field,
            None => entries.push((key.to_owned(), field)),
        }
    }
    value
}

fn without(mut value: Json, key: &str) -> Json {
    if let Json::Obj(entries) = &mut value {
        entries.retain(|(name, _)| name != key);
    }
    value
}

/// The fields of `value` named in `keys` that it has.
fn only<'a>(value: &Json, keys: &[&'a str]) -> Vec<(&'a str, Json)> {
    keys.iter().filter_map(|key| Some((*key, value.get(key)?.clone()))).collect()
}

// ── Shapes ──────────────────────────────────────────────────────────────────

const STATUS_CHARS: [(&str, &str); 8] = [
    ("modified", "M"),
    ("added", "A"),
    ("deleted", "D"),
    ("renamed", "R"),
    ("copied", "C"),
    ("conflict", "U"),
    ("untracked", "?"),
    ("ignored", "!"),
];

fn status_char(value: &Json) -> Json {
    let status = text(value, "status");
    s(STATUS_CHARS.iter().find(|(word, _)| *word == status).map_or(status, |(_, char)| char))
}

/// The status a client's letter stands for, for the rows it sends back.
pub fn status_from_char(char: &str) -> &str {
    STATUS_CHARS.iter().find(|(_, c)| *c == char).map_or(char, |(word, _)| word)
}

fn commit_json(commit: &Json) -> Json {
    let field = |key: &str| s(text(commit, key));
    let parents = text(commit, "parentHashes").split(' ').filter(|hash| !hash.is_empty());
    obj(vec![
        ("hash", field("hash")),
        ("shortHash", field("shortHash")),
        ("subject", field("subject")),
        ("author", field("authorName")),
        ("authorEmail", field("authorEmail")),
        ("date", field("date")),
        ("parentHashes", Json::Arr(parents.map(s).collect())),
        ("body", field("body")),
    ])
}

fn commits_json(commits: &Json) -> Json {
    Json::Arr(items(Some(commits)).iter().map(commit_json).collect())
}

fn range_files(range: &Json) -> Json {
    let file = |file: &Json| {
        let mut entries = vec![("path", s(text(file, "path"))), ("status", status_char(file))];
        entries.extend(only(file, &["additions", "deletions"]));
        entries.extend(filled(file, "oldPath").map(|old| ("oldPath", s(old))));
        obj(entries)
    };
    Json::Arr(items(range.get("files")).iter().map(file).collect())
}

/// A patch's text; only a truncated one carries its line count.
fn patch_json(patch: &Json) -> Json {
    let content = patch.get("content").unwrap_or(&Json::Null);
    let mut entries = vec![("diff", s(text(content, "raw")))];
    if flag(content, "truncated") {
        entries.push(("truncated", Json::Bool(true)));
        entries.extend(only(content, &["totalLines"]));
    }
    obj(entries)
}

fn diff(text: &str) -> Json {
    obj(vec![("diff", s(text))])
}

/// Full-context patch options for one file, capped unless `full`.
fn file_patch_options(input: &Json) -> Json {
    let mut options = vec![("contextLines", Json::Num(FULL_CONTEXT_LINES))];
    if !flag(input, "full") {
        options.push(("maxLines", Json::Num(DIFF_LINE_LIMIT)));
    }
    obj(options)
}

// ── Reads ───────────────────────────────────────────────────────────────────

/// One read's repository, workspace and cancellation.
pub struct GitReads<'a> {
    pub source: &'a dyn Source,
    pub cache: &'a ReadCache,
    pub paths: NodePath<'a>,
    pub workspace: &'a str,
    pub root: &'a str,
    pub cancelled: &'a AtomicBool,
}

impl GitReads<'_> {
    fn check_aborted(&self) -> Result<(), ReadError> {
        if self.cancelled.load(Ordering::Acquire) {
            return Err(ReadError::Aborted);
        }
        Ok(())
    }

    /// An operation whose failure counts only if the client is still there.
    fn attempt(&self, op: &str, input: Json) -> Result<Result<Json, SourceError>, ReadError> {
        let answer = self.source.call(op, input);
        self.check_aborted()?;
        Ok(answer)
    }

    fn cached(&self, key: &str) -> Option<Json> {
        self.cache.get(self.workspace, key).map(|value| (*value).clone())
    }

    fn keep(&self, key: String, value: Json) -> Json {
        self.cache.set(self.workspace, key, &value);
        value
    }

    fn history(&self, max: f64, skip: f64, more: Vec<(&str, Json)>) -> Result<Json, SourceError> {
        let mut input = vec![("maxCount", Json::Num(max)), ("skip", Json::Num(skip))];
        input.extend(more);
        self.source.call("history", obj(input))
    }

    /// Runs one read (`op` is its name in `src/git-reads.ts`).
    pub fn run(&self, op: &str, input: &Json) -> Answer {
        self.check_aborted()?;
        if matches!(
            op,
            "getCommit" | "commitFiles" | "commitDiff" | "commitFileDiff" | "commitFileDiffContent"
        ) {
            let hash = js_trim(text(input, "hash"));
            if !hash.is_empty() {
                check_commit(hash).map_err(|e| ReadError::from(bad_request(e)))?;
            }
        }
        match op {
            "listCommits" => self.list_commits(input),
            "fileHistory" => {
                let mut request = vec![("path", s(self.required_path(input)?))];
                request.extend(only(input, &["limit", "skip"]));
                Ok(self.source.call("file.history", obj(request))?)
            }
            "blame" => {
                let request = obj(vec![("path", s(self.required_path(input)?))]);
                Ok(self.source.call("file.blame", request)?)
            }
            "getCommit" => self.commit(text(input, "hash")),
            "commitFiles" => self.commit_files(text(input, "hash")),
            "commitDiff" => {
                let request =
                    obj(vec![("commit", s(text(input, "hash"))), ("options", obj(vec![]))]);
                let patch = self
                    .attempt("patch.loadCommitShowPatch", request)?
                    .map_err(|e| failed_to("Failed to get commit diff", e))?;
                Ok(diff(text(patch.get("content").unwrap_or(&Json::Null), "raw")))
            }
            "commitFileDiff" => self.commit_file_diff(input),
            "commitFileDiffContent" => self.commit_file_content(input),
            "branchRange" => self.branch_range(input),
            "branchRangeFiles" => {
                let range = self.detect_range(input)?;
                let files = range.as_ref().map_or(Json::Arr(Vec::new()), range_files);
                Ok(obj(vec![("files", files)]))
            }
            "branchRangeDiff" => self.branch_range_diff(input),
            "branchRangeFileDiff" => self.branch_range_file_diff(input),
            "branchRangeFileDiffContent" => self.branch_range_file_content(input),
            "changes" => self.changes(input),
            "workingTreeFileDiff" => self.working_tree_file_diff(input),
            "workingTreeFileContent" => self.working_tree_file_content(input),
            "branches" => self.branches(input),
            "branchStatus" => {
                let status = self.source.call("branch.getRepositoryStatus", obj(vec![]))?;
                Ok(self.branch_status(flag(&status, "dirty"))?)
            }
            "repoState" => Ok(self.source.call("branch.getRepoState", obj(vec![]))?),
            other => Err(ReadError::Failed(format!("Unknown git read: {other}"))),
        }
    }

    fn required_path<'i>(&self, input: &'i Json) -> Result<&'i str, ReadError> {
        filled(input, "path").ok_or_else(|| bad_request("Missing path").into())
    }

    fn branch_status(&self, dirty: bool) -> Result<Json, SourceError> {
        let input = obj(vec![("hasUncommittedChanges", Json::Bool(dirty))]);
        self.source.call("branch.getBranchStatus", input)
    }

    // ── commits ─────────────────────────────────────────────────────────────

    fn list_commits(&self, input: &Json) -> Answer {
        if flag(input, "refresh") {
            self.cache.invalidate(self.workspace);
        }
        let number = |key: &str| match input.get(key) {
            Some(Json::Num(number)) => *number,
            _ => 0.0,
        };
        let (limit, skip) = (number("limit"), number("skip"));
        let search = js_trim(text(input, "search"));
        let key = format!("commits:{limit}:{skip}:{search}");
        if let Some(cached) = self.cached(&key) {
            return Ok(cached);
        }
        let read = || -> Result<Json, SourceError> {
            let search = Some(search).filter(|search| !search.is_empty());
            let search = search.map(|search| ("search", s(search)));
            let commits = commits_json(&self.history(limit, skip, search.into_iter().collect())?);
            let status = self.branch_status(false)?;
            let ahead = status.get("ahead").cloned().unwrap_or(Json::Num(0.0));
            let mut entries = vec![("commits", commits), ("unpushedCount", ahead)];
            // Only a resolved upstream makes `unpushedCount: 0` mean "all pushed".
            if !flag(&status, "isDetached") {
                entries.extend(filled(&status, "trackingBranch").map(|name| ("upstream", s(name))));
            }
            Ok(obj(entries))
        };
        Ok(match read() {
            Ok(page) => self.keep(key, page),
            Err(_) => {
                obj(vec![("commits", Json::Arr(Vec::new())), ("unpushedCount", Json::Num(0.0))])
            }
        })
    }

    fn commit(&self, hash: &str) -> Answer {
        let key = format!("commit:{hash}");
        if let Some(cached) = self.cached(&key) {
            return Ok(cached);
        }
        let commits = self.history(1.0, 0.0, vec![("rev", s(hash))]);
        let commit = commits.as_ref().ok().and_then(|commits| items(Some(commits)).first());
        let commit = commit.ok_or_else(|| not_found("Commit"))?;
        Ok(self.keep(key, commit_json(commit)))
    }

    fn commit_files(&self, hash: &str) -> Answer {
        let request =
            obj(vec![("commit", s(hash)), ("timeout", Json::Num(COMMIT_FILES_TIMEOUT_MS))]);
        let files = self
            .source
            .call("patch.loadCommitFiles", request)
            .map_err(|e| failed_to("Failed to get commit files", e))?;
        let file = |file: &Json| {
            let row = without(without(file.clone(), "status"), "originalPath");
            let row = with(row, "status", status_char(file));
            match file.get("originalPath") {
                Some(old) => with(row, "oldPath", old.clone()),
                None => row,
            }
        };
        Ok(obj(vec![("files", Json::Arr(items(Some(&files)).iter().map(file).collect()))]))
    }

    fn commit_file_diff(&self, input: &Json) -> Answer {
        let (hash, path) = (text(input, "hash"), text(input, "path"));
        let answer = match filled(input, "oldPath").filter(|old| *old != path) {
            Some(old) => {
                let request = obj(vec![("hash", s(hash)), ("oldPath", s(old)), ("path", s(path))]);
                self.attempt("file.renamedPatch", request)?.map(|patch| obj(vec![("diff", patch)]))
            }
            None => {
                let request = obj(vec![
                    ("commit", s(hash)),
                    ("filePath", s(path)),
                    ("options", file_patch_options(input)),
                ]);
                self.attempt("patch.loadCommitShowPatch", request)?.map(|patch| patch_json(&patch))
            }
        };
        answer.map_err(|e| failed_to("Failed to get commit file diff", e))
    }

    // ── both sides of a file ────────────────────────────────────────────────

    /// The content with the path as asked, and whether its new side is what
    /// is on disk now. That is live state, so it is never cached.
    fn live(&self, content: Json, path: &str, file: &str) -> Answer {
        let head = content.get("head").unwrap_or(&Json::Null);
        let matches =
            if flag(&content, "binary") || flag(&content, "tooLarge") || !flag(head, "exists") {
                Json::Bool(false)
            } else {
                let request = obj(vec![("filePath", s(file)), ("head", s(text(head, "content")))]);
                self.source.call("content.matches", request)?
            };
        Ok(with(with(content, "path", s(path)), "modifiedMatchesWorkingCopy", matches))
    }

    fn changed_content(&self, path: &str, refs: &Json, source: &str) -> Result<Json, SourceError> {
        let mut request = vec![("path", s(path))];
        request.extend(only(refs, &["filePath", "baseRef", "headRef"]));
        request.push(("source", s(source)));
        self.source.call("content.changed", obj(request))
    }

    fn commit_file_content(&self, input: &Json) -> Answer {
        let path = text(input, "path");
        let refs = self.source.call("content.commitRefs", obj(only(input, &["hash", "path"])))?;
        let file = text(&refs, "filePath");
        let key = format!("commit-content:{}:{file}", text(&refs, "headRef"));
        let content = match self.cached(&key) {
            Some(content) => content,
            None => self.keep(key, self.changed_content(path, &refs, "commit")?),
        };
        self.live(content, path, file)
    }

    fn branch_range_file_content(&self, input: &Json) -> Answer {
        let path = text(input, "path");
        let resolved = self.source.call("range.resolveBaseRef", base_mode(input))?;
        let base = filled(&resolved, "baseRef").ok_or_else(|| not_found("Branch-range base"))?;
        let request = obj(vec![("baseRef", s(base)), ("path", s(path))]);
        let refs = self.source.call("content.rangeRefs", request)?;
        let file = text(&refs, "filePath");
        let prefix = format!("range-content:{}:{file}:", text(input, "baseMode"));
        let key = format!("{prefix}{}:{}", text(&refs, "baseRef"), text(&refs, "headRef"));
        let content = match self.cached(&key) {
            Some(content) => content,
            None => {
                let content = self.changed_content(path, &refs, "branch-range")?;
                self.cache.replace(self.workspace, &prefix, key, &content);
                content
            }
        };
        self.live(content, path, file)
    }

    // ── branch range ────────────────────────────────────────────────────────

    /// The current branch's range; `None` when it has none or it could not be
    /// read.
    fn detect_range(&self, input: &Json) -> Result<Option<Json>, ReadError> {
        let range = self.attempt("range.detectCommitRange", range_options(input))?;
        Ok(range.ok().filter(Json::is_object))
    }

    /// The current branch against a base; `onDefaultBranch` when there is no
    /// range.
    fn branch_range(&self, input: &Json) -> Answer {
        if flag(input, "refresh") {
            self.cache.invalidate(self.workspace);
        }
        let key = format!("branch-range:{}", text(input, "baseMode"));
        if let Some(cached) = self.cached(&key) {
            return Ok(cached);
        }
        let range = self.read_branch_range(input);
        self.check_aborted()?;
        Ok(match range {
            Ok(range) => self.keep(key, range),
            Err(_) => {
                let branch = self.source.call("range.getCurrentBranch", obj(vec![]));
                on_default_branch(branch.unwrap_or_else(|_| s("HEAD")))
            }
        })
    }

    fn read_branch_range(&self, input: &Json) -> Answer {
        let range = self.attempt("range.detectCommitRange", range_options(input))??;
        if !range.is_object() {
            let branch = self.attempt("range.getCurrentBranch", obj(vec![]))??;
            let resolved = self.attempt("range.resolveBaseRef", base_mode(input))??;
            let mut answer =
                with(on_default_branch(branch), "baseMode", s(text(&resolved, "baseMode")));
            if let Some(base) = filled(&resolved, "baseRef") {
                answer = with(answer, "baseRef", s(base));
            }
            if flag(&resolved, "baseModeFallback") {
                answer = with(answer, "baseModeFallback", Json::Bool(true));
            }
            return Ok(answer);
        }
        let (base, head) = (text(&range, "baseRef"), text(&range, "headRef"));
        let rev = |rev: String| vec![("rev", Json::Str(rev))];
        let commits = self.history(MAX_RANGE_COMMITS, 0.0, rev(format!("{base}..{head}")));
        let hash = |name: &str| {
            let commits = self.history(1.0, 0.0, rev(name.to_owned())).ok()?;
            items(Some(&commits)).first()?.get("hash").cloned()
        };
        let extra = [
            ("commits", commits.ok().as_ref().map(commits_json)),
            ("baseSha", hash(base)),
            ("headSha", hash(head)),
        ];
        let answer = with(range.clone(), "files", range_files(&range));
        Ok(extra.into_iter().fold(answer, |answer, (key, value)| match value {
            Some(value) => with(answer, key, value),
            None => answer,
        }))
    }

    fn branch_range_diff(&self, input: &Json) -> Answer {
        let Some(range) = self.detect_range(input)? else { return Ok(diff("")) };
        let request = obj(vec![("baseRef", s(text(&range, "baseRef"))), ("headRef", s("HEAD"))]);
        let patch = self.attempt("range.getRangeDiff", request)?;
        Ok(diff(patch.ok().as_ref().and_then(Json::as_str).unwrap_or_default()))
    }

    fn branch_range_file_diff(&self, input: &Json) -> Answer {
        let path = text(input, "path");
        let patch = match self.detect_range(input)? {
            Some(range) => {
                let request = obj(vec![
                    ("base", s(text(&range, "baseRef"))),
                    ("head", s("HEAD")),
                    ("filePath", s(path.replace('\\', "/"))),
                    ("options", file_patch_options(input)),
                ]);
                self.attempt("patch.loadRangePatch", request)?.ok()
            }
            None => None,
        };
        Ok(with(patch.as_ref().map_or_else(|| diff(""), patch_json), "path", s(path)))
    }

    // ── working tree ────────────────────────────────────────────────────────

    /// Working-tree changes (absolute paths) with the stopped operation.
    fn changes(&self, input: &Json) -> Answer {
        let mut options = vec![("includeStats", Json::Bool(true))];
        if flag(input, "refresh") {
            options.push(("throwOnError", Json::Bool(true)));
        }
        let all = self.source.call("wt.getAllChanges", obj(vec![("options", obj(options))]))?;
        let state = self.source.call("branch.getRepoState", obj(vec![]))?;
        let (mut untracked, mut rows): (Vec<&Json>, Vec<&Json>) =
            items(Some(&all)).iter().partition(|change| text(change, "stage") == "untracked");
        let total = untracked.len();
        if total > MAX_UNTRACKED_FILES {
            untracked.sort_by(|a, b| locale_compare(text(a, "filePath"), text(b, "filePath")));
            untracked.truncate(MAX_UNTRACKED_FILES);
        }
        rows.extend(untracked);
        let row = |change: &Json| {
            let row = with(change.clone(), "status", status_char(change));
            match filled(change, "originalPath") {
                Some(old) => with(row, "oldPath", s(old)),
                None => row,
            }
        };
        let changes = rows.into_iter().map(row).collect();
        let mut answer = vec![("changes", Json::Arr(changes)), ("repoState", state)];
        if total > MAX_UNTRACKED_FILES {
            answer.push(("untrackedTotal", Json::Num(total as f64)));
            answer.push(("untrackedTruncated", Json::Bool(true)));
        }
        Ok(obj(answer))
    }

    fn working_tree_file_diff(&self, input: &Json) -> Answer {
        let path = text(input, "path");
        let scope = if text(input, "stage") == "staged" { "staged" } else { "unstaged" };
        let mut request = vec![
            ("scope", s(scope)),
            ("filePath", s(path)),
            ("options", file_patch_options(input)),
        ];
        if let Some(old) = filled(input, "oldPath").filter(|old| *old != path) {
            for file in [old, path] {
                resolve_working_tree_path(self.paths, self.root, file)
                    .ok_or_else(|| bad_request(format!("Path is outside the workspace: {file}")))?;
            }
            request.push(("oldPath", s(old)));
        }
        let patch = self.attempt("patch.loadWorkingTreePatch", obj(request))?;
        Ok(with(patch.ok().as_ref().map_or_else(|| diff(""), patch_json), "path", s(path)))
    }

    fn working_tree_file_content(&self, input: &Json) -> Answer {
        let (path, stage) = (text(input, "path"), text(input, "stage"));
        if Stage::parse(stage).is_none() {
            let message = "Invalid stage: expected one of staged, unstaged, untracked";
            return Err(bad_request(message).into());
        }
        let resolve = |path: &str| resolve_working_tree_path(self.paths, self.root, path);
        let absolute = resolve(path)
            .ok_or_else(|| bad_request(format!("Path is outside the workspace: {path}")))?;
        let changes = self.source.call("wt.getAllChanges", obj(vec![]))?;
        let change = items(Some(&changes))
            .iter()
            .find(|change| {
                text(change, "stage") == stage
                    && resolve(text(change, "filePath")).as_ref() == Some(&absolute)
            })
            .ok_or_else(|| not_found(&format!("Working-tree change ({stage}) for {path}")))?;
        let moved = stage == "staged" || matches!(text(change, "status"), "renamed" | "copied");
        let base = filled(change, "originalPath").filter(|_| moved).and_then(resolve);
        let base = base.unwrap_or_else(|| absolute.clone());
        self.working_tree_sides(path, stage, &absolute, &base)
            .map_err(|e| failed_to("Failed to read working-tree file content", e))
    }

    /// The cache key follows the blob ids and the file on disk, so an edit, a
    /// re-stage or a new HEAD reads again.
    fn working_tree_sides(
        &self,
        path: &str,
        stage: &str,
        absolute: &str,
        base: &str,
    ) -> Result<Json, SourceError> {
        let request =
            obj(vec![("absPath", s(absolute)), ("baseAbsPath", s(base)), ("stage", s(stage))]);
        let sources = self.source.call("content.sources", request)?;
        let prefix = format!("wt-content:{stage}:{absolute}:");
        let key = format!("{prefix}{}", text(&sources, "fingerprint"));
        if let Some(cached) = self.cached(&key) {
            return Ok(with(cached, "path", s(path)));
        }
        let request = obj(vec![("path", s(path)), ("absPath", s(absolute)), ("sources", sources)]);
        let content = self.source.call("content.build", request)?;
        self.cache.replace(self.workspace, &prefix, key, &content);
        Ok(content)
    }

    // ── branches ────────────────────────────────────────────────────────────

    fn branches(&self, input: &Json) -> Answer {
        let mut options = only(input, &["limit", "offset"]);
        options.extend(input.get("search").map(|search| ("searchPattern", search.clone())));
        let request = obj(vec![("options", obj(options))]);
        let wanted = text(input, "type");
        let mut answer = Vec::new();
        if wanted != "remote" {
            let page = self.source.call("branch.getLocalBranchesPaginated", request.clone())?;
            answer.push(("local", page));
        }
        if wanted != "local" {
            answer
                .push(("remote", self.source.call("branch.getRemoteBranchesPaginated", request)?));
        }
        Ok(obj(answer))
    }
}

fn on_default_branch(branch: Json) -> Json {
    obj(vec![("onDefaultBranch", Json::Bool(true)), ("branchName", branch)])
}

fn base_mode(input: &Json) -> Json {
    obj(only(input, &["baseMode"]))
}

fn range_options(input: &Json) -> Json {
    obj(vec![("options", base_mode(input)), ("config", obj(vec![]))])
}

/// Runs one read of `repo`, and what git's services logged meanwhile as
/// `(message, error)`.
pub fn read_checkout(
    repo: &RepoGit,
    safe_directory: Option<String>,
    cache: &ReadCache,
    workspace: &str,
    cancelled: Arc<AtomicBool>,
    op: &str,
    input: &Json,
) -> (Answer, Vec<(String, Option<String>)>) {
    let cwd = std::env::current_dir().unwrap_or_default().to_string_lossy().into_owned();
    let paths = NodePath::new(cfg!(windows), &cwd);
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |now| now.as_secs() as i64);
    let services = GitServices::new(repo, cancelled.clone());
    let branches = BranchService::new(
        repo.repo_root(),
        repo.route().clone(),
        &ProcessSpawner,
        safe_directory,
        Vec::new(),
        now,
    );
    let source = Checkout { repo, services: &services, branches: &branches, paths };
    let root = repo.repo_root();
    let reads = GitReads { source: &source, cache, paths, workspace, root, cancelled: &cancelled };
    let answer = reads.run(op, input);
    let mut logs: Vec<_> =
        services.take_logs().into_iter().map(|line| (line.message, line.error)).collect();
    logs.extend(branches.take_logs().into_iter().map(|line| (line.message, line.error)));
    (answer, logs)
}

// ── A real repository ───────────────────────────────────────────────────────

/// A checkout on this machine or in a WSL distro.
pub struct Checkout<'a> {
    pub repo: &'a RepoGit<'a>,
    pub services: &'a GitServices<'a>,
    pub branches: &'a BranchService<'a>,
    pub paths: NodePath<'a>,
}

fn history_commit(commit: Commit) -> Json {
    obj(vec![
        ("hash", s(commit.hash)),
        ("shortHash", s(commit.short_hash)),
        ("subject", s(commit.subject)),
        ("body", s(commit.body)),
        ("authorName", s(commit.author_name)),
        ("authorEmail", s(commit.author_email)),
        ("date", s(commit.date)),
        ("parentHashes", s(commit.parent_hashes)),
    ])
}

fn refs_json(refs: ResolvedRefs) -> Json {
    obj(vec![
        ("filePath", s(refs.file_path)),
        ("headRef", s(refs.head_ref)),
        ("baseRef", s(refs.base_ref)),
    ])
}

impl Source for Checkout<'_> {
    fn call(&self, op: &str, input: Json) -> Result<Json, SourceError> {
        let failed = |error: String| SourceError::Failed(error);
        let (np, root) = (self.paths, self.repo.repo_root());
        let t = |key: &str| text(&input, key);
        let count = |key: &str| match input.get(key) {
            Some(Json::Num(number)) => *number as u32,
            _ => 0,
        };
        let exec =
            |args: &[String]| self.repo.exec(args, &ExecOptions::exec()).map_err(|e| e.to_string());
        if let Some(op) = op.strip_prefix("branch.") {
            return self.branches.call(op, &input).map_err(failed);
        }
        Ok(match op {
            "history" => {
                let optional = |key: &str| input.get(key).and_then(Json::as_str);
                let commits = self.repo.history(
                    count("maxCount"),
                    count("skip"),
                    optional("search"),
                    false,
                    optional("rev"),
                    false,
                );
                let commits = commits.map_err(|e| failed(e.to_string()))?;
                Json::Arr(commits.into_iter().map(history_commit).collect())
            }
            "file.history" => {
                load_file_history(&exec, np, root, t("path"), count("limit"), count("skip"))?
                    .to_json()
            }
            "file.blame" => load_file_blame(&exec, np, root, t("path"))?.to_json(),
            "file.renamedPatch" => s(load_renamed_commit_file_patch(
                &exec,
                np,
                root,
                t("hash"),
                t("oldPath"),
                t("path"),
            )?),
            "content.commitRefs" => {
                refs_json(resolve_commit_file_refs(np, self.repo, root, t("hash"), t("path"))?)
            }
            "content.rangeRefs" => {
                refs_json(resolve_branch_range_refs(np, self.repo, root, t("baseRef"), t("path"))?)
            }
            "content.changed" => {
                let source = ChangeSource::parse(t("source"))
                    .ok_or_else(|| failed(format!("Unknown change source: {}", t("source"))))?;
                let (base, head) = (t("baseRef"), t("headRef"));
                load_changed_file_content(
                    np,
                    self.repo,
                    t("path"),
                    t("filePath"),
                    base,
                    head,
                    source,
                )?
                .map_or(Json::Null, |content| content.to_json())
            }
            "content.matches" => {
                Json::Bool(snapshot_matches_working_copy(np, root, t("filePath"), Some(t("head")))?)
            }
            "content.sources" => {
                let stage = Stage::parse(t("stage"))
                    .ok_or_else(|| failed(format!("Invalid stage: {}", t("stage"))))?;
                let (absolute, base) = (t("absPath"), t("baseAbsPath"));
                let sources =
                    resolve_working_tree_sources(np, self.repo, root, absolute, base, stage)?;
                let sources = serde_json::to_string(&sources).map_err(|e| failed(e.to_string()))?;
                Json::parse(&sources).unwrap_or(Json::Null)
            }
            "content.build" => {
                let sources = input.get("sources").unwrap_or(&Json::Null).stringify();
                let sources = serde_json::from_str(&sources).map_err(|e| failed(e.to_string()))?;
                build_working_tree_content(np, self.repo, t("path"), t("absPath"), &sources)?
                    .to_json()
            }
            _ => return self.services.call(op, &input).map_err(failed),
        })
    }
}
