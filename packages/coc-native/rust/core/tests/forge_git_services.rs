//! Replays `fixtures/forge_git_services/golden.json` — what forge's TypeScript
//! `WorkingTreeService`, `GitRangeService` and local patch loaders answered
//! (and logged) over a scripted sequence of real repositories — against
//! `forge_git::services` on the host route, then checks the WSL route
//! against a recording spawner.
//!
//! The steps run in one test, in order, because each depends on the state
//! the previous ones left. Error text from git itself is compared exactly
//! only when this machine runs the git version the golden was recorded
//! with; otherwise up to `failed:`.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use coc_base::workspace::Host;
use coc_native_core::forge_git::repo::RepoGit;
use coc_native_core::forge_git::services::{call_json, GitServices};
use coc_native_core::forge_git::transport::{ProcessSpawner, Route};
use coc_native_core::transcripts::json::Json;

fn golden() -> Json {
    Json::parse(include_str!("fixtures/forge_git_services/golden.json")).unwrap()
}

struct Roots {
    names: Vec<(String, String)>,
}

impl Roots {
    fn get(&self, name: &str) -> &str {
        &self.names.iter().find(|(n, _)| n == name).unwrap().1
    }
}

fn git(cwd: &str, args: &[String], allow_fail: bool) -> String {
    let output = Command::new("git").args(args).current_dir(cwd).output().unwrap();
    if !output.status.success() && !allow_fail {
        panic!("setup git {args:?} failed: {}", String::from_utf8_lossy(&output.stderr));
    }
    String::from_utf8_lossy(&output.stdout).into_owned()
}

#[test]
fn renamed_files_are_unstaged_as_pairs_and_discard_all_restores_head() {
    for (old, new, edit) in [
        ("old.txt", "new.txt", false),
        ("old.txt", "new.txt", true),
        ("old.txt", "folder/new.txt", true),
        ("alte ä name.txt", "folder/neue ü name.txt", true),
    ] {
        for operation in ["wt.unstageFile", "wt.unstageFiles", "wt.discardAll"] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().canonicalize().unwrap();
            let cwd = root.to_str().unwrap();
            let run = |args: &[&str]| {
                git(cwd, &args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>(), false)
            };
            run(&["init", "-q"]);
            run(&["config", "user.name", "Test"]);
            run(&["config", "user.email", "test@example.com"]);
            std::fs::write(root.join(old), "original\n").unwrap();
            run(&["add", "--", old]);
            run(&["commit", "-q", "-m", "initial"]);
            std::fs::create_dir_all(root.join(new).parent().unwrap()).unwrap();
            run(&["mv", "--", old, new]);
            if edit {
                std::fs::write(root.join(new), "edited\n").unwrap();
            }
            let repo = RepoGit::new(cwd, Route::Host, &ProcessSpawner, None, Host::current());
            let service = GitServices::new(&repo, Arc::new(AtomicBool::new(false)));
            let input = match operation {
                "wt.unstageFile" => Json::Obj(vec![("filePath".into(), Json::Str(new.into()))]),
                "wt.unstageFiles" => {
                    Json::Obj(vec![("filePaths".into(), Json::Arr(vec![Json::Str(new.into())]))])
                }
                _ => Json::Obj(vec![]),
            };
            let staged = Json::Obj(vec![("filePath".into(), Json::Str(new.into()))]);
            let result = service.call("wt.discardChanges", &staged).unwrap();
            assert_eq!(result.get("success"), Some(&Json::Bool(false)));
            let result = service.call(operation, &input).unwrap();
            assert_eq!(result.get("success"), Some(&Json::Bool(true)), "{}", result.stringify());
            assert_eq!(run(&["diff", "--cached", "--name-only"]), "");
            if operation == "wt.discardAll" {
                assert_eq!(run(&["status", "--porcelain"]), "");
                assert_eq!(std::fs::read_to_string(root.join(old)).unwrap(), "original\n");
                assert!(!root.join(new).exists());
            } else {
                assert!(!root.join(old).exists());
                assert!(root.join(new).exists());
            }
        }
    }
}

