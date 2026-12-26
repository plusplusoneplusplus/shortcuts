//! The initial reconcile's decisions and the files it keeps.
//!
//! Replaces what `packages/coc/src/server/sync/sync-reconcile.ts` did:
//!
//! - The two markers kept inside the mirror's `.git` (never committed): the
//!   reconcile baseline (`coc-reconciled.json`) and the last steady-state
//!   resolution (`coc-last-resolution.json`). Reading collapses anything
//!   missing, unreadable, malformed or wrong-shaped to `None`; writing goes
//!   through a temp file and a rename, as `JSON.stringify(value, null, 2)`
//!   plus a newline.
//! - The unfinished-sync marker (`coc-copy-back-pending`), also in `.git`:
//!   written before the mirror takes the remote's notes, removed once they
//!   are copied back.
//! - The predicates that route a tick into reconcile.
//! - The two tree reads (`isNotesTreeNonEmpty`, `scanTreeToMap`) and the
//!   write-back of a union-merge plan.
//! - The commit messages and the report built from a plan.
//!
//! The caller resolves the plan's `combined` paths and hands the texts to
//! [`write_merge_plan`].

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use super::mirror::is_ignored;
use super::union_merge::{MergeOutcome, MergePlan};
use crate::forge_skills::node_fs::{self, node_error};
use crate::transcripts::json::{write_js_number, write_js_string, Json};

/// Reconcile marker filename, inside the sync repo's `.git`.
pub const RECONCILE_MARKER_NAME: &str = "coc-reconciled.json";
/// Resolution marker filename, inside the sync repo's `.git`.
pub const RESOLUTION_MARKER_NAME: &str = "coc-last-resolution.json";
/// Unfinished-sync marker filename, inside the sync repo's `.git`.
pub const PENDING_MARKER_NAME: &str = "coc-copy-back-pending";
/// The reconcile marker's schema version.
pub const RECONCILE_MARKER_VERSION: f64 = 1.0;

/// Conflict-marker label for the side that came from this device.
pub const LOCAL_CONFLICT_LABEL: &str = "local (this device)";
/// Conflict-marker label for the side that was already on the remote.
pub const REMOTE_CONFLICT_LABEL: &str = "remote";

fn marker_path(sync_repo_dir: &Path, name: &str) -> PathBuf {
    sync_repo_dir.join(".git").join(name)
}

/// `fs.promises.readFile(path, 'utf8')`, `None` on any failure.
fn read_marker_text(path: &Path) -> Option<String> {
    let bytes = fs::read(path).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn non_empty_str(value: Option<&Json>) -> Option<&str> {
    value.and_then(Json::as_str).filter(|s| !s.is_empty())
}

fn num(value: Option<&Json>) -> Option<f64> {
    match value {
        Some(Json::Num(n)) => Some(*n),
        _ => None,
    }
}

/// `typeof v === 'object' && v !== null` (arrays included).
fn is_js_object(value: Option<&Json>) -> bool {
    matches!(value, Some(Json::Obj(_)) | Some(Json::Arr(_)))
}

/// Read the reconcile marker, validated and normalized, or `None` when
/// reconcile has not (verifiably) run.
///
/// The result is `{ version, mergedCommit, reconciledAt, report? }` in that
/// key order. The report's `combined` and `flagged` lists pass through as
/// they were stored (only each flagged entry's `path` is checked), as they
/// always did; an unusable report drops on its own and keeps the baseline.
pub fn read_reconcile_marker(sync_repo_dir: &Path) -> Option<Json> {
    let raw = read_marker_text(&marker_path(sync_repo_dir, RECONCILE_MARKER_NAME))?;
    let parsed = Json::parse(&raw)?;
    let version = num(parsed.get("version"))?;
    let merged_commit = non_empty_str(parsed.get("mergedCommit"))?;
    let reconciled_at = non_empty_str(parsed.get("reconciledAt"))?;
    let mut marker = vec![
        ("version".to_owned(), Json::Num(version)),
        ("mergedCommit".to_owned(), Json::Str(merged_commit.to_owned())),
        ("reconciledAt".to_owned(), Json::Str(reconciled_at.to_owned())),
    ];
    if let Some(report) = valid_reconcile_summary(parsed.get("report")) {
        marker.push(("report".to_owned(), report));
    }
    Some(Json::Obj(marker))
}

/// `validReconcileSummary`: the stored summary, normalized, or `None`.
fn valid_reconcile_summary(value: Option<&Json>) -> Option<Json> {
    if !is_js_object(value) {
        return None;
    }
    let s = value?;
    let total = num(s.get("total"))?;
    let backup_tag = match s.get("backupTag") {
        Some(Json::Str(tag)) => Json::Str(tag.clone()),
        Some(Json::Null) => Json::Null,
        _ => return None,
    };
    let combined = s.get("combined")?.as_array()?;
    if combined.iter().any(|p| p.as_str().is_none()) {
        return None;
    }
    let flagged = s.get("flagged")?.as_array()?;
    if flagged.iter().any(|f| !f.is_object() || f.get("path").and_then(Json::as_str).is_none()) {
        return None;
    }
    let counts = s.get("counts");
    if !is_js_object(counts) {
        return None;
    }
    let mut normalized_counts = Vec::new();
    for outcome in MergeOutcome::ALL {
        let key = outcome.as_str();
        let n = num(counts?.get(key))?;
        normalized_counts.push((key.to_owned(), Json::Num(n)));
    }
    Some(Json::Obj(vec![
        ("counts".to_owned(), Json::Obj(normalized_counts)),
        ("total".to_owned(), Json::Num(total)),
        ("combined".to_owned(), Json::Arr(combined.to_vec())),
        ("flagged".to_owned(), Json::Arr(flagged.to_vec())),
        ("backupTag".to_owned(), backup_tag),
    ]))
}

/// How a conflicted note was resolved in a steady-state tick.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResolutionStrategy {
    Ai,
    Simple,
    KeptRemoteFallback,
}

