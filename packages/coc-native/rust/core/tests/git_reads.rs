//! The Git tab's reads against what the TypeScript they replaced answered:
//! every operation asked for, in order, and the answer or refusal. Workspaces
//! share one cache through a sequence.

use std::cell::{Cell, RefCell};
use std::sync::atomic::{AtomicBool, Ordering};

use coc_native_core::language_servers::runtimes::npath::NodePath;
use coc_native_core::server_git::git_reads::{
    status_from_char, GitReads, ReadCache, ReadError, Source, SourceError,
};
use coc_native_core::transcripts::json::Json;

fn golden() -> Json {
    Json::parse(include_str!("fixtures/git_reads/golden.json")).unwrap()
}

#[test]
fn working_tree_renames_keep_both_paths_and_content_bytes() {
    use coc_base::workspace::Host;
    use coc_native_core::forge_git::repo::RepoGit;
    use coc_native_core::forge_git::transport::{ProcessSpawner, Route};
    use coc_native_core::git::patch::parse_patch;
    use coc_native_core::server_git::git_reads::read_checkout;
    use std::process::Command;
    use std::sync::Arc;

    let scenarios = Json::parse(include_str!("fixtures/git_reads/renames.json")).unwrap();
    for stage in ["staged", "unstaged"] {
        for scenario in scenarios.as_array().unwrap() {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let root_str = root.to_str().unwrap();
            let git = |args: &[&str]| {
                let output = Command::new("git").arg("-C").arg(&root).args(args).output().unwrap();
                assert!(
                    output.status.success(),
                    "{args:?}: {}",
                    String::from_utf8_lossy(&output.stderr)
                );
            };
            git(&["init", "-q"]);
            for (key, value) in [
                ("user.name", "Test"),
                ("user.email", "test@example.com"),
                ("commit.gpgsign", "false"),
                ("core.autocrlf", "false"),
                ("core.quotepath", "false"),
            ] {
                git(&["config", key, value]);
            }
            let (old, path) = (text(scenario, "oldPath"), text(scenario, "path"));
            std::fs::write(root.join(old), text(scenario, "base")).unwrap();
            git(&["add", "--", old]);
            git(&["commit", "-qm", "Initial"]);
            if stage == "staged" {
                git(&["mv", "--", old, path]);
            } else {
                std::fs::rename(root.join(old), root.join(path)).unwrap();
            }
            std::fs::write(root.join(path), text(scenario, "head")).unwrap();
            if stage == "staged" {
                git(&["add", "--", path]);
            } else {
                git(&["add", "-N", "--", path]);
            }
            let repo = RepoGit::new(root_str, Route::Host, &ProcessSpawner, None, Host::current());
            let cache = ReadCache::default();
            let read = |op: &str, input: Json| {
                read_checkout(
                    &repo,
                    None,
                    &cache,
                    root_str,
                    Arc::new(AtomicBool::new(false)),
                    op,
                    &input,
                )
                .0
                .unwrap_or_else(|_| panic!("{op}"))
            };
            let status = read("changes", Json::parse(r#"{"refresh":true}"#).unwrap());
            let change = status
                .get("changes")
                .unwrap()
                .as_array()
                .unwrap()
                .iter()
                .find(|row| text(row, "filePath").ends_with(path) && text(row, "stage") == stage)
                .unwrap();
            assert_eq!(text(change, "status"), "R");
            assert!(text(change, "oldPath").ends_with(old));
            let Some(Json::Num(changes)) = scenario.get("changes") else { panic!("changes") };
            let changes = *changes as u32;
            for full in [false, true] {
                let input = Json::Obj(vec![
                    ("path".into(), Json::Str(path.into())),
                    ("oldPath".into(), Json::Str(old.into())),
                    ("stage".into(), Json::Str(stage.into())),
                    ("full".into(), Json::Bool(full)),
                ]);
                let result = read("workingTreeFileDiff", input);
                let diff = text(&result, "diff");
                assert!(diff.contains(&format!("rename from {old}")));
                assert!(diff.contains(&format!("rename to {path}")));
                assert!(!diff.contains("new file mode"));
                assert!(result.get("truncated").is_none());
                let files = parse_patch(diff);
                assert_eq!(files.len(), 1);
                assert_eq!((files[0].additions, files[0].deletions), (changes, changes));
                if changes > 0 {
                    assert!(diff.contains(if text(scenario, "base").contains('\r') {
                        "-b\r\n+c\r"
                    } else {
                        "-b\n+c"
                    }));
                } else {
                    assert!(!diff.contains("@@"));
                }
            }
        }
    }
}

/// The same value with every object's keys sorted: answers are read by key.
fn sorted(value: &Json) -> Json {
    match value {
        Json::Arr(items) => Json::Arr(items.iter().map(sorted).collect()),
        Json::Obj(entries) => {
            let mut entries: Vec<_> = entries.iter().map(|(k, v)| (k.clone(), sorted(v))).collect();
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            Json::Obj(entries)
        }
        other => other.clone(),
    }
}

fn text<'a>(value: &'a Json, key: &str) -> &'a str {
    value.get(key).and_then(Json::as_str).unwrap_or_default()
}