#[test]
fn unstaging_a_rename_does_not_unstage_another_staged_edit() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let cwd = root.to_str().unwrap();
    let run = |args: &[&str]| {
        git(cwd, &args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>(), false)
    };
    run(&["init", "-q"]);
    run(&["config", "user.name", "Test"]);
    run(&["config", "user.email", "test@example.com"]);
    std::fs::write(root.join("old.txt"), "original\n").unwrap();
    std::fs::write(root.join("other.txt"), "before\n").unwrap();
    run(&["add", "-A"]);
    run(&["commit", "-q", "-m", "initial"]);
    run(&["mv", "old.txt", "new.txt"]);
    std::fs::write(root.join("other.txt"), "after\n").unwrap();
    run(&["add", "other.txt"]);

    let repo = RepoGit::new(cwd, Route::Host, &ProcessSpawner, None, Host::current());
    let service = GitServices::new(&repo, Arc::new(AtomicBool::new(false)));
    let result = service
        .call("wt.unstageFile", &Json::Obj(vec![("filePath".into(), Json::Str("new.txt".into()))]))
        .unwrap();
    assert_eq!(result.get("success"), Some(&Json::Bool(true)), "{}", result.stringify());
    assert_eq!(run(&["diff", "--cached", "--name-only"]).trim(), "other.txt");
    let status = run(&["status", "--porcelain"]);
    for expected in [" D old.txt", "?? new.txt", "M  other.txt"] {
        assert!(status.lines().any(|line| line == expected), "{status}");
    }
}

#[test]
fn discard_all_removes_three_mixed_staged_and_untracked_files() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let cwd = root.to_str().unwrap();
    let run = |args: &[&str]| {
        git(cwd, &args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>(), false)
    };
    run(&["init", "-q"]);
    run(&["config", "user.name", "Test"]);
    run(&["config", "user.email", "test@example.com"]);
    std::fs::write(root.join("tracked.txt"), "tracked\n").unwrap();
    run(&["add", "tracked.txt"]);
    run(&["commit", "-q", "-m", "initial"]);
    std::fs::write(root.join("one.txt"), "one\n").unwrap();
    std::fs::write(root.join("two.txt"), "two\n").unwrap();
    std::fs::write(root.join("three.txt"), "three\n").unwrap();
    run(&["add", "one.txt"]);

    let repo = RepoGit::new(cwd, Route::Host, &ProcessSpawner, None, Host::current());
    let service = GitServices::new(&repo, Arc::new(AtomicBool::new(false)));
    let result = service.call("wt.discardAll", &Json::Obj(vec![])).unwrap();
    assert_eq!(result.get("success"), Some(&Json::Bool(true)), "{}", result.stringify());
    assert_eq!(run(&["status", "--porcelain"]), "");
    for file in ["one.txt", "two.txt", "three.txt"] {
        assert!(!root.join(file).exists());
    }
}

#[test]
fn discard_all_keeps_staged_additions_and_deletions_working() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let cwd = root.to_str().unwrap();
    let run = |args: &[&str]| {
        git(cwd, &args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>(), false)
    };
    run(&["init", "-q"]);
    run(&["config", "user.name", "Test"]);
    run(&["config", "user.email", "test@example.com"]);
    std::fs::write(root.join("deleted"), "original\n").unwrap();
    run(&["add", "--", "deleted"]);
    run(&["commit", "-q", "-m", "initial"]);
    run(&["rm", "deleted"]);
    std::fs::write(root.join("added"), "new\n").unwrap();
    run(&["add", "--", "added"]);
    let repo = RepoGit::new(cwd, Route::Host, &ProcessSpawner, None, Host::current());
    let service = GitServices::new(&repo, Arc::new(AtomicBool::new(false)));
    let result = service.call("wt.discardAll", &Json::Obj(vec![])).unwrap();
    assert_eq!(result.get("success"), Some(&Json::Bool(true)), "{}", result.stringify());
    assert_eq!(run(&["status", "--porcelain"]), "");
    assert_eq!(std::fs::read_to_string(root.join("deleted")).unwrap(), "original\n");
    assert!(!root.join("added").exists());
}