impl ResolutionStrategy {
    pub const ALL: [ResolutionStrategy; 3] = [
        ResolutionStrategy::Ai,
        ResolutionStrategy::Simple,
        ResolutionStrategy::KeptRemoteFallback,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            ResolutionStrategy::Ai => "ai",
            ResolutionStrategy::Simple => "simple",
            ResolutionStrategy::KeptRemoteFallback => "keptRemoteFallback",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|s| s.as_str() == value)
    }

    /// `resolutionStrategyLabel`: shared by the commit body and the UI.
    pub fn label(self) -> &'static str {
        match self {
            ResolutionStrategy::Ai => "combined (AI)",
            ResolutionStrategy::Simple => "combined (textual)",
            ResolutionStrategy::KeptRemoteFallback => {
                "kept remote copy, this device's edit dropped"
            }
        }
    }
}

/// One conflicted note and how it was resolved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedFile {
    pub path: String,
    pub strategy: ResolutionStrategy,
}

/// What a steady-state tick's auto-merge did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolutionReport {
    pub resolved_at: String,
    pub files: Vec<ResolvedFile>,
    pub commit: String,
}

/// Read the last-resolution marker, or `None` when absent or untrustworthy.
pub fn read_resolution_marker(sync_repo_dir: &Path) -> Option<ResolutionReport> {
    let raw = read_marker_text(&marker_path(sync_repo_dir, RESOLUTION_MARKER_NAME))?;
    let r = Json::parse(&raw)?;
    if !is_js_object(Some(&r)) {
        return None;
    }
    let resolved_at = non_empty_str(r.get("resolvedAt"))?;
    let commit = non_empty_str(r.get("commit"))?;
    let entries = r.get("files")?.as_array()?;
    let mut files = Vec::with_capacity(entries.len());
    for entry in entries {
        if !is_js_object(Some(entry)) {
            return None;
        }
        let path = non_empty_str(entry.get("path"))?;
        let strategy = ResolutionStrategy::parse(entry.get("strategy")?.as_str()?)?;
        files.push(ResolvedFile { path: path.to_owned(), strategy });
    }
    Some(ResolutionReport { resolved_at: resolved_at.to_owned(), files, commit: commit.to_owned() })
}