/// Answers from a recorded `[op, input, outcome]` list.
struct Recorded<'a> {
    calls: &'a [Json],
    next: Cell<usize>,
}

impl Source for Recorded<'_> {
    fn call(&self, op: &str, input: Json) -> Result<Json, SourceError> {
        let call = self.calls.get(self.next.get()).unwrap_or_else(|| panic!("extra call {op}"));
        self.next.set(self.next.get() + 1);
        let [name, wanted, outcome] = call.as_array().unwrap() else { panic!("bad call") };
        assert_eq!(name.as_str(), Some(op));
        assert_eq!(sorted(&input).stringify(), sorted(wanted).stringify(), "{op}");
        let message = |key: &str| outcome.get(key).and_then(Json::as_str).map(str::to_owned);
        if let Some(message) = message("failed") {
            return Err(SourceError::Failed(message));
        }
        if let Some(message) = message("badRequest") {
            return Err(SourceError::BadRequest(message));
        }
        if let Some(resource) = message("notFound") {
            return Err(SourceError::NotFound(resource));
        }
        Ok(outcome.get("value").unwrap().clone())
    }
}

fn answer_json(answer: Result<Json, ReadError>) -> Json {
    let one = |key: &str, value: Json| Json::Obj(vec![(key.to_owned(), value)]);
    match answer {
        Ok(value) => one("value", value),
        Err(ReadError::Refused(refusal)) => Json::parse(&refusal.stringify().unwrap()).unwrap(),
        Err(ReadError::Failed(message)) => one("failed", Json::Str(message)),
        Err(ReadError::Aborted) => one("aborted", Json::Bool(true)),
    }
}

#[test]
fn reads_match_the_typescript() {
    let golden = golden();
    let sequences = golden.get("sequences").and_then(Json::as_array).unwrap();
    assert!(sequences.len() > 400);
    for (index, sequence) in sequences.iter().enumerate() {
        let cache = ReadCache::default();
        for step in sequence.as_array().unwrap() {
            let (op, workspace) = (text(step, "op"), text(step, "id"));
            if op == "invalidate" {
                cache.invalidate(workspace);
                continue;
            }
            let calls = step.get("calls").and_then(Json::as_array).unwrap();
            let source = Recorded { calls, next: Cell::new(0) };
            let reads = GitReads {
                source: &source,
                cache: &cache,
                paths: NodePath::new(false, "/"),
                workspace,
                root: "/repo",
                cancelled: &AtomicBool::new(false),
            };
            let input = step.get("input").unwrap();
            let answer = answer_json(reads.run(op, input));
            let name = format!("sequence {index}: {op} {}", input.stringify());
            let wanted = step.get("answer").unwrap();
            assert_eq!(sorted(&answer).stringify(), sorted(wanted).stringify(), "{name}");
            // Both branch lists used to start together, so a failed first one
            // still has a recorded second.
            let asked = source.next.get();
            assert!(asked == calls.len() || (op == "branches" && asked == 1), "{name}");
        }
    }
}

#[test]
fn letters_name_statuses() {
    let golden = golden();
    let Some(Json::Obj(chars)) = golden.get("chars") else { panic!("chars") };
    for (char, status) in chars {
        assert_eq!(Some(status_from_char(char)), status.as_str());
    }
}

/// Cancels during the first operation, as a client that disconnects.
struct Disconnecting<'a> {
    cancelled: &'a AtomicBool,
    calls: RefCell<Vec<String>>,
}

impl Source for Disconnecting<'_> {
    fn call(&self, op: &str, _input: Json) -> Result<Json, SourceError> {
        self.calls.borrow_mut().push(op.to_owned());
        self.cancelled.store(true, Ordering::Release);
        Err(SourceError::Failed("The operation was aborted".into()))
    }
}

#[test]
fn a_cancelled_read_stops_and_caches_nothing() {
    let ops = [
        "commitDiff",
        "commitFileDiff",
        "branchRange",
        "branchRangeFiles",
        "branchRangeDiff",
        "branchRangeFileDiff",
        "workingTreeFileDiff",
    ];
    for op in ops {
        let (cancelled, cache) = (AtomicBool::new(false), ReadCache::default());
        let source = Disconnecting { cancelled: &cancelled, calls: RefCell::default() };
        let reads = GitReads {
            source: &source,
            cache: &cache,
            paths: NodePath::new(false, "/"),
            workspace: "w",
            root: "/repo",
            cancelled: &cancelled,
        };
        let input = Json::parse(r#"{"path":"a","hash":"b","baseMode":"upstream"}"#).unwrap();
        assert!(matches!(reads.run(op, &input), Err(ReadError::Aborted)), "{op}");
        assert_eq!(source.calls.borrow().len(), 1, "{op}");
        // Asked again before anything runs: still cancelled.
        assert!(matches!(reads.run(op, &input), Err(ReadError::Aborted)), "{op}");
        assert_eq!(source.calls.borrow().len(), 1, "{op}");
    }
}