#[test]
fn discard_all_reports_changes_that_remain() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("source");
    let root = dir.path().join("root");
    std::fs::create_dir(&source).unwrap();
    std::fs::create_dir(&root).unwrap();
    let source = source.canonicalize().unwrap();
    let root = root.canonicalize().unwrap();
    let run = |cwd: &Path, args: &[&str]| {
        git(
            cwd.to_str().unwrap(),
            &args.iter().map(|arg| (*arg).to_owned()).collect::<Vec<_>>(),
            false,
        )
    };
    for path in [&source, &root] {
        run(path, &["init", "-q"]);
        run(path, &["config", "user.name", "Test"]);
        run(path, &["config", "user.email", "test@example.com"]);
    }
    std::fs::write(source.join("file"), "original\n").unwrap();
    run(&source, &["add", "file"]);
    run(&source, &["commit", "-q", "-m", "initial"]);
    run(
        &root,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            source.to_str().unwrap(),
            "module",
        ],
    );
    run(&root, &["commit", "-q", "-m", "add submodule"]);
    std::fs::write(root.join("module/file"), "edited\n").unwrap();
    let repo =
        RepoGit::new(root.to_str().unwrap(), Route::Host, &ProcessSpawner, None, Host::current());
    let service = GitServices::new(&repo, Arc::new(AtomicBool::new(false)));
    let result = service.call("wt.discardAll", &Json::Obj(vec![])).unwrap();
    assert_eq!(result.get("success"), Some(&Json::Bool(false)), "{}", result.stringify());
    assert!(
        result.stringify().contains("Changes remain after discard all"),
        "{}",
        result.stringify()
    );
    assert_eq!(std::fs::read_to_string(root.join("module/file")).unwrap(), "edited\n");
}

fn replace_all(text: &str, open: &str, f: impl Fn(&str) -> String) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find(open) {
        out.push_str(&rest[..start]);
        let after = &rest[start + open.len()..];
        let end = after.find("}}").unwrap();
        out.push_str(&f(&after[..end]));
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    out
}

fn substitute(value: &Json, roots: &Roots, repo: &str) -> Json {
    match value {
        Json::Str(text) => {
            let cwd = roots.get(repo).to_owned();
            let text = replace_all(text, "{{path:", |name| roots.get(name).to_owned());
            let text = replace_all(&text, "{{diff:", |range| {
                git(&cwd, &["diff".into(), "--no-color".into(), range.into()], false)
            });
            Json::Str(text)
        }
        Json::Arr(items) => Json::Arr(items.iter().map(|v| substitute(v, roots, repo)).collect()),
        Json::Obj(entries) => Json::Obj(
            entries.iter().map(|(k, v)| (k.clone(), substitute(v, roots, repo))).collect(),
        ),
        other => other.clone(),
    }
}

/// The same normalisation `generate-golden.cjs` applied.
fn normalize(value: &Json, roots: &Roots, key: &str, loose: bool) -> Json {
    match value {
        Json::Str(text) => {
            let mut text = text.clone();
            for (name, root) in &roots.names {
                for spelling in [root.clone(), root.replace('\\', "/")] {
                    text = text.replace(&spelling, &format!("<{name}>"));
                }
            }
            if matches!(key, "filePath" | "originalPath" | "repositoryRoot") {
                text = text.replace('\\', "/");
            }
            if matches!(key, "error" | "throws" | "message" | "errors" | "logs") {
                text = text.split('\n').next().unwrap_or("").replace('\\', "/");
                if loose {
                    if let Some(index) = text.find(" failed: ") {
                        text.truncate(index + " failed: ".len());
                    }
                }
            }
            Json::Str(text)
        }
        Json::Arr(items) => {
            Json::Arr(items.iter().map(|v| normalize(v, roots, key, loose)).collect())
        }
        Json::Obj(entries) => Json::Obj(
            entries.iter().map(|(k, v)| (k.clone(), normalize(v, roots, k, loose))).collect(),
        ),
        other => other.clone(),
    }
}