/// `JSON.stringify(value, null, 2)`.
pub fn stringify_pretty(value: &Json) -> String {
    fn write(value: &Json, indent: usize, out: &mut String) {
        let pad = |out: &mut String, level: usize| {
            out.push('\n');
            out.push_str(&"  ".repeat(level));
        };
        match value {
            Json::Arr(items) if !items.is_empty() => {
                out.push('[');
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    pad(out, indent + 1);
                    write(item, indent + 1, out);
                }
                pad(out, indent);
                out.push(']');
            }
            Json::Obj(entries) if !entries.is_empty() => {
                out.push('{');
                for (index, (key, item)) in entries.iter().enumerate() {
                    if index > 0 {
                        out.push(',');
                    }
                    pad(out, indent + 1);
                    write_js_string(out, key);
                    out.push_str(": ");
                    write(item, indent + 1, out);
                }
                pad(out, indent);
                out.push('}');
            }
            Json::Num(n) => write_js_number(out, *n),
            other => other.write(out),
        }
    }
    let mut out = String::new();
    write(value, 0, &mut out);
    out
}

/// A sync that took the remote's notes into the mirror and has not yet
/// copied them back into the notes folder. Its marker is written before the
/// mirror takes anything and removed only once the copy back has finished;
/// a sync that finds it knows the last one stopped in between, and that a
/// copy out now would put this device's old notes over the remote's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PendingCopyBack {
    /// A sync's pull: the mirror's commit before it, exactly what that sync
    /// copied out.
    Commit(String),
    /// The merge with the remote's notes (the reconcile): it starts over.
    Reconcile,
}

const PENDING_RECONCILE: &str = "reconcile";

/// The unfinished sync's marker, if there is one. Anything in it that is not
/// a commit id reads as an unfinished merge: running that again loses
/// nothing.
pub fn read_pending_copy_back(sync_repo_dir: &Path) -> Option<PendingCopyBack> {
    let path = marker_path(sync_repo_dir, PENDING_MARKER_NAME);
    if !path.exists() {
        return None;
    }
    let text = read_marker_text(&path).unwrap_or_default();
    let text = text.trim();
    let is_commit = (40..=64).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_hexdigit());
    Some(if is_commit {
        PendingCopyBack::Commit(text.to_owned())
    } else {
        PendingCopyBack::Reconcile
    })
}

/// Write the unfinished sync's marker, through a temp file and a rename.
pub fn write_pending_copy_back(
    sync_repo_dir: &Path,
    pending: &PendingCopyBack,
) -> Result<(), String> {
    let text = match pending {
        PendingCopyBack::Commit(commit) => commit.as_str(),
        PendingCopyBack::Reconcile => PENDING_RECONCILE,
    };
    write_marker_text(sync_repo_dir, PENDING_MARKER_NAME, &format!("{text}\n"))
}

/// Remove the marker: the copy back has finished.
pub fn clear_pending_copy_back(sync_repo_dir: &Path) -> Result<(), String> {
    let path = marker_path(sync_repo_dir, PENDING_MARKER_NAME);
    match fs::remove_file(&path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            Err(node_error(&e, "unlink", Some(&display(&path)), None))
        }
        _ => Ok(()),
    }
}

/// Write `value` as `JSON.stringify(value, null, 2) + '\n'` through a temp
/// file and a rename, creating `.git` when needed. Errors read like Node's.
fn write_marker(sync_repo_dir: &Path, name: &str, value: &Json) -> Result<(), String> {
    write_marker_text(sync_repo_dir, name, &format!("{}\n", stringify_pretty(value)))
}

/// Write `text` to a marker through a temp file and a rename.
fn write_marker_text(sync_repo_dir: &Path, name: &str, text: &str) -> Result<(), String> {
    let target = marker_path(sync_repo_dir, name);
    let dir = target.parent().unwrap_or(sync_repo_dir);
    fs::create_dir_all(dir).map_err(|e| node_error(&e, "mkdir", Some(&display(dir)), None))?;
    let mut tmp = target.clone().into_os_string();
    tmp.push(".tmp");
    let tmp = PathBuf::from(tmp);
    fs::write(&tmp, text).map_err(|e| node_error(&e, "open", Some(&display(&tmp)), None))?;
    fs::rename(&tmp, &target)
        .map_err(|e| node_error(&e, "rename", Some(&display(&tmp)), Some(&display(&target))))
}

fn display(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// A binary both sides changed, and where this device's copy was parked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FlaggedBinary {
    pub path: String,
    pub local_variant_path: String,
}

