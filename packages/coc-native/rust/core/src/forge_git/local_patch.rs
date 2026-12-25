//! forge's local patch loaders (`diff/local-patch.ts`, `diff/diff-utils.ts`):
//! commit, show, range, comparison and working-tree patches of one
//! repository, on the host or inside a WSL distro, and the conversion to the
//! `{ files, contentByPath, content, summary }` shape callers read.
//!
//! Host repositories run through a scoped [`PatchStore`] (snapshots keyed by
//! object IDs or by the bytes git printed). A WSL repository runs the same
//! command plan through `wsl.exe` and hands the output to its distro's store;
//! a repository on an unresolved default distro is processed without one, so
//! it never shares snapshots with a distro that could change underneath it.
//! Stores are kept per (workspace, distro, Linux root), the 16 most recent.
//!
//! Pinned to the TypeScript by `tests/fixtures/forge_git_services/golden.json`.

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, LazyLock};

use parking_lot::Mutex;

use coc_base::workspace::node_path_resolve;

use crate::forge_git::repo::{ExecOptions, RepoGit};
use crate::forge_git::transport::Route;
use crate::git::commit::{
    commit_files, commit_files_args, process_commit_metadata, CommitFile, CommitFiles,
};
use crate::git::patch::{
    parse_patch, process_patch, process_working_tree_patch, revision_patch_args,
    working_tree_patch_args_for_paths, PatchFile, PatchResult,
};
use crate::git::patch_store::{
    PatchCancellation, PatchExecution, PatchScope, PatchSource, PatchStore, PatchStoreError,
};
use crate::git::GitCommandOptions;
use crate::repo_files::locale_compare;
use crate::transcripts::json::Json;

/// Handles kept for reuse; evicted ones live on while a request holds them.
const MAX_STORES: usize = 16;
/// The timeout a `comparison` patch runs with (two refs that may be far apart).
const COMPARISON_TIMEOUT_MS: u64 = 10_000;

/// What to load.
#[derive(Debug, Clone, PartialEq)]
pub enum LocalPatchSource {
    /// `commit` or `show` (one revision), `range` or `comparison` (two).
    Revision { mode: String, base: String, head: Option<String> },
    /// `all`, `staged` or `unstaged`; `headings` titles each section (pending changes).
    WorkingTree { scope: String, headings: bool, old_path: Option<String> },
}

/// `GetFileDiffOptions` after the TypeScript's coercion.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct LocalPatchOptions {
    pub context_lines: Option<u32>,
    pub max_lines: Option<i64>,
}

impl LocalPatchOptions {
    /// `contextLines` floored and clamped at zero; `maxLines` floored.
    pub fn from_numbers(context_lines: Option<f64>, max_lines: Option<f64>) -> Self {
        LocalPatchOptions {
            context_lines: context_lines
                .filter(|n| !n.is_nan())
                .map(|n| n.floor().clamp(0.0, f64::from(u32::MAX)) as u32),
            max_lines: max_lines.filter(|n| !n.is_nan()).map(|n| n.floor() as i64),
        }
    }
}

type StoreKey = (String, Option<String>, Option<String>);
type Stores = Vec<(StoreKey, Arc<PatchStore>)>;

static STORES: LazyLock<Mutex<Stores>> = LazyLock::new(|| Mutex::new(Vec::new()));

fn store_error(error: PatchStoreError) -> String {
    format!("patch store: {error:?}")
}

/// The scoped store for a workspace (most recently used last).
fn revision_store(
    workspace: &str,
    distro: Option<&str>,
    linux_root: Option<&str>,
) -> Result<Arc<PatchStore>, String> {
    let key: StoreKey = (workspace.to_owned(), distro.map(Into::into), linux_root.map(Into::into));
    let mut stores = STORES.lock();
    let store = match stores.iter().position(|(k, _)| *k == key) {
        Some(index) => stores.remove(index).1,
        None => {
            let scope = PatchScope {
                workspace_id: workspace.to_owned(),
                root: PathBuf::from(linux_root.unwrap_or(workspace)),
                execution: distro.map_or(PatchExecution::Host, |distro| PatchExecution::Wsl {
                    distro: distro.to_owned(),
                }),
                source: PatchSource::Local { kind: "revision".into() },
            };
            Arc::new(PatchStore::open(scope, 64, 64 << 20).map_err(store_error)?)
        }
    };
    stores.push((key, store.clone()));
    if stores.len() > MAX_STORES {
        stores.remove(0);
    }
    Ok(store)
}