/// The wrapper's reshaping: `[path, content]` pairs to a map, and the
/// default branch's name.
fn as_callers_see_it(op: &str, result: Json) -> Json {
    match (op, result) {
        ("range.getDefaultRemoteBranch", Json::Obj(entries)) => {
            entries.into_iter().find(|(k, _)| k == "name").unwrap().1
        }
        (_, Json::Obj(entries)) if op.starts_with("patch.") => Json::Obj(
            entries
                .into_iter()
                .map(|(k, v)| match (k.as_str(), v) {
                    ("contentByPath", Json::Arr(pairs)) => (
                        k,
                        Json::Obj(
                            pairs
                                .into_iter()
                                .map(|pair| match pair {
                                    Json::Arr(mut kv) => {
                                        let content = kv.pop().unwrap();
                                        (kv[0].as_str().unwrap().to_owned(), content)
                                    }
                                    _ => unreachable!(),
                                })
                                .collect(),
                        ),
                    ),
                    (_, v) => (k, v),
                })
                .collect(),
        ),
        (_, other) => other,
    }
}

fn make_roots(base: &Path) -> Roots {
    let mut names: Vec<(String, String)> = ["work", "origin", "empty", "plain"]
        .iter()
        .map(|name| {
            let dir = base.join(name);
            std::fs::create_dir(&dir).unwrap();
            ((*name).to_owned(), dir.to_string_lossy().into_owned())
        })
        .collect();
    names.push(("missing".into(), base.join("missing").to_string_lossy().into_owned()));
    Roots { names }
}

#[test]
fn git_services_match_the_typescript() {
    let golden = golden();
    let temp = tempfile::tempdir().unwrap();
    let base: PathBuf =
        if cfg!(windows) { temp.path().to_path_buf() } else { temp.path().canonicalize().unwrap() };
    let global_config = base.join("gitconfig");
    std::fs::write(&global_config, "").unwrap();
    let Some(Json::Obj(env)) = golden.get("env") else { panic!("env") };
    for (key, value) in env {
        std::env::set_var(key, value.as_str().unwrap());
    }
    std::env::set_var("GIT_CONFIG_GLOBAL", &global_config);
    let roots = make_roots(&base);

    let version = git(roots.get("work"), &["--version".into()], false).trim().to_owned();
    let loose = golden.get("gitVersion").and_then(Json::as_str) != Some(version.as_str());

    let mut checked = 0;
    for step in golden.get("steps").unwrap().as_array().unwrap() {
        let repo = step.get("repo").and_then(Json::as_str).unwrap_or("work");
        let at = |rel: &str| Path::new(roots.get(repo)).join(rel);
        if let Some(Json::Arr(args)) = step.get("git") {
            let args: Vec<String> = match substitute(&Json::Arr(args.clone()), &roots, repo) {
                Json::Arr(items) => items.iter().map(|a| a.as_str().unwrap().to_owned()).collect(),
                _ => unreachable!(),
            };
            let allow_fail = matches!(step.get("allowFail"), Some(Json::Bool(true)));
            git(roots.get(repo), &args, allow_fail);
            continue;
        }
        if let Some(file) = step.get("write").and_then(Json::as_str) {
            let content = step.get("content").and_then(Json::as_str).unwrap();
            std::fs::create_dir_all(at(file).parent().unwrap()).unwrap();
            std::fs::write(at(file), content).unwrap();
            continue;
        }
        if let Some(dir) = step.get("mkdir").and_then(Json::as_str) {
            std::fs::create_dir_all(at(dir)).unwrap();
            continue;
        }
        if let Some(dir) = step.get("rm").and_then(Json::as_str) {
            std::fs::remove_dir_all(at(dir)).unwrap();
            continue;
        }
        let op = step.get("op").and_then(Json::as_str).unwrap();
        let input = substitute(step.get("input").unwrap_or(&Json::Obj(Vec::new())), &roots, repo);
        let repo_git =
            RepoGit::new(roots.get(repo), Route::Host, &ProcessSpawner, None, Host::current());
        let services = GitServices::new(&repo_git, Arc::new(AtomicBool::new(false)));
        let envelope = Json::parse(&call_json(&services, op, &input.stringify())).unwrap();
        let logs = Json::Arr(
            envelope
                .get("logs")
                .unwrap()
                .as_array()
                .unwrap()
                .iter()
                .map(|line| {
                    let mut entry =
                        vec![s("error"), s("Git"), line.get("message").unwrap().clone()];
                    entry.extend(line.get("error").cloned());
                    Json::Arr(entry)
                })
                .collect(),
        );
        let mut actual = match envelope.get("result") {
            Some(result) => vec![(
                "ok".to_owned(),
                normalize(&as_callers_see_it(op, result.clone()), &roots, "", loose),
            )],
            None => vec![(
                "throws".to_owned(),
                normalize(envelope.get("error").unwrap(), &roots, "error", loose),
            )],
        };
        actual.push(("logs".into(), normalize(&logs, &roots, "message", loose)));
        let actual = Json::Obj(actual);
        let expected = normalize(step.get("expected").unwrap(), &roots, "", loose);
        assert_eq!(
            actual.stringify(),
            expected.stringify(),
            "step {checked}: {op} {}",
            input.stringify()
        );
        checked += 1;
    }
    assert_eq!(checked, 145);
}