/// What the union merge did, as the user is told it.
#[derive(Debug, Clone, PartialEq)]
pub struct ReconcileSummary {
    /// Per outcome, in [`MergeOutcome::ALL`] order.
    pub counts: [f64; 5],
    pub total: f64,
    pub combined: Vec<String>,
    pub flagged: Vec<FlaggedBinary>,
    pub backup_tag: Option<String>,
}

/// The baseline record, as written.
#[derive(Debug, Clone, PartialEq)]
pub struct ReconcileMarker {
    pub version: f64,
    pub merged_commit: String,
    pub reconciled_at: String,
    pub report: Option<ReconcileSummary>,
}

fn strings(items: &[String]) -> Json {
    Json::Arr(items.iter().map(|s| Json::Str(s.clone())).collect())
}

impl ReconcileSummary {
    pub fn to_json(&self) -> Json {
        let counts = MergeOutcome::ALL
            .iter()
            .zip(self.counts)
            .map(|(outcome, n)| (outcome.as_str().to_owned(), Json::Num(n)))
            .collect();
        let flagged = self
            .flagged
            .iter()
            .map(|f| {
                Json::Obj(vec![
                    ("path".to_owned(), Json::Str(f.path.clone())),
                    ("localVariantPath".to_owned(), Json::Str(f.local_variant_path.clone())),
                ])
            })
            .collect();
        Json::Obj(vec![
            ("counts".to_owned(), Json::Obj(counts)),
            ("total".to_owned(), Json::Num(self.total)),
            ("combined".to_owned(), strings(&self.combined)),
            ("flagged".to_owned(), Json::Arr(flagged)),
            ("backupTag".to_owned(), self.backup_tag.clone().map_or(Json::Null, Json::Str)),
        ])
    }
}

impl ReconcileMarker {
    pub fn to_json(&self) -> Json {
        let mut entries = vec![
            ("version".to_owned(), Json::Num(self.version)),
            ("mergedCommit".to_owned(), Json::Str(self.merged_commit.clone())),
            ("reconciledAt".to_owned(), Json::Str(self.reconciled_at.clone())),
        ];
        if let Some(report) = &self.report {
            entries.push(("report".to_owned(), report.to_json()));
        }
        Json::Obj(entries)
    }
}

impl ReconcileMarker {
    /// The merge summary plus where and when it landed, as `SyncStatus`
    /// reports it; `null` when no merge made this baseline.
    pub fn status_report(&self) -> Json {
        let Some(Json::Obj(mut report)) = self.report.as_ref().map(ReconcileSummary::to_json)
        else {
            return Json::Null;
        };
        report.push(("mergedCommit".to_owned(), Json::Str(self.merged_commit.clone())));
        report.push(("reconciledAt".to_owned(), Json::Str(self.reconciled_at.clone())));
        Json::Obj(report)
    }
}

impl ResolutionReport {
    pub fn to_json(&self) -> Json {
        let files = self
            .files
            .iter()
            .map(|f| {
                Json::Obj(vec![
                    ("path".to_owned(), Json::Str(f.path.clone())),
                    ("strategy".to_owned(), Json::Str(f.strategy.as_str().to_owned())),
                ])
            })
            .collect();
        Json::Obj(vec![
            ("resolvedAt".to_owned(), Json::Str(self.resolved_at.clone())),
            ("files".to_owned(), Json::Arr(files)),
            ("commit".to_owned(), Json::Str(self.commit.clone())),
        ])
    }
}

/// Persist the reconcile marker.
pub fn write_reconcile_marker(
    sync_repo_dir: &Path,
    marker: &ReconcileMarker,
) -> Result<(), String> {
    write_marker(sync_repo_dir, RECONCILE_MARKER_NAME, &marker.to_json())
}

/// Persist the resolution marker.
pub fn write_resolution_marker(
    sync_repo_dir: &Path,
    report: &ResolutionReport,
) -> Result<(), String> {
    write_marker(sync_repo_dir, RESOLUTION_MARKER_NAME, &report.to_json())
}

/// Whether a failed `git pull` is git declining to merge unrelated histories
/// (`/refusing to merge unrelated histories/i`: ASCII case folding).
pub fn is_unrelated_histories_error(message: &str) -> bool {
    message.to_ascii_lowercase().contains("refusing to merge unrelated histories")
}

/// Whether a tick enters reconcile instead of the copy/stage/push flow.
pub fn should_reconcile(
    marker_present: bool,
    local_tree_non_empty: bool,
    remote_has_commits: bool,
) -> bool {
    !marker_present && local_tree_non_empty && remote_has_commits
}

