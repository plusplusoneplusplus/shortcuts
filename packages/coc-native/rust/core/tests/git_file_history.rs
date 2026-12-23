//! Replays `fixtures/git_file_history/golden.json` — what coc's TypeScript
//! file history, file blame and working-tree path helpers answered — against
//! `git_file_history`. Path cases run in both `path.posix` and `path.win32`
//! flavours on every host; the IO scenarios rebuild the recorded repositories
//! (fixed author, committer and dates, so every hash matches) and read them
//! through `execGitAsync`'s host route. Git's own error words are compared
//! only up to ` failed: `, since they differ between git versions.

use std::path::{Path, PathBuf};
use std::process::Command;

use coc_base::workspace::Host;
use coc_native_core::forge_git::repo::{ExecOptions, RepoGit};
use coc_native_core::forge_git::transport::{ProcessSpawner, Route};
use coc_native_core::git_file_history::{
    load_file_blame, load_file_history, load_renamed_commit_file_patch, parse_file_blame,
    parse_file_history, resolve_working_tree_path, to_repo_relative, FileReadError,
};
use coc_native_core::language_servers::runtimes::npath::NodePath;
use serde_json::{json, Value};

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/git_file_history/golden.json")).unwrap()
}

fn parse(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

#[test]
fn path_helpers_match_both_flavours() {
    let g = golden();
    for (flavour, win32) in [("posix", false), ("win32", true)] {
        let np = NodePath::new(win32, if win32 { "C:\\cwd" } else { "/cwd" });
        for case in g["paths"][flavour]["resolve"].as_array().unwrap() {
            let (root, request) =
                (case["root"].as_str().unwrap(), case["request"].as_str().unwrap());
            let got = resolve_working_tree_path(np, root, request);
            assert_eq!(json!(got), case["result"], "{flavour} resolve {root:?} {request:?}");
        }
        for case in g["paths"][flavour]["relative"].as_array().unwrap() {
            let (root, abs) = (case["root"].as_str().unwrap(), case["abs"].as_str().unwrap());
            assert_eq!(
                json!(to_repo_relative(np, root, abs)),
                case["result"],
                "{flavour} relative {root:?} {abs:?}"
            );
        }
    }
}

#[test]
fn parsers_match() {
    let g = golden();
    for case in g["parseHistory"].as_array().unwrap() {
        let commits =
            parse_file_history(case["output"].as_str().unwrap(), case["file"].as_str().unwrap());
        let got: Vec<Value> = commits.iter().map(|c| parse(&c.to_json().stringify())).collect();
        assert_eq!(json!(got), case["result"], "history {:?}", case["output"]);
    }
    for case in g["parseBlame"].as_array().unwrap() {
        let got =
            parse_file_blame(case["output"].as_str().unwrap(), case["file"].as_str().unwrap());
        match got {
            Ok(blame) => {
                assert_eq!(
                    parse(&blame.to_json().stringify()),
                    case["result"],
                    "blame {:?}",
                    case["output"]
                );
                let keys: Vec<&str> = blame.commits.iter().map(|c| c.hash.as_str()).collect();
                let expected: Vec<&str> = case["result"]["commits"]
                    .as_object()
                    .unwrap()
                    .keys()
                    .map(String::as_str)
                    .collect();
                let mut sorted = keys.clone();
                sorted.sort_unstable();
                assert_eq!(sorted, expected, "blame commit set");
            }
            Err(message) => {
                assert_eq!(json!(message), case["error"], "blame error {:?}", case["output"])
            }
        }
    }
}

/// Git's own words differ between versions: compare up to ` failed: `.
fn loose(message: &str) -> String {
    message.find(" failed: ").map_or(message.to_owned(), |i| message[..i].to_owned())
}

fn outcome<T>(result: Result<T, FileReadError>, json_of: impl Fn(&T) -> Value) -> Value {
    match result {
        Ok(value) => json!({ "result": json_of(&value) }),
        Err(FileReadError::BadRequest(message)) => json!({ "badRequest": loose(&message) }),
        Err(FileReadError::Failed(message)) => json!({ "error": loose(&message) }),
    }
}

fn expected(case: &Value) -> Value {
    for key in ["badRequest", "error"] {
        if let Some(message) = case[key].as_str() {
            return json!({ key: loose(message) });
        }
    }
    json!({ "result": case["result"] })
}

fn canonical(path: &Path) -> String {
    let path = path.canonicalize().unwrap().to_string_lossy().into_owned();
    path.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(path)
}

fn build(root: &Path, scenario: &Value, base_time: i64) {
    let none = root.parent().unwrap().join("gitconfig-none");
    let run = |args: &[&str], date: Option<String>| {
        let mut cmd = Command::new("git");
        cmd.args(args)
            .current_dir(root)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", &none);
        if let Some(date) = date {
            cmd.env("GIT_AUTHOR_DATE", &date).env("GIT_COMMITTER_DATE", &date);
        }
        let out = cmd.output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    };
    if scenario["noRepo"].as_bool() == Some(true) {
        return;
    }
    run(&["init", "-q", "-b", "main"], None);
    for (k, v) in [
        ("core.autocrlf", "false"),
        ("user.name", "Dev Tester"),
        ("user.email", "dev@example.com"),
        ("commit.gpgsign", "false"),
    ] {
        run(&["config", k, v], None);
    }
    let mut n = 0;
    for step in scenario["steps"].as_array().unwrap() {
        let date = format!("{} +0200", base_time + n * 3600);
        if let Some(file) = step["write"].as_str() {
            let path = root.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, step["content"].as_str().unwrap()).unwrap();
        } else if let Some(args) = step["git"].as_array() {
            let args: Vec<&str> = args.iter().map(|a| a.as_str().unwrap()).collect();
            run(&args, Some(date));
            n += 1;
        } else if let Some(message) = step["commit"].as_str() {
            run(&["add", "-A"], None);
            run(&["commit", "-q", "-m", message], Some(date));
            n += 1;
        }
    }
}

