//! Replays `fixtures/sandboxes/hosting.json` against the `host.*`, `chats.*`
//! and `worktrees.*` operations of `sandboxes`, and covers what a sandbox's
//! checkouts hold with folders on disk.
//!
//! The cases are the operations coc asked for, and what its stores and git
//! answered, while its earlier TypeScript sandbox service and this one went
//! through the same random sandboxes with the same results.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use coc_native_core::llm_tools::{Host, HostFuture, ToolError, ToolResult};
use coc_native_core::ralph::json::Js;
use coc_native_core::sandboxes::run_ready;
use serde_json::{json, Value};

fn js(value: &Value) -> Js {
    Js::parse(&value.to_string()).unwrap()
}

fn value(js: &Js) -> Value {
    js.stringify().map_or(Value::Null, |text| serde_json::from_str(&text).unwrap())
}

/// Answers the recorded calls in order.
struct Replay {
    calls: Mutex<std::vec::IntoIter<Value>>,
    strays: Mutex<Vec<String>>,
}

impl Host for Replay {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        let mut args = value(&Js::Arr(args));
        // The folder git runs in is spelled the platform's way.
        let folder = |args: &mut Value| {
            if op == "git" {
                args[1] = Value::Null;
            }
        };
        folder(&mut args);
        let mut call = self.calls.lock().unwrap().next().unwrap_or_default();
        folder(&mut call["args"]);
        if call["op"] != op || call["args"] != args {
            let stray = format!("{op} {args:.300} instead of {:.300}", call.to_string());
            self.strays.lock().unwrap().push(stray);
        }
        let result = match call.get("throws") {
            Some(message) => Err(ToolError::new(message.as_str().unwrap())),
            None => Ok(js(&call["answer"])),
        };
        Box::pin(std::future::ready(result))
    }
}

#[test]
fn operations_match_the_typescript() {
    let cases: Vec<Value> =
        serde_json::from_str(include_str!("fixtures/sandboxes/hosting.json")).unwrap();
    assert!(cases.len() > 450);
    let mut wrong = Vec::new();
    for (index, case) in cases.iter().enumerate() {
        let calls = case.get("calls").and_then(Value::as_array).cloned().unwrap_or_default();
        let host = Replay { calls: Mutex::new(calls.into_iter()), strays: Mutex::default() };
        let op = case["op"].as_str().unwrap();
        let got = run_ready(op, &js(&case["args"]), &js(&case["ctx"]), &host).expect("at once");
        let got = match got {
            Ok(result) => value(&result),
            Err(error) => json!({ "failed": error.message }),
        };
        let expected = match case.get("error") {
            Some(message) => json!({ "failed": message }),
            None => case["result"].clone(),
        };
        let mut strays = host.strays.into_inner().unwrap();
        strays.extend(host.calls.into_inner().unwrap().map(|call| format!("never asked {call}")));
        if got != expected || !strays.is_empty() {
            wrong.push(format!("case {index}: {op}\n  got {got}\n  was {expected}\n  {strays:?}"));
        }
    }
    let first = wrong.iter().take(5).cloned().collect::<Vec<_>>().join("\n");
    assert!(wrong.is_empty(), "{} differ:\n{first}", wrong.len());
}

/// A sandbox with the repo `app` on disk, and a git that answers by command.
struct Sandbox {
    _temp: tempfile::TempDir,
    root: PathBuf,
    worktrees: Vec<(PathBuf, Option<&'static str>)>,
    /// `(start of the command, part of its folder, answer)`; the first match wins.
    answers: Vec<(&'static str, &'static str, Result<&'static str, &'static str>)>,
    ran: Mutex<Vec<String>>,
}

impl Sandbox {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sb01");
        let mut sandbox = Sandbox {
            _temp: temp,
            root,
            worktrees: vec![],
            answers: vec![],
            ran: Mutex::default(),
        };
        sandbox.add("app", Some("coc/fix"));
        sandbox
    }

    fn add(&mut self, folder: &str, branch: Option<&'static str>) {
        let dir = self.root.join(folder);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(".git"), "gitdir: elsewhere").unwrap();
        self.worktrees.push((dir, branch));
    }

    fn answer(&mut self, command: &'static str, folder: &'static str, answer: &'static str) {
        self.answers.push((command, folder, Ok(answer)));
    }

    fn args(&self) -> Value {
        let repo = json!({
            "name": "app", "url": "https://git.example.test/acme/app", "baseSha": "base",
            "path": self.root.join("app"), "readOnly": false,
        });
        let record = json!({
            "id": "sb01", "status": "ready", "branch": "coc/fix", "rootPath": self.root,
            "workspaceId": "sandbox-sb01", "repos": [repo],
        });
        json!({ "record": record, "repo": repo })
    }

    fn run(&self, op: &str, args: &Value) -> Result<Value, String> {
        let result = run_ready(op, &js(args), &js(&json!({ "nowMs": 0 })), self).unwrap();
        result.map(|result| value(&result)).map_err(|error| error.message)
    }

    fn ran(&self, start: &str) -> Vec<String> {
        let ran = self.ran.lock().unwrap();
        ran.iter().filter(|command| command.starts_with(start)).cloned().collect()
    }

    fn git(&self, args: &Js, cwd: &str) -> ToolResult {
        let Js::Arr(args) = args else { panic!("no arguments") };
        let command = args.iter().map(Js::js_string).collect::<Vec<_>>().join(" ");
        self.ran.lock().unwrap().push(command.clone());
        if command == "worktree list --porcelain" {
            let listed = self.worktrees.iter().map(|(dir, branch)| {
                let head = branch.map_or("detached".into(), |b| format!("branch refs/heads/{b}"));
                format!("worktree {}\nHEAD 0123\n{head}\n\n", dir.display())
            });
            return Ok(Js::Str(listed.collect()));
        }
        let found = self
            .answers
            .iter()
            .find(|(start, folder, _)| command.starts_with(start) && cwd.ends_with(folder));
        match found {
            Some((_, _, Err(message))) => Err(ToolError::new(*message)),
            Some((_, _, Ok(answer))) => Ok(Js::str(*answer)),
            None if command.starts_with("rev-list") => Ok(Js::str("0\n")),
            None => Ok(Js::str("")),
        }
    }
}