/// Whether `dir` holds at least one non-ignored entry that is not a
/// directory, at any depth. Missing or unreadable reads as empty.
pub fn is_notes_tree_non_empty(dir: &Path, ignore: &[String]) -> bool {
    let Ok(entries) = node_fs::read_dir(&display(dir)) else {
        return false;
    };
    for entry in entries {
        if is_ignored(ignore, &entry.name) {
            continue;
        }
        if entry.is_dir {
            if is_notes_tree_non_empty(&dir.join(&entry.name), ignore) {
                return true;
            }
        } else {
            return true;
        }
    }
    false
}

/// Every regular file under `dir`, keyed by `/`-separated relative path, in
/// readdir order. Ignored names are skipped at every depth, as are symlinks
/// and other non-regular entries. A missing or unreadable directory is an
/// empty tree; a file that cannot be read fails the scan with Node's text.
pub fn scan_tree(dir: &Path, ignore: &[String]) -> Result<Vec<(String, Vec<u8>)>, String> {
    let mut out = Vec::new();
    scan_into(dir, "", ignore, &mut out)?;
    Ok(out)
}

fn scan_into(
    dir: &Path,
    prefix: &str,
    ignore: &[String],
    out: &mut Vec<(String, Vec<u8>)>,
) -> Result<(), String> {
    let Ok(entries) = node_fs::read_dir(&display(dir)) else {
        return Ok(());
    };
    for entry in entries {
        if is_ignored(ignore, &entry.name) {
            continue;
        }
        let abs = dir.join(&entry.name);
        let rel =
            if prefix.is_empty() { entry.name.clone() } else { format!("{prefix}/{}", entry.name) };
        if entry.is_dir {
            scan_into(&abs, &rel, ignore, out)?;
        } else if entry.is_file {
            let bytes =
                fs::read(&abs).map_err(|e| node_error(&e, "open", Some(&display(&abs)), None))?;
            out.push((rel, bytes));
        }
    }
    Ok(())
}

/// Strip every trailing `\n` (`replace(/\n+$/, '')`).
fn trim_trailing_newlines(text: &str) -> &str {
    text.trim_end_matches('\n')
}

/// Wrap two versions of a text in git's add/add conflict markers, local as
/// "ours" and remote as "theirs".
pub fn build_conflict_blob(local_text: &str, remote_text: &str) -> String {
    [
        format!("<<<<<<< {LOCAL_CONFLICT_LABEL}"),
        trim_trailing_newlines(local_text).to_owned(),
        "=======".to_owned(),
        trim_trailing_newlines(remote_text).to_owned(),
        format!(">>>>>>> {REMOTE_CONFLICT_LABEL}"),
        String::new(),
    ]
    .join("\n")
}

/// The variant path the plan assigned to each flagged path.
fn variants(plan: &MergePlan) -> HashMap<&str, &str> {
    plan.entries
        .iter()
        .filter_map(|e| {
            e.local_variant_path.as_deref().filter(|v| !v.is_empty()).map(|v| (e.path.as_str(), v))
        })
        .collect()
}

/// The message for the single squashed commit the reconcile pushes.
pub fn reconcile_commit_message(local_count: f64, remote_count: f64, plan: &MergePlan) -> String {
    let mut subject = String::from("Initial sync: merged ");
    write_js_number(&mut subject, local_count);
    subject.push_str(" local + ");
    write_js_number(&mut subject, remote_count);
    subject.push_str(&format!(" remote notes ({} combined by AI)", plan.combined.len()));

    let mut sections = Vec::new();
    if !plan.combined.is_empty() {
        let mut lines = vec!["Combined by AI:".to_owned()];
        lines.extend(plan.combined.iter().map(|p| format!("- {p}")));
        sections.push(lines.join("\n"));
    }
    if !plan.flagged.is_empty() {
        let variant_for = variants(plan);
        let mut lines = vec!["Kept both versions (binary — review recommended):".to_owned()];
        lines.extend(plan.flagged.iter().map(|p| {
            let variant = variant_for.get(p.as_str()).copied().unwrap_or("undefined");
            format!("- {p} (local copy kept at {variant})")
        }));
        sections.push(lines.join("\n"));
    }
    if sections.is_empty() {
        return subject;
    }
    format!("{subject}\n\n{}", sections.join("\n\n"))
}

