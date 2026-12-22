//! Replays `fixtures/forge_git_repo/golden.json` — what forge's TypeScript
//! `execGitAsync`, `readGitBlob`, remote lookups, `loadGitHistory`, worktree
//! helpers, `pullRequestGit` and `GitOpsStore` answered over a scripted
//! sequence of real repositories — against `forge_git::{repo, pull_request,
//! ops_store}` on the host route, plus recording-spawner tests for the WSL
//! route. Git's own error words are compared exactly only when this machine
//! runs the git version the golden was recorded with; otherwise up to
//! `failed:`.

use std::path::{Path, PathBuf};
use std::process::Command;

use coc_base::workspace::Host;
use coc_native_core::forge_git::ops_store::GitOpsStore;
use coc_native_core::forge_git::pull_request::PullRequestGit;
use coc_native_core::forge_git::repo::{
    submodule_update_args, worktree_add_args, worktree_remove_args, ExecOptions, RepoGit,
};
use coc_native_core::forge_git::transport::{ProcessSpawner, Route};
use coc_native_core::git::log::Commit;
use coc_native_core::git::GitErrorKind;
use coc_native_core::transcripts::json::Json;

fn golden() -> Json {
    Json::parse(include_str!("fixtures/forge_git_repo/golden.json")).unwrap()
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

fn substitute(value: &Json, roots: &Roots, cwd: &str) -> Json {
    match value {
        Json::Str(text) => {
            let text = replace_all(text, "{{path:", |name| roots.get(name).to_owned());
            let rev =
                |rev: &str| git(cwd, &["rev-parse".into(), rev.into()], false).trim().to_owned();
            let text = replace_all(&text, "{{rev:", rev);
            let text = replace_all(&text, "{{blob:", rev);
            Json::Str(text)
        }
        Json::Arr(items) => Json::Arr(items.iter().map(|v| substitute(v, roots, cwd)).collect()),
        Json::Obj(entries) => {
            Json::Obj(entries.iter().map(|(k, v)| (k.clone(), substitute(v, roots, cwd))).collect())
        }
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
            if key == "error" || key == "throws" {
                text = text.split('\n').next().unwrap_or("").replace('\\', "/");
                if loose {
                    if let Some(index) = text.find(" failed: ") {
                        text.truncate(index + " failed: ".len());
                    }
                }
            }
            if key == "relativeDate" {
                text = "<date>".into();
            }
            if key == "date" && text.ends_with("+00:00") {
                text = format!("{}Z", &text[..text.len() - "+00:00".len()]);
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

fn s(text: impl Into<String>) -> Json {
    Json::Str(text.into())
}

fn obj(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

fn commit_json(commit: Commit) -> Json {
    let mut entries = vec![
        ("hash", s(commit.hash)),
        ("shortHash", s(commit.short_hash)),
        ("subject", s(commit.subject)),
        ("body", s(commit.body)),
        ("authorName", s(commit.author_name)),
        ("authorEmail", s(commit.author_email)),
        ("date", s(commit.date)),
        ("relativeDate", s(commit.relative_date)),
        ("parentHashes", s(commit.parent_hashes)),
        ("refs", Json::Arr(commit.refs.into_iter().map(Json::Str).collect())),
    ];
    if let Some(ahead) = commit.is_ahead_of_remote {
        entries.push(("isAheadOfRemote", Json::Bool(ahead)));
    }
    obj(entries)
}

/// `toUint32` in the wrapper.
fn uint32(value: Option<&Json>, fallback: u64) -> u64 {
    match value {
        Some(Json::Num(n)) if n.is_finite() && *n >= 0.0 => n.floor().min(4_294_967_295.0) as u64,
        _ => fallback,
    }
}

fn str_of(value: Option<&Json>) -> String {
    value.and_then(Json::as_str).unwrap_or_default().to_owned()
}

/// Positional `args` of a `pullRequestGit` call, by the names `call` takes.
fn pr_input(op: &str, args: &[Json]) -> Json {
    let names: &[&str] = match op {
        "commitsInRange" => &["range"],
        "resolveCommit" | "refExists" => &["ref"],
        "orderCommits" => &["shas"],
        "fetchBranch" | "rebase" => &["base"],
        "shortSha" | "commitSubject" | "cherryPick" => &["sha"],
        "addWorktree" => &["branch", "filePath", "base"],
        "removeWorktree" => &["filePath"],
        "deleteBranch" | "pushBranch" | "remoteBranchSha" => &["branch"],
        "pickCommitsInMemory" => &["base", "commits"],
        "createBranch" => &["branch", "sha"],
        _ => &[],
    };
    Json::Obj(names.iter().zip(args).map(|(n, v)| ((*n).to_owned(), v.clone())).collect())
}

type Answer = Result<Json, String>;

fn ops_call(store: &GitOpsStore, op: &str, args: &[Json], input: &Json) -> Answer {
    let mut warnings = Vec::new();
    let arg = |i: usize| str_of(args.get(i));
    let op_filter = |i: usize| args.get(i).and_then(Json::as_str).filter(|o| !o.is_empty());
    let none = |v: Option<Json>| v.unwrap_or(Json::Null);
    match op {
        "create" => store.create(args[0].clone(), &mut warnings),
        "update" => {
            let set = match &args[2] {
                Json::Obj(entries) => entries.clone(),
                _ => Vec::new(),
            };
            let unset: Vec<String> = input
                .get("undefinedKeys")
                .and_then(Json::as_array)
                .map(|keys| keys.iter().filter_map(Json::as_str).map(str::to_owned).collect())
                .unwrap_or_default();
            store.update(&arg(0), &arg(1), &set, &unset, &mut warnings).map(none)
        }
        "getById" => Ok(none(store.get_by_id(&arg(0), &arg(1)))),
        "getLatest" => Ok(none(store.get_latest(&arg(0), op_filter(1)))),
        "getRunning" => Ok(Json::Arr(store.get_running(&arg(0), op_filter(1)))),
        "markStaleRunningJobs" => {
            store.mark_stale_running_jobs("2030-01-01T00:00:00.000Z", &mut warnings).map(Json::Num)
        }
        other => panic!("unknown ops op {other}"),
    }
}

fn call(op: &str, cwd: &str, roots: &Roots, input: &Json) -> Answer {
    let repo =
        RepoGit::new(cwd, Route::Host, &ProcessSpawner, None, Host::default(), 1_700_000_000);
    let args: Vec<Json> =
        input.get("args").and_then(Json::as_array).map(<[Json]>::to_vec).unwrap_or_default();
    let err = |e: coc_native_core::forge_git::repo::RepoGitError| e.to_string();
    if let Some(name) = op.strip_prefix("pr.") {
        return PullRequestGit::new(&repo, Vec::new())
            .call(name, &pr_input(name, &args))
            .map_err(err);
    }
    if let Some(name) = op.strip_prefix("ops.") {
        let store = GitOpsStore::new(roots.get("data"), 3);
        return ops_call(&store, name, &args, input);
    }
    match op {
        "exec" => {
            let options = input.get("options");
            let field = |key: &str| options.and_then(|o| o.get(key));
            let env = match field("env") {
                Some(Json::Obj(entries)) => entries
                    .iter()
                    .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned()))
                    .collect(),
                _ => Vec::new(),
            };
            let exec = ExecOptions {
                timeout_ms: uint32(field("timeout"), 30_000),
                max_buffer: Some(uint32(field("maxBuffer"), 50 * 1024 * 1024) as usize),
                cwd: field("cwd").and_then(Json::as_str).map(str::to_owned),
                env,
                ..ExecOptions::exec()
            };
            let args: Vec<String> = args.iter().map(|a| a.as_str().unwrap().to_owned()).collect();
            repo.exec(&args, &exec).map(Json::Str).map_err(err)
        }
        "readBlob" => {
            let max = uint32(input.get("maxBytes"), 0) as usize;
            let timeout = uint32(input.get("timeout"), 30_000);
            match repo.read_blob(&str_of(input.get("sha")), max, timeout) {
                Ok(bytes) => Ok(s(String::from_utf8_lossy(&bytes))),
                Err(e) if e.kind == GitErrorKind::BlobTooLarge => {
                    Err(format!("Git blob exceeds {max} bytes"))
                }
                Err(e) => Err(e.to_string()),
            }
        }
        "getRemoteUrl" => {
            let remote = input.get("remote").and_then(Json::as_str).unwrap_or("origin");
            Ok(repo.remote_url(remote).map(Json::Str).unwrap_or(Json::Null))
        }
        "detectRemoteUrl" => Ok(repo.detect_remote_url().map(Json::Str).unwrap_or(Json::Null)),
        "loadGitHistory" => {
            let options = input.get("options").unwrap();
            let truthy = |v: Option<&Json>| matches!(v, Some(Json::Bool(true)));
            repo.history(
                uint32(options.get("maxCount"), 0) as u32,
                uint32(options.get("skip"), 0) as u32,
                options.get("search").and_then(Json::as_str),
                truthy(options.get("includeDetails")),
                input.get("rev").and_then(Json::as_str),
                truthy(input.get("fixedSearch")),
            )
            .map(|commits| Json::Arr(commits.into_iter().map(commit_json).collect()))
            .map_err(err)
        }
        "worktreeExecutionPath" => repo.execution_path(&str_of(input.get("path"))).map(Json::Str),
        "addWorktree" | "removeWorktree" => {
            let target = repo.execution_path(&str_of(input.get("path")))?;
            let args = if op == "addWorktree" {
                let branch = input.get("branch").and_then(Json::as_str);
                worktree_add_args(&target, &str_of(input.get("base")), branch)
            } else {
                worktree_remove_args(&target, matches!(input.get("force"), Some(Json::Bool(true))))
            };
            let options = ExecOptions { timeout_ms: 600_000, ..ExecOptions::exec() };
            repo.exec(&args, &options).map(|_| Json::Null).map_err(err)
        }
        "updateSubmodules" => Ok(match submodule_update_args(cwd) {
            None => obj(vec![("ran", Json::Bool(false))]),
            Some(args) => {
                let options = ExecOptions { timeout_ms: 300_000, ..ExecOptions::exec() };
                match repo.exec(&args, &options) {
                    Ok(_) => obj(vec![("ran", Json::Bool(true))]),
                    Err(e) => obj(vec![("ran", Json::Bool(true)), ("error", s(e.to_string()))]),
                }
            }
        }),
        "opsFile" => {
            let file = Path::new(roots.get("data"))
                .join("repos")
                .join(str_of(input.get("workspace")))
                .join("git-ops.json");
            let text = std::fs::read_to_string(file).map_err(|e| e.to_string())?;
            let stamp = regex::Regex::new(r#""finishedAt": "[^"]*""#).unwrap();
            Ok(s(stamp.replace_all(&text, r#""finishedAt": "<now>""#)))
        }
        other => panic!("unknown op {other}"),
    }
}

#[test]
fn forge_git_repo_matches_the_typescript() {
    let golden = golden();
    let temp = tempfile::tempdir().unwrap();
    // Canonical, so Windows 8.3 short names (RUNNER~1) read as git prints
    // them; without the verbatim `\\?\` prefix git never prints.
    let canonical = temp.path().canonicalize().unwrap().to_string_lossy().into_owned();
    let base = PathBuf::from(canonical.strip_prefix(r"\\?\").unwrap_or(&canonical));
    let global_config = base.join("gitconfig");
    std::fs::write(&global_config, golden.get("globalConfig").and_then(Json::as_str).unwrap())
        .unwrap();
    let Some(Json::Obj(env)) = golden.get("env") else { panic!("env") };
    for (key, value) in env {
        std::env::set_var(key, value.as_str().unwrap());
    }
    std::env::set_var("GIT_CONFIG_GLOBAL", &global_config);
    let names = golden
        .get("roots")
        .and_then(Json::as_array)
        .unwrap()
        .iter()
        .map(|name| {
            let name = name.as_str().unwrap();
            let dir = base.join(name);
            std::fs::create_dir(&dir).unwrap();
            (name.to_owned(), dir.to_string_lossy().into_owned())
        })
        .collect();
    let roots = Roots { names };

    let version = git(roots.get("work"), &["--version".into()], false).trim().to_owned();
    let loose = golden.get("gitVersion").and_then(Json::as_str) != Some(version.as_str());
    // `merge-tree --write-tree --merge-base` needs git 2.40; older git
    // answers every in-memory pick `unsupported` (callers fall back).
    let picks_in_memory = coc_native_core::forge_git::parse_git_version(&version)
        .is_some_and(|[major, minor]| major > 2.0 || (major == 2.0 && minor >= 40.0));

    let mut checked = 0;
    for step in golden.get("steps").unwrap().as_array().unwrap() {
        let repo = step.get("repo").and_then(Json::as_str).unwrap_or("work");
        let cwd = match step.get("sub").and_then(Json::as_str) {
            Some(sub) => Path::new(roots.get(repo)).join(sub).to_string_lossy().into_owned(),
            None => roots.get(repo).to_owned(),
        };
        if let Some(Json::Arr(args)) = step.get("git") {
            let args: Vec<String> = match substitute(&Json::Arr(args.clone()), &roots, &cwd) {
                Json::Arr(items) => items.iter().map(|a| a.as_str().unwrap().to_owned()).collect(),
                _ => unreachable!(),
            };
            git(&cwd, &args, matches!(step.get("allowFail"), Some(Json::Bool(true))));
            continue;
        }
        if let Some(file) = step.get("write").and_then(Json::as_str) {
            let content = substitute(step.get("content").unwrap(), &roots, &cwd);
            let path = Path::new(&cwd).join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, content.as_str().unwrap()).unwrap();
            continue;
        }
        let op = step.get("op").and_then(Json::as_str).unwrap();
        let expected = if op == "pr.pickCommitsInMemory" && !picks_in_memory {
            obj(vec![("ok", obj(vec![("kind", Json::Str("unsupported".into()))]))])
        } else {
            normalize(step.get("expected").unwrap(), &roots, "", loose)
        };
        // Option validation is the wrapper's (`RangeError`), replayed by the
        // boundary test.
        if let Some(Json::Str(text)) = expected.get("throws") {
            if text.ends_with("must be an unsigned 32-bit integer") {
                continue;
            }
        }
        let input = substitute(step.get("input").unwrap_or(&Json::Obj(Vec::new())), &roots, &cwd);
        let actual = match call(op, &cwd, &roots, &input) {
            Ok(result) => obj(vec![("ok", normalize(&result, &roots, "", loose))]),
            Err(error) => obj(vec![("throws", normalize(&s(error), &roots, "error", loose))]),
        };
        assert_eq!(
            actual.stringify(),
            expected.stringify(),
            "step {checked}: {op} {}",
            input.stringify()
        );
        checked += 1;
    }
    assert!(checked > 100, "only {checked} steps replayed");
}

mod wsl {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    use coc_base::workspace::{ExecutionContext, Host};
    use coc_native_core::forge_git::pull_request::{InMemoryPick, PullRequestGit};
    use coc_native_core::forge_git::repo::{ExecOptions, RepoGit, HOST_SIGNAL_UNSUPPORTED};
    use coc_native_core::forge_git::transport::{Invocation, ProcessSpawner, Route, Spawner};
    use coc_native_core::git::range::BaseMode;
    use coc_native_core::git::{GitError, GitErrorKind};

    const REPO: &str = r"\\wsl$\Ubuntu\home\tester\repo";
    const WSL_EXE: &str = r"C:\Windows\System32\wsl.exe";

    struct Recorder {
        answers: Mutex<Vec<Result<String, String>>>,
        calls: Mutex<Vec<Invocation>>,
    }

    impl Recorder {
        fn new(answers: Vec<Result<&str, &str>>) -> Self {
            Recorder {
                answers: Mutex::new(
                    answers
                        .into_iter()
                        .rev()
                        .map(|a| a.map(str::to_owned).map_err(str::to_owned))
                        .collect(),
                ),
                calls: Mutex::new(Vec::new()),
            }
        }

        fn call(&self, index: usize) -> Invocation {
            self.calls.lock().unwrap()[index].clone()
        }

        fn count(&self) -> usize {
            self.calls.lock().unwrap().len()
        }
    }

    impl Spawner for Recorder {
        fn run(&self, invocation: &Invocation) -> Result<String, GitError> {
            self.calls.lock().unwrap().push(invocation.clone());
            match self.answers.lock().unwrap().pop().unwrap_or(Ok(String::new())) {
                Ok(stdout) => Ok(stdout),
                Err(stderr) if stderr == "<timeout>" => {
                    Err(GitError::from_parts(GitErrorKind::Timeout, &invocation.error_args, ""))
                }
                Err(stderr) => Err(GitError::from_parts(
                    GitErrorKind::Exit(Some(1)),
                    &invocation.error_args,
                    stderr,
                )),
            }
        }
    }

    fn context() -> ExecutionContext {
        ExecutionContext::Wsl {
            linux_working_directory: "/home/tester/repo".into(),
            distro: Some("Ubuntu".into()),
            original_working_directory: REPO.into(),
        }
    }

    fn repo(recorder: &Recorder) -> RepoGit<'_> {
        let host = Host { win32: true, default_distro: Some("Ubuntu".into()) };
        RepoGit::new(
            REPO,
            Route::from_context(context(), Some(r"C:\Windows")),
            recorder,
            None,
            host,
            0,
        )
    }

    fn in_distro(rest: &[&str]) -> Vec<String> {
        ["-d", "Ubuntu", "--cd", "/home/tester/repo", "--"]
            .iter()
            .chain(rest)
            .map(|s| (*s).to_owned())
            .collect()
    }

    fn strings(args: &[&str]) -> Vec<String> {
        args.iter().map(|a| (*a).to_owned()).collect()
    }

    #[test]
    fn exec_runs_git_dash_c_in_the_distro_with_env_and_untranslated_args() {
        let recorder = Recorder::new(vec![Ok("abc")]);
        let options = ExecOptions {
            env: vec![("B".into(), "2".into()), ("A".into(), "1".into())],
            cwd: Some(r"C:\work".into()),
            ..ExecOptions::exec()
        };
        let out = repo(&recorder).exec(&strings(&["show", r"C:\x\file.txt"]), &options).unwrap();
        assert_eq!(out, "abc");
        let call = recorder.call(0);
        assert_eq!(call.program, WSL_EXE);
        assert!(call.repo_root.is_none());
        assert_eq!(
            call.argv,
            in_distro(&[
                "env",
                "B=2",
                "A=1",
                "git",
                "-C",
                "/home/tester/repo",
                "show",
                r"C:\x\file.txt"
            ])
        );
        assert_eq!(call.error_args, strings(&["show", r"C:\x\file.txt"]));
        assert_eq!(call.options.max_buffer_bytes, 50 * 1024 * 1024);
        assert_eq!(call.options.timeout_ms, 30_000);
        assert_eq!(call.options.cwd.as_deref(), Some(std::path::Path::new(r"C:\work")));
        assert_eq!(call.options.env, vec![("B".into(), "2".into()), ("A".into(), "1".into())]);
    }

    #[test]
    fn the_working_tree_runner_translates_file_paths_and_keeps_nodes_cap() {
        let recorder = Recorder::new(vec![Err("fatal: nope")]);
        let error = repo(&recorder)
            .exec(
                &strings(&["add", "--", r"\\wsl$\Ubuntu\home\tester\repo\a.txt"]),
                &ExecOptions::working_tree(),
            )
            .unwrap_err();
        assert_eq!(
            error.to_string(),
            r"git add -- \\wsl$\Ubuntu\home\tester\repo\a.txt failed: fatal: nope"
        );
        let call = recorder.call(0);
        assert_eq!(
            call.argv,
            in_distro(&["git", "-C", "/home/tester/repo", "add", "--", "/home/tester/repo/a.txt"])
        );
        assert_eq!(call.options.max_buffer_bytes, 1024 * 1024);
    }

    #[test]
    fn a_signal_is_wsl_only_and_reaches_the_child_as_cancellation() {
        let flag = Arc::new(AtomicBool::new(false));
        let recorder = Recorder::new(vec![Ok("")]);
        let options = ExecOptions { cancellation: Some(flag.clone()), ..ExecOptions::exec() };
        repo(&recorder).exec(&strings(&["fetch"]), &options).unwrap();
        flag.store(true, Ordering::Release);
        assert!(recorder.call(0).options.cancellation[0].load(Ordering::Acquire));

        let host = RepoGit::new("/tmp/x", Route::Host, &ProcessSpawner, None, Host::default(), 0);
        let error = host.exec(&strings(&["fetch"]), &options).unwrap_err();
        assert_eq!(error.to_string(), HOST_SIGNAL_UNSUPPORTED);
    }

    #[test]
    fn a_missing_wsl_exe_fails_like_a_failed_command() {
        let recorder = Recorder::new(vec![]);
        let route = Route::from_context(context(), None);
        let repo = RepoGit::new(REPO, route, &recorder, None, Host::default(), 0);
        let error = repo.exec(&strings(&["status"]), &ExecOptions::exec()).unwrap_err();
        assert_eq!(error.to_string(), "git status failed: ");
        assert_eq!(recorder.count(), 0);
    }

    #[test]
    fn read_blob_names_every_argument_and_reports_a_deadline_as_timed_out() {
        let recorder = Recorder::new(vec![Err("<timeout>")]);
        let error = repo(&recorder).read_blob("abc123", 10, 5).unwrap_err();
        assert_eq!(
            error.to_string(),
            "git -C /home/tester/repo cat-file blob abc123 failed: timed out"
        );
        let call = recorder.call(0);
        assert_eq!(
            call.argv,
            in_distro(&["git", "-C", "/home/tester/repo", "cat-file", "blob", "abc123"])
        );
        assert_eq!(call.options.max_buffer_bytes, 10);
        assert_eq!(call.options.timeout_ms, 5);
    }

    #[test]
    fn status_entries_parse_the_distros_porcelain() {
        let recorder = Recorder::new(vec![Ok(" M a.txt\0?? b c.txt\0")]);
        let entries = repo(&recorder).status_entries().unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].path, "a.txt");
        assert_eq!(entries[1].path, "b c.txt");
        let call = recorder.call(0);
        assert_eq!(
            call.argv,
            in_distro(&[
                "git",
                "-C",
                "/home/tester/repo",
                "status",
                "--porcelain",
                "-z",
                "--untracked-files=all"
            ])
        );
        assert_eq!(call.options.timeout_ms, 15_000);
    }

    #[test]
    fn detect_remote_url_falls_back_only_when_origin_fails() {
        let recorder = Recorder::new(vec![Ok("")]);
        assert_eq!(repo(&recorder).detect_remote_url(), None);
        assert_eq!(recorder.count(), 1);

        let recorder =
            Recorder::new(vec![Err("no origin"), Ok("\nupstream\nfork\n"), Ok("https://x/y.git")]);
        assert_eq!(repo(&recorder).detect_remote_url().as_deref(), Some("https://x/y.git"));
        assert_eq!(recorder.call(2).error_args, strings(&["remote", "get-url", "upstream"]));

        let recorder = Recorder::new(vec![Err("no origin"), Err("not a repo")]);
        assert_eq!(repo(&recorder).detect_remote_url(), None);
        let recorder = Recorder::new(vec![Ok("git@host:a/b.git")]);
        assert_eq!(repo(&recorder).remote_url("origin").as_deref(), Some("git@host:a/b.git"));
    }

    #[test]
    fn the_default_branch_asks_the_five_questions_in_order() {
        let recorder = Recorder::new(vec![Err("x"), Err("x"), Ok("refs/remotes/origin/trunk")]);
        let found = repo(&recorder).default_branch().unwrap().unwrap();
        assert_eq!((found.name.as_str(), found.from_remote), ("origin/trunk", true));

        let recorder = Recorder::new(vec![Err("x"), Err("x"), Err("x"), Err("x"), Ok("abc")]);
        let found = repo(&recorder).default_branch().unwrap().unwrap();
        assert_eq!((found.name.as_str(), found.from_remote), ("master", false));
        let asked: Vec<Vec<String>> = (0..5).map(|i| recorder.call(i).error_args).collect();
        assert_eq!(
            asked,
            vec![
                strings(&["rev-parse", "--verify", "origin/main"]),
                strings(&["rev-parse", "--verify", "origin/master"]),
                strings(&["symbolic-ref", "refs/remotes/origin/HEAD"]),
                strings(&["rev-parse", "--verify", "main"]),
                strings(&["rev-parse", "--verify", "master"]),
            ]
        );
        let recorder = Recorder::new(vec![Err("x"); 5]);
        assert_eq!(repo(&recorder).default_branch().unwrap(), None);
    }

    #[test]
    fn range_reads_go_through_the_cli() {
        let recorder = Recorder::new(vec![Ok("feature")]);
        assert_eq!(repo(&recorder).current_branch().unwrap().as_deref(), Some("feature"));
        let recorder = Recorder::new(vec![Ok("")]);
        assert_eq!(repo(&recorder).upstream_branch().unwrap(), None);
        let recorder = Recorder::new(vec![Ok("12abc")]);
        assert_eq!(repo(&recorder).count_ahead("origin/main", "HEAD").unwrap(), 12.0);
        assert_eq!(
            recorder.call(0).error_args,
            strings(&["rev-list", "--count", "origin/main..HEAD"])
        );
        let recorder = Recorder::new(vec![Ok("base")]);
        assert_eq!(
            repo(&recorder).merge_base("HEAD", "origin/main").unwrap().as_deref(),
            Some("base")
        );
        let recorder = Recorder::new(vec![Ok("text")]);
        assert_eq!(
            repo(&recorder).file_at_ref("HEAD", "a/b.txt").unwrap().as_deref(),
            Some("text")
        );
        assert_eq!(recorder.call(0).error_args, strings(&["show", "HEAD:a/b.txt"]));

        // No upstream: the default branch, flagged as a fallback.
        let recorder = Recorder::new(vec![Err("no upstream"), Ok("sha")]);
        let resolved = repo(&recorder).resolve_base_ref(BaseMode::Upstream).unwrap();
        assert_eq!(resolved.base_ref.as_deref(), Some("origin/main"));
        assert_eq!(resolved.base_mode, BaseMode::DefaultBranch);
        assert!(resolved.base_mode_fallback);
    }

    #[test]
    fn a_page_of_history_marks_unpushed_commits_and_reads_one_extra() {
        let record = |hash: &str| {
            format!(
                "{hash}\n{}\nsubject\nA\na@x\n2020-01-01T00:00:00Z\n\n1 day ago\n\nbody",
                &hash[..7]
            )
        };
        let history = format!("{}\0{}\0", record("1111111111"), record("2222222222"));
        let recorder = Recorder::new(vec![Ok(&history), Ok("2222222222")]);
        let page = repo(&recorder).log_commits(1, 0, None).unwrap();
        assert!(page.has_more);
        assert_eq!(page.commits.len(), 1);
        assert_eq!(page.commits[0].is_ahead_of_remote, Some(false));
        assert!(recorder.call(0).error_args.contains(&"--max-count=2".to_owned()));
        assert_eq!(recorder.call(1).error_args, strings(&["rev-list", "@{upstream}..HEAD"]));
    }

    #[test]
    fn only_a_missing_single_revision_spec_is_an_empty_history() {
        let recorder = Recorder::new(vec![Err("bad object")]);
        assert!(repo(&recorder).log_commit("deadbeef").is_err());
        let recorder = Recorder::new(vec![Err("bad object")]);
        let commits =
            repo(&recorder).history(1, 0, None, false, Some("deadbeef^!"), false).unwrap();
        assert!(commits.is_empty());
    }

    #[test]
    fn pr_git_translates_the_worktree_path_and_answers_the_unc_alias() {
        let recorder = Recorder::new(vec![Ok("")]);
        let repo = repo(&recorder);
        let pr = PullRequestGit::new(&repo, Vec::new());
        let host_path = pr.add_worktree("coc/pr", "/tmp/coc-pr/worktree", "main").unwrap();
        assert_eq!(host_path, r"\\wsl$\Ubuntu\tmp\coc-pr\worktree");
        let call = recorder.call(0);
        assert_eq!(
            call.argv,
            in_distro(&[
                "git",
                "-C",
                "/home/tester/repo",
                "worktree",
                "add",
                "-b",
                "coc/pr",
                "/tmp/coc-pr/worktree",
                "origin/main",
            ])
        );
        assert_eq!(call.options.timeout_ms, 600_000);
        assert_eq!(call.options.max_buffer_bytes, 10 * 1024 * 1024);
    }

    #[test]
    fn pr_push_layers_network_env_and_trims_noise_from_a_failure() {
        let recorder = Recorder::new(vec![
            Err("To https://x/y.git\n ! [rejected] b -> b (fetch first)\nerror: failed to push"),
            Ok("abc"),
            Ok("def\trefs/heads/b"),
        ]);
        let repo = repo(&recorder);
        let pr = PullRequestGit::new(&repo, vec![("GIT_CONFIG_COUNT".into(), "1".into())]);
        let error = pr.push_branch("b").unwrap_err();
        assert_eq!(
            error.to_string(),
            "git push -u origin b failed: ! [rejected] b -> b (fetch first)\nerror: failed to push"
        );
        let push = recorder.call(0);
        assert_eq!(
            push.options.env,
            vec![
                ("GIT_CONFIG_COUNT".into(), "1".into()),
                ("GIT_TERMINAL_PROMPT".into(), "0".into())
            ]
        );
        assert_eq!(push.options.timeout_ms, 600_000);
        assert_eq!(recorder.call(2).options.timeout_ms, 15_000);

        // The remote already has the local tip: done.
        let recorder = Recorder::new(vec![Err(""), Ok("abc"), Ok("abc\trefs/heads/b")]);
        let repo = super::wsl::repo(&recorder);
        assert_eq!(PullRequestGit::new(&repo, Vec::new()).push_branch("b").unwrap(), "");
    }

    #[test]
    fn pr_pick_in_memory_needs_git_2_40() {
        let recorder = Recorder::new(vec![Ok("git version 2.39.5")]);
        let repo = repo(&recorder);
        let pick =
            PullRequestGit::new(&repo, Vec::new()).pick_commits_in_memory("main", &strings(&["a"]));
        assert_eq!(pick.unwrap(), InMemoryPick::Unsupported);

        let recorder =
            Recorder::new(vec![Ok("git version 2.45.0.windows.1"), Ok("tip"), Ok("a p1 p2")]);
        let repo = super::wsl::repo(&recorder);
        let pick =
            PullRequestGit::new(&repo, Vec::new()).pick_commits_in_memory("main", &strings(&["a"]));
        assert_eq!(pick.unwrap(), InMemoryPick::Unsupported);
    }
}