impl Host for Sandbox {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        let result = match op {
            "git" => self.git(&args[0], &args[1].js_string()),
            "branchMerged" => Ok(Js::Bool(args[1] == Js::str("coc/merged"))),
            _ => Err(ToolError::new(format!("called {op}"))),
        };
        Box::pin(std::future::ready(result))
    }
}

#[test]
fn a_snapshot_commits_every_worktree_and_names_detached_work() {
    let mut sandbox = Sandbox::new();
    sandbox.add("loose", None);
    sandbox.add("clean", None);
    sandbox.answer("status", "app", " M README.md\n");
    sandbox.answer("status", "loose", "?? new.txt\n");
    sandbox.answer("rev-parse --short", "loose", "abc1234\n");
    let created = sandbox.run("worktrees.snapshot", &sandbox.args()).unwrap();
    assert_eq!(created, json!(["coc/fix-detached-abc1234"]));
    assert_eq!(sandbox.ran("add -A").len(), 2);
    assert_eq!(sandbox.ran("-c user.name=CoC").len(), 2);
    assert_eq!(sandbox.ran("branch"), ["branch coc/fix-detached-abc1234 HEAD"]);
}

#[test]
fn a_snapshot_that_fails_is_reported() {
    let mut sandbox = Sandbox::new();
    sandbox.answer("status", "app", " M README.md\n");
    sandbox.answers.push(("-c user.name=CoC", "app", Err("index.lock exists")));
    let error = sandbox.run("worktrees.snapshot", &sandbox.args()).unwrap_err();
    assert_eq!(error, "index.lock exists");
}

#[test]
fn a_worktree_git_cannot_read_counts_as_work() {
    let mut sandbox = Sandbox::new();
    let args = sandbox.args();
    assert_eq!(sandbox.run("worktrees.hasUnsavedWork", &args).unwrap(), json!(false));
    sandbox.answers.push(("status", "app", Err("not a git repository")));
    assert_eq!(sandbox.run("worktrees.hasUnsavedWork", &args).unwrap(), json!(true));
    assert_eq!(sandbox.run("worktrees.work", &args).unwrap()[0]["uncommitted"], json!(true));
    assert_eq!(sandbox.run("worktrees.heldBranches", &args).unwrap(), json!(["coc/fix"]));
}

#[test]
fn a_checkout_git_does_not_know_is_never_judged_empty() {
    let mut sandbox = Sandbox::new();
    sandbox.worktrees.clear();
    let args = sandbox.args();
    let refused = sandbox.run("worktrees.work", &args).unwrap_err();
    assert!(refused.starts_with("Cannot inspect app"), "{refused}");
    assert!(sandbox.run("worktrees.snapshot", &args).is_err());
    assert_eq!(sandbox.run("worktrees.hasUnsavedWork", &args).unwrap(), json!(true));
}

#[test]
fn only_a_merged_branch_stops_counting() {
    let mut sandbox = Sandbox::new();
    sandbox.add("next", Some("coc/next"));
    sandbox.add("merged", Some("coc/merged"));
    sandbox.answer("symbolic-ref", "", "main\n");
    sandbox.answer("rev-parse --verify", "", "0123\n");
    sandbox.answer("rev-list --count refs/remotes/origin/main..HEAD", "", "2\n");
    let mut args = sandbox.args();
    let held = |args: &Value| sandbox.run("worktrees.heldBranches", args).unwrap();
    assert_eq!(held(&args), json!(["coc/fix", "coc/next"]));
    args["repo"]["pullRequest"] = json!({ "state": "closed" });
    assert_eq!(held(&args), json!(["coc/next"]));
}

#[test]
fn an_existing_checkout_is_reused_only_when_it_is_the_sandboxs_own() {
    let mut sandbox = Sandbox::new();
    let clone = sandbox.root.join("clone.git");
    fs::create_dir_all(&clone).unwrap();
    fs::create_dir_all(sandbox.root.join("other.git")).unwrap();
    sandbox.answer("rev-parse --git-common-dir", "app", "../clone.git\n");
    sandbox.answer("symbolic-ref", "app", "coc/fix\n");
    sandbox.answer("rev-parse HEAD", "app", "0123\n");
    let check = |clone: &Path, name: &str, read_only: bool| {
        let args = json!({
            "path": sandbox.root.join("app"), "clone": clone, "ref": name, "readOnly": read_only,
        });
        sandbox.run("worktrees.checkExisting", &args).map(|_| ())
    };
    assert_eq!(check(&clone, "coc/fix", false), Ok(()));
    assert_eq!(check(&clone, "0123", true), Ok(()));
    let refused =
        Err("An existing checkout does not match the sandbox repository and branch".to_owned());
    assert_eq!(check(&clone, "coc/other", false), refused);
    assert_eq!(check(&sandbox.root.join("other.git"), "coc/fix", false), refused);
}