fn s(text: &str) -> Json {
    Json::Str(text.to_owned())
}

// ─────────────────────────────────────────────────────────────────────────────
// WSL routing, against a recording spawner (the distro does not exist here).
// ─────────────────────────────────────────────────────────────────────────────

mod wsl {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    use coc_base::workspace::{ExecutionContext, Host};
    use coc_native_core::forge_git::repo::RepoGit;
    use coc_native_core::forge_git::services::{call_json, GitServices};
    use coc_native_core::forge_git::transport::{Invocation, Route, Spawner};
    use coc_native_core::git::{GitError, GitErrorKind};
    use coc_native_core::transcripts::json::Json;

    const REPO: &str = r"\\wsl$\Ubuntu\home\tester\repo";

    /// Answers by the git subcommand-ish argument it finds in the argv.
    struct Recorder {
        answer: fn(&[String]) -> Result<String, String>,
        calls: Mutex<Vec<Invocation>>,
    }

    impl Spawner for Recorder {
        fn run(&self, invocation: &Invocation) -> Result<String, GitError> {
            self.calls.lock().unwrap().push(invocation.clone());
            (self.answer)(&invocation.argv).map_err(|stderr| {
                GitError::from_parts(GitErrorKind::Exit(Some(1)), &invocation.error_args, stderr)
            })
        }
    }

    fn route(distro: Option<&str>) -> Route {
        Route::from_context(
            ExecutionContext::Wsl {
                linux_working_directory: "/home/tester/repo".into(),
                distro: distro.map(Into::into),
                original_working_directory: REPO.into(),
            },
            Some(r"C:\Windows"),
        )
    }

    fn call(recorder: &Recorder, distro: Option<&str>, op: &str, input: &str) -> Json {
        let host = Host { win32: true, default_distro: distro.map(Into::into) };
        let repo = RepoGit::new(REPO, route(distro), recorder, None, host);
        let services = GitServices::new(&repo, Arc::new(AtomicBool::new(false)));
        Json::parse(&call_json(&services, op, input)).unwrap()
    }

    const PATCH: &str = "diff --git a/b.txt b/b.txt\nindex 1..2 100644\n--- a/b.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-x\n+y\ndiff --git a/a.txt b/a.txt\nindex 1..2 100644\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1,2 @@\n-x\n+y\n+z";