/// Load one local patch. `cancellation` is the caller's abort flag.
pub fn load_local_patch(
    repo: &RepoGit,
    source: &LocalPatchSource,
    file: Option<&str>,
    options: LocalPatchOptions,
    cancellation: Arc<AtomicBool>,
) -> Result<PatchResult, String> {
    let comparison =
        matches!(source, LocalPatchSource::Revision { mode, .. } if mode == "comparison");
    match repo.route() {
        Route::Host => {
            let workspace = node_path_resolve(repo.host().win32, repo.repo_root());
            let store = revision_store(&workspace, None, None)?;
            let ticket = store
                .begin_transport_with(store.scope(), PatchCancellation::from_flag(cancellation))
                .map_err(store_error)?;
            repo.ensure_safe_directory_entry().map_err(|e| e.to_string())?;
            let result = match source {
                LocalPatchSource::WorkingTree { scope, headings, old_path } => store
                    .working_tree_patch_for_paths(
                        ticket,
                        scope,
                        &old_path.as_deref().into_iter().chain(file).collect::<Vec<_>>(),
                        options.context_lines,
                        options.max_lines,
                        *headings,
                    ),
                LocalPatchSource::Revision { mode, base, head } => {
                    let defaults = GitCommandOptions::default();
                    let git_options = if comparison {
                        GitCommandOptions { timeout_ms: COMPARISON_TIMEOUT_MS, ..defaults }
                    } else {
                        defaults
                    };
                    store.revision_patch(
                        ticket,
                        mode,
                        base,
                        head.as_deref(),
                        file,
                        options.context_lines,
                        options.max_lines,
                        &git_options,
                    )
                }
            };
            result.map_err(|error| error.to_string())
        }
        Route::Wsl { linux_working_directory, distro, .. } => {
            let store = match distro {
                Some(distro) => Some(revision_store(
                    repo.repo_root(),
                    Some(distro),
                    Some(linux_working_directory),
                )?),
                None => None,
            };
            let ticket = match &store {
                Some(store) => Some(
                    store
                        .begin_transport_with(
                            store.scope(),
                            PatchCancellation::from_flag(cancellation.clone()),
                        )
                        .map_err(store_error)?,
                ),
                None => None,
            };
            let check = || -> Result<(), String> {
                match (&store, &ticket) {
                    (Some(store), Some(ticket)) => store.check_ticket(ticket).map_err(store_error),
                    _ => Ok(()),
                }
            };
            check()?;
            let batch = match source {
                LocalPatchSource::WorkingTree { scope, old_path, .. } => {
                    working_tree_patch_args_for_paths(
                        scope,
                        &old_path.as_deref().into_iter().chain(file).collect::<Vec<_>>(),
                        options.context_lines,
                    )
                }
                LocalPatchSource::Revision { mode, base, head } => {
                    revision_patch_args(mode, base, head.as_deref(), file, options.context_lines)
                        .map(|args| vec![args])
                }
            }
            .map_err(|error| error.to_string())?;
            check()?;
            let mut stop = ticket.as_ref().map(|t| t.stop_flags()).unwrap_or_default();
            stop.push(cancellation);
            let exec = ExecOptions {
                timeout_ms: if comparison {
                    COMPARISON_TIMEOUT_MS
                } else {
                    ExecOptions::exec().timeout_ms
                },
                cancellation: stop,
                ..ExecOptions::exec()
            };
            let outputs = run_batch(repo, &batch, &exec, true)?;
            check()?;
            let headings = matches!(source, LocalPatchSource::WorkingTree { headings: true, .. });
            let working_tree = matches!(source, LocalPatchSource::WorkingTree { .. });
            match (store, ticket) {
                (Some(store), Some(ticket)) => if working_tree {
                    store.complete_working_tree_transport(
                        store.scope(),
                        ticket,
                        outputs,
                        options.max_lines,
                        headings,
                    )
                } else {
                    let raw = outputs.into_iter().next().unwrap_or_default();
                    store.complete_transport(store.scope(), ticket, raw, options.max_lines)
                }
                .map_err(store_error),
                _ => Ok(if working_tree {
                    process_working_tree_patch(outputs, options.max_lines, headings)
                } else {
                    process_patch(outputs.into_iter().next().unwrap_or_default(), options.max_lines)
                }),
            }
        }
    }
}

/// Run every command of a batch at once (the TypeScript's `Promise.all`).
fn run_batch(
    repo: &RepoGit,
    batch: &[Vec<String>],
    options: &ExecOptions,
    patch: bool,
) -> Result<Vec<String>, String> {
    let run = |args: &[String]| {
        if patch {
            repo.exec_patch(args, options)
        } else {
            repo.exec(args, options)
        }
    };
    if batch.len() == 1 {
        return run(&batch[0]).map(|out| vec![out]).map_err(|e| e.to_string());
    }
    std::thread::scope(|scope| {
        let handles: Vec<_> = batch.iter().map(|args| scope.spawn(move || run(args))).collect();
        handles
            .into_iter()
            .map(|handle| match handle.join() {
                Ok(result) => result.map_err(|e| e.to_string()),
                Err(_) => Err("git command panicked".to_owned()),
            })
            .collect()
    })
}