/// Boil a plan down to what gets reported.
pub fn summarize_merge_plan(plan: &MergePlan, backup_tag: Option<String>) -> ReconcileSummary {
    let variant_for = variants(plan);
    let mut counts = [0.0; 5];
    for (slot, outcome) in counts.iter_mut().zip(MergeOutcome::ALL) {
        *slot = plan.count(outcome) as f64;
    }
    ReconcileSummary {
        counts,
        total: plan.entries.len() as f64,
        combined: plan.combined.clone(),
        flagged: plan
            .flagged
            .iter()
            .map(|p| FlaggedBinary {
                path: p.clone(),
                local_variant_path: variant_for.get(p.as_str()).copied().unwrap_or("").to_owned(),
            })
            .collect(),
        backup_tag,
    }
}

/// `resolutionCommitMessage`: subject plus one line per resolved file.
pub fn resolution_commit_message(files: &[ResolvedFile]) -> String {
    let noun = if files.len() == 1 { "note" } else { "notes" };
    let subject = format!("Sync: resolved {} conflicted {noun}", files.len());
    if files.is_empty() {
        return subject;
    }
    let body: Vec<String> =
        files.iter().map(|f| format!("- {} — {}", f.path, f.strategy.label())).collect();
    format!("{subject}\n\n{}", body.join("\n"))
}

/// Write `content` at `rel_path` under `dest_dir` unless the bytes already
/// match. Returns whether it wrote.
fn write_if_changed(dest_dir: &Path, rel_path: &str, content: &[u8]) -> Result<bool, String> {
    let mut target = dest_dir.to_path_buf();
    for segment in rel_path.split('/') {
        target.push(segment);
    }
    if fs::read(&target).is_ok_and(|existing| existing == content) {
        return Ok(false);
    }
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| node_error(&e, "mkdir", Some(&display(parent)), None))?;
    }
    fs::write(&target, content)
        .map_err(|e| node_error(&e, "open", Some(&display(&target)), None))?;
    Ok(true)
}

/// The write-back of a plan's merged tree.
pub struct MergeWrite<'a> {
    pub local: &'a HashMap<String, Vec<u8>>,
    pub remote: &'a HashMap<String, Vec<u8>>,
    /// The resolved text of each `combined` path.
    pub resolved: &'a HashMap<String, String>,
}

fn side<'a>(map: &'a HashMap<String, Vec<u8>>, path: &str) -> Result<&'a [u8], String> {
    map.get(path).map(Vec::as_slice).ok_or_else(|| format!("no bytes for {path}"))
}

/// Write `entries` (a plan's entries, or a prefix of them) into `dest_dir`.
///
/// Every entry is materialized, remote ones included; files already holding
/// the right bytes are left alone; nothing is deleted. Returns the paths
/// actually written, in JavaScript sort order.
pub fn write_merge_plan(
    dest_dir: &Path,
    entries: &[super::union_merge::MergeEntry],
    sources: &MergeWrite<'_>,
) -> Result<Vec<String>, String> {
    let mut written = Vec::new();
    let mut put = |path: &str, bytes: &[u8]| -> Result<(), String> {
        if write_if_changed(dest_dir, path, bytes)? {
            written.push(path.to_owned());
        }
        Ok(())
    };
    for entry in entries {
        match entry.outcome {
            MergeOutcome::Identical | MergeOutcome::KeptFromRemote => {
                put(&entry.path, side(sources.remote, &entry.path)?)?;
            }
            MergeOutcome::AddedFromLocal => put(&entry.path, side(sources.local, &entry.path)?)?,
            MergeOutcome::Combined => {
                let text = sources
                    .resolved
                    .get(&entry.path)
                    .ok_or_else(|| format!("no resolved text for {}", entry.path))?;
                put(&entry.path, text.as_bytes())?;
            }
            MergeOutcome::KeptBothBinary => {
                put(&entry.path, side(sources.remote, &entry.path)?)?;
                let variant = entry
                    .local_variant_path
                    .as_deref()
                    .ok_or_else(|| format!("no variant path for {}", entry.path))?;
                put(variant, side(sources.local, &entry.path)?)?;
            }
        }
    }
    written.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    Ok(written)
}