#[test]
fn scenarios_match() {
    let g = golden();
    let base_time = g["baseTime"].as_i64().unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let np = NodePath::new(cfg!(windows), "");
    for scenario in g["scenarios"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let dir: PathBuf = tmp.path().join(name);
        std::fs::create_dir_all(&dir).unwrap();
        let root = canonical(&dir);
        build(Path::new(&root), scenario, base_time);
        let repo = RepoGit::new(root.clone(), Route::Host, &ProcessSpawner, None, Host::current());
        let exec =
            |args: &[String]| repo.exec(args, &ExecOptions::exec()).map_err(|e| e.to_string());
        let request = |q: &Value| match q["abs"].as_str() {
            Some(rel) => Path::new(&root).join(rel).to_string_lossy().into_owned(),
            None => q["path"].as_str().unwrap().to_owned(),
        };
        for q in scenario["history"].as_array().unwrap() {
            let limit = q["limit"].as_u64().unwrap() as u32;
            let skip = q["skip"].as_u64().unwrap() as u32;
            let got = outcome(load_file_history(&exec, np, &root, &request(q), limit, skip), |p| {
                parse(&p.to_json().stringify())
            });
            assert_eq!(got, expected(q), "{name} history {q}");
        }
        for q in scenario["blame"].as_array().unwrap() {
            let got = outcome(load_file_blame(&exec, np, &root, &request(q)), |b| {
                parse(&b.to_json().stringify())
            });
            assert_eq!(got, expected(q), "{name} blame {q}");
        }
        for q in scenario["renamedPatch"].as_array().unwrap() {
            let hash = match q["hash"].as_str() {
                Some(hash) => hash.to_owned(),
                None => {
                    exec(&["rev-parse".to_owned(), q["rev"].as_str().unwrap().to_owned()]).unwrap()
                }
            };
            let got = outcome(
                load_renamed_commit_file_patch(
                    &exec,
                    np,
                    &root,
                    &hash,
                    q["oldPath"].as_str().unwrap(),
                    q["path"].as_str().unwrap(),
                ),
                |diff| json!({ "diff": diff }),
            );
            assert_eq!(got, expected(q), "{name} renamed patch {q}");
        }
    }
}