    #[test]
    fn runs_a_working_tree_patch_through_the_distro_and_sorts_its_files() {
        for distro in [Some("Ubuntu"), None] {
            let recorder = Recorder {
                answer: |argv| {
                    Ok(if argv.iter().any(|a| a == "--cached") {
                        String::new()
                    } else {
                        PATCH.into()
                    })
                },
                calls: Mutex::new(Vec::new()),
            };
            let answer = call(
                &recorder,
                distro,
                "patch.loadWorkingTreePatch",
                r#"{"scope":"all","options":{"maxLines":3}}"#,
            );
            let result = answer.get("result").unwrap();
            let files: Vec<&str> = result
                .get("files")
                .unwrap()
                .as_array()
                .unwrap()
                .iter()
                .map(|f| f.get("path").unwrap().as_str().unwrap())
                .collect();
            assert_eq!(files, ["a.txt", "b.txt"]);
            assert_eq!(
                result.get("summary").unwrap().stringify(),
                r#"{"filesChanged":2,"additions":3,"deletions":2}"#
            );
            assert_eq!(result.get("content").unwrap().get("truncated"), Some(&Json::Bool(true)));
            let calls = recorder.calls.lock().unwrap();
            assert_eq!(calls.len(), 2);
            for call in calls.iter() {
                assert!(call.program.ends_with("wsl.exe"), "{}", call.program);
                assert!(call.argv.contains(&"/home/tester/repo".to_owned()));
                assert!(call.argv.contains(&"--no-color".to_owned()));
            }
        }
    }

    #[test]
    fn reads_status_and_stages_with_translated_paths() {
        let recorder = Recorder {
            answer: |argv| {
                Ok(if argv.iter().any(|a| a == "status") {
                    " M a.txt\0?? new.txt\0".into()
                } else {
                    String::new()
                })
            },
            calls: Mutex::new(Vec::new()),
        };
        let answer = call(&recorder, Some("Ubuntu"), "wt.getAllChanges", "{}");
        let rows = answer.get("result").unwrap().as_array().unwrap().to_vec();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].get("stage").unwrap().as_str(), Some("unstaged"));
        assert_eq!(rows[1].get("status").unwrap().as_str(), Some("untracked"));
        // `path.basename` of a UNC path: only Windows splits on `\`.
        let name = if cfg!(windows) { "repo" } else { REPO };
        assert_eq!(rows[0].get("repositoryName").unwrap().as_str(), Some(name));
        let file = rows[0].get("filePath").unwrap().as_str().unwrap().to_owned();
        let input = Json::Obj(vec![("filePath".into(), Json::Str(file))]).stringify();
        let staged = call(&recorder, Some("Ubuntu"), "wt.stageFile", &input);
        assert_eq!(staged.get("result").unwrap().stringify(), r#"{"success":true}"#);
        let calls = recorder.calls.lock().unwrap();
        let add = calls.last().unwrap();
        assert!(
            add.argv.ends_with(&["add".into(), "--".into(), "/home/tester/repo/a.txt".into()]),
            "{:?}",
            add.argv
        );
    }

    #[test]
    fn reads_commit_files_from_three_distro_commands() {
        let recorder = Recorder {
            answer: |argv| {
                Ok(if argv.iter().any(|a| a == "--name-status") {
                    "M\0a.txt\0".into()
                } else if argv.iter().any(|a| a == "--numstat") {
                    "2\t1\ta.txt\0".into()
                } else {
                    "abc def".into()
                })
            },
            calls: Mutex::new(Vec::new()),
        };
        let answer =
            call(&recorder, Some("Ubuntu"), "patch.loadCommitMetadata", r#"{"commit":"HEAD"}"#);
        assert_eq!(
            answer.get("result").unwrap().stringify(),
            r#"{"parentHash":"abc","files":[{"path":"a.txt","status":"modified","additions":2,"deletions":1}]}"#
        );
        assert_eq!(recorder.calls.lock().unwrap().len(), 3);
    }

    #[test]
    fn a_cancelled_range_read_rejects_without_logging() {
        let recorder = Recorder { answer: |_| Ok(String::new()), calls: Mutex::new(Vec::new()) };
        let host = Host { win32: true, default_distro: None };
        let repo = RepoGit::new(REPO, route(Some("Ubuntu")), &recorder, None, host);
        let flag = Arc::new(AtomicBool::new(false));
        flag.store(true, Ordering::Release);
        let services = GitServices::new(&repo, flag);
        let answer = Json::parse(&call_json(
            &services,
            "range.getRangeDiff",
            r#"{"baseRef":"main","headRef":"HEAD"}"#,
        ))
        .unwrap();
        assert!(answer.get("error").is_some());
        assert_eq!(answer.get("logs").unwrap().stringify(), "[]");
        assert!(recorder.calls.lock().unwrap().is_empty());
    }
}