/// `loadCommitMetadata`: a commit's files and the parent they were compared against.
pub fn load_commit_metadata(
    repo: &RepoGit,
    commit: &str,
    timeout_ms: u64,
) -> Result<CommitFiles, String> {
    if repo.is_wsl() {
        let batch = commit_files_args(commit);
        let exec = ExecOptions { timeout_ms, ..ExecOptions::exec() };
        let outputs = run_batch(repo, &batch, &exec, false)?;
        return Ok(process_commit_metadata(&outputs[0], &outputs[1], &outputs[2]));
    }
    repo.ensure_safe_directory_entry().map_err(|e| e.to_string())?;
    let options = GitCommandOptions { timeout_ms, ..GitCommandOptions::default() };
    commit_files(std::path::Path::new(repo.repo_root()), commit, &options)
        .map_err(|e| e.to_string())
}

// ─────────────────────────────────────────────────────────────────────────────
// Shapes
// ─────────────────────────────────────────────────────────────────────────────

fn s(text: &str) -> Json {
    Json::Str(text.to_owned())
}

fn obj(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

/// A `DiffFileEntry` (the patch file without its text), N-API key order.
pub fn diff_file_entry(file: &PatchFile) -> Json {
    let mut entries = vec![
        ("path", s(&file.path)),
        ("status", s(&file.status)),
        ("additions", Json::Num(f64::from(file.additions))),
        ("deletions", Json::Num(f64::from(file.deletions))),
        ("isBinary", Json::Bool(file.is_binary)),
    ];
    if let Some(original) = &file.original_path {
        entries.push(("originalPath", s(original)));
    }
    obj(entries)
}

/// `{ raw, truncated, totalLines }`.
pub fn content_json(raw: &str, truncated: bool, total_lines: i64) -> Json {
    obj(vec![
        ("raw", s(raw)),
        ("truncated", Json::Bool(truncated)),
        ("totalLines", Json::Num(total_lines as f64)),
    ])
}

/// `nativePatchToDiff`: files sorted by `localeCompare`, and each file's text
/// as `[path, { raw, totalLines, truncated }]` pairs in patch order (a later
/// file with the same path replaces the earlier text in place).
pub fn patch_to_diff(files: &[PatchFile]) -> (Json, Json) {
    let mut pairs: Vec<(String, Json)> = Vec::new();
    for file in files {
        let content = obj(vec![
            ("raw", s(&file.raw)),
            ("totalLines", Json::Num(file.total_lines as f64)),
            ("truncated", Json::Bool(false)),
        ]);
        match pairs.iter_mut().find(|(path, _)| *path == file.path) {
            Some(slot) => slot.1 = content,
            None => pairs.push((file.path.clone(), content)),
        }
    }
    let mut sorted: Vec<&PatchFile> = files.iter().collect();
    sorted.sort_by(|a, b| locale_compare(&a.path, &b.path));
    let entries = Json::Arr(sorted.into_iter().map(diff_file_entry).collect());
    let pairs =
        Json::Arr(pairs.into_iter().map(|(path, c)| Json::Arr(vec![Json::Str(path), c])).collect());
    (entries, pairs)
}

/// A loaded patch as the wrapper receives it.
pub fn local_patch_json(result: &PatchResult) -> Json {
    let (files, content_by_path) = patch_to_diff(&result.files);
    obj(vec![
        ("files", files),
        ("contentByPath", content_by_path),
        (
            "content",
            content_json(&result.content.raw, result.content.truncated, result.content.total_lines),
        ),
        (
            "summary",
            obj(vec![
                ("filesChanged", Json::Num(f64::from(result.summary.files_changed))),
                ("additions", Json::Num(f64::from(result.summary.additions))),
                ("deletions", Json::Num(f64::from(result.summary.deletions))),
            ]),
        ),
    ])
}

/// `parseFullDiffAsync`: supplied patch text as `{ files, contentByPath }`.
pub fn parse_full_diff_json(raw: &str) -> Json {
    let (files, content_by_path) = patch_to_diff(&parse_patch(raw));
    obj(vec![("files", files), ("contentByPath", content_by_path)])
}

/// A `GitCommitFile` without the caller's own fields, N-API key order.
pub fn commit_file_json(file: &CommitFile) -> Vec<(String, Json)> {
    let mut entries =
        vec![("path".to_owned(), s(&file.path)), ("status".to_owned(), s(file.status.as_str()))];
    if let Some(original) = &file.original_path {
        entries.push(("originalPath".into(), s(original)));
    }
    if let Some(additions) = file.additions {
        entries.push(("additions".into(), Json::Num(f64::from(additions))));
    }
    if let Some(deletions) = file.deletions {
        entries.push(("deletions".into(), Json::Num(f64::from(deletions))));
    }
    entries
}

/// `{ parentHash, files }`.
pub fn commit_files_json(files: &CommitFiles) -> Json {
    obj(vec![
        ("parentHash", s(&files.parent_hash)),
        ("files", Json::Arr(files.files.iter().map(|f| Json::Obj(commit_file_json(f))).collect())),
    ])
}
