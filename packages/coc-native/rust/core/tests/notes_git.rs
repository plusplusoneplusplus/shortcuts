//! Replays `fixtures/notes_git/golden.json` (what the TypeScript
//! `NotesGitService` and `notesGitOps` answered against real repositories)
//! against `notes_git`, with git run on `execGitAsync`'s route. The setup
//! steps, snapshot and normalization mirror `fixtures/notes_git/
//! replay-helpers.cjs`.

use std::path::Path;
use std::process::Command;

use coc_base::workspace::Host;
use coc_native_core::forge_git::repo::{ExecOptions, RepoGit};
use coc_native_core::forge_git::transport::{ProcessSpawner, Route};
use coc_native_core::forge_skills::node_path::dirname;
use coc_native_core::notes_git::{
    Budget, CommitResult, DiffFile, FileVersion, GitAt, LogEntry, NotesGit, NotesGitError,
    NotesGitRunner, NotesStatus, NETWORK_GIT_TIMEOUT_MS,
};
use serde_json::{json, Map, Value};

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/notes_git/golden.json")).unwrap()
}

/// Set the isolated git environment once for the whole test binary.
fn git_env() {
    static ONCE: std::sync::OnceLock<tempfile::TempDir> = std::sync::OnceLock::new();
    ONCE.get_or_init(|| {
        let dir = tempfile::tempdir().unwrap();
        set_up_git_env(dir.path());
        dir
    });
}

/// The isolated git environment every replay uses.
fn set_up_git_env(scratch: &Path) {
    let env: Value =
        serde_json::from_str(include_str!("fixtures/notes_git/replay-env.json")).unwrap();
    let config = scratch.join("gitconfig");
    std::fs::write(&config, env["globalConfig"].as_str().unwrap()).unwrap();
    for (k, v) in env["env"].as_object().unwrap() {
        std::env::set_var(k, v.as_str().unwrap());
    }
    std::env::set_var("GIT_CONFIG_GLOBAL", &config);
}

/// `execGitAsync`'s route for the notes folder and its parent.
struct Runner {
    notes: String,
}

impl NotesGitRunner for Runner {
    fn run(&mut self, at: GitAt, args: &[String], budget: Budget) -> Result<String, String> {
        let root = match at {
            GitAt::Notes => self.notes.clone(),
            GitAt::Parent => dirname(&self.notes),
        };
        let repo = RepoGit::new(root, Route::Host, &ProcessSpawner, None, Host::current());
        let timeout_ms = match budget {
            Budget::Default => ExecOptions::exec().timeout_ms,
            Budget::Network => NETWORK_GIT_TIMEOUT_MS,
            Budget::Clone => 0,
        };
        repo.exec(args, &ExecOptions { timeout_ms, ..ExecOptions::exec() })
            .map_err(|e| e.to_string())
    }
}

fn notes_dir(root: &str) -> String {
    Path::new(root)
        .join("data")
        .join("repos")
        .join("ws")
        .join("notes")
        .to_string_lossy()
        .into_owned()
}

fn dir_of(root: &str, at: &str) -> String {
    match at {
        "notes" => notes_dir(root),
        "other" => Path::new(root).join("other").to_string_lossy().into_owned(),
        "root" => root.to_owned(),
        other => panic!("unknown location {other}"),
    }
}

fn git(cwd: &str, args: &[String]) -> Result<String, String> {
    let out =
        Command::new("git").args(args).current_dir(cwd).output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(String::from_utf8_lossy(&out.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).into_owned())
    }
}

fn run_setup(root: &str, step: &Value) {
    let base = dir_of(root, step["at"].as_str().unwrap());
    let rel = |v: &Value| {
        let mut p = std::path::PathBuf::from(&base);
        for seg in v.as_str().unwrap().split('/') {
            p.push(seg);
        }
        p
    };
    match step["do"].as_str().unwrap() {
        "write" => {
            let file = rel(&step["path"]);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, step["content"].as_str().unwrap()).unwrap();
        }
        "remove" => {
            let p = rel(&step["path"]);
            if p.is_dir() {
                std::fs::remove_dir_all(p).unwrap();
            } else if p.exists() {
                std::fs::remove_file(p).unwrap();
            }
        }
        "git" => {
            let args: Vec<String> = step["args"]
                .as_array()
                .unwrap()
                .iter()
                .map(|a| a.as_str().unwrap().replace("<root>", root))
                .collect();
            git(&base, &args).unwrap_or_else(|e| panic!("setup git {args:?}: {e}"));
        }
        other => panic!("unknown step {other}"),
    }
}

fn git_or_null(cwd: &str, args: &[&str]) -> Value {
    let args: Vec<String> = args.iter().map(|s| (*s).to_owned()).collect();
    match git(cwd, &args) {
        Ok(out) => json!(out.trim()),
        Err(_) => Value::Null,
    }
}

fn snapshot(root: &str) -> Value {
    let notes = notes_dir(root);
    let exists = Path::new(&notes).exists();
    let mut files = Vec::new();
    fn walk(dir: &Path, prefix: &str, files: &mut Vec<Value>) {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        for name in names {
            if prefix.is_empty() && name == ".git" {
                continue;
            }
            let abs = dir.join(&name);
            let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
            if abs.is_dir() {
                files.push(json!([rel, null]));
                walk(&abs, &rel, files);
            } else {
                let text = String::from_utf8_lossy(&std::fs::read(&abs).unwrap()).into_owned();
                files.push(json!([rel, text]));
            }
        }
    }
    if exists {
        walk(Path::new(&notes), "", &mut files);
    }
    let git_dir = exists && Path::new(&notes).join(".git").exists();
    let origin = Path::new(root).join("origin.git");
    let when = |v: Value| if git_dir { v } else { Value::Null };
    json!({ "snapshot": {
        "exists": exists,
        "files": files,
        "gitDir": git_dir,
        "hooksPath": when(git_or_null(&notes, &["config", "--get", "core.hooksPath"])),
        "remotes": when(git_or_null(&notes, &["remote", "-v"])),
        "subjects": when(git_or_null(&notes, &["log", "--format=%s"])),
        "origin": if origin.exists() {
            git_or_null(&origin.to_string_lossy(), &["log", "--format=%s", "--all"])
        } else {
            Value::Null
        },
    }})
}

fn is_hex(c: char) -> bool {
    c.is_ascii_digit() || ('a'..='f').contains(&c)
}

/// Maximal runs of lowercase hex digits (ASCII, so byte offsets).
fn hex_runs(s: &str) -> Vec<(usize, usize)> {
    let mut runs = Vec::new();
    let mut start = None;
    for (i, c) in s.char_indices() {
        match (is_hex(c), start) {
            (true, None) => start = Some(i),
            (false, Some(a)) => {
                runs.push((a, i));
                start = None;
            }
            _ => {}
        }
    }
    if let Some(a) = start {
        runs.push((a, s.len()));
    }
    runs
}

fn each_string(v: &Value, f: &mut dyn FnMut(&str)) {
    match v {
        Value::String(s) => f(s),
        Value::Array(a) => a.iter().for_each(|x| each_string(x, f)),
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort();
            for k in keys {
                each_string(&o[k], f);
            }
        }
        _ => {}
    }
}

fn map_strings(v: &Value, f: &dyn Fn(&str) -> String, key: Option<&str>) -> Value {
    match v {
        Value::String(s) => Value::String(f(s)),
        Value::Number(_) if key == Some("mtimeMs") => json!("<mtime>"),
        Value::Number(n) => json!(n.as_f64().unwrap()),
        Value::Array(a) => Value::Array(a.iter().map(|x| map_strings(x, f, None)).collect()),
        Value::Object(o) => Value::Object(
            o.iter().map(|(k, x)| (k.clone(), map_strings(x, f, Some(k)))).collect::<Map<_, _>>(),
        ),
        other => other.clone(),
    }
}

/// `/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g` → `<now>`.
fn replace_iso_now(s: &str) -> String {
    let shape = b"dddd-dd-ddTdd:dd:dd.dddZ";
    let bytes = s.as_bytes();
    let mut out = String::new();
    let mut i = 0;
    let mut last = 0;
    while i + shape.len() <= bytes.len() {
        let ok = shape.iter().zip(&bytes[i..]).all(|(p, b)| match p {
            b'd' => b.is_ascii_digit(),
            other => other == b,
        });
        if ok {
            out.push_str(&s[last..i]);
            out.push_str("<now>");
            i += shape.len();
            last = i;
        } else {
            i += 1;
        }
    }
    out.push_str(&s[last..]);
    out
}

fn normalize(mut record: Value, root: &str, hashes: &mut Vec<String>) -> Value {
    if let Some(m) = record.pointer_mut("/err/message") {
        *m = json!(m.as_str().unwrap().replace('\\', "/"));
    }
    let roots = [root.to_owned(), root.replace('\\', "/")];
    let mut value = map_strings(
        &record,
        &|s| {
            let mut t = s.to_owned();
            for r in &roots {
                t = t.replace(r.as_str(), "<root>");
            }
            // Git's %aI writes UTC as `+00:00` or, in newer releases, `Z`.
            let t = t.replace("2026-01-02T03:04:05Z", "2026-01-02T03:04:05+00:00");
            replace_iso_now(&t)
        },
        None,
    );
    if let Some(m) = value.pointer_mut("/err/message") {
        let text = m.as_str().unwrap().to_owned();
        if let Some(i) = text.find(" failed: ") {
            *m = json!(format!("{} failed: <git>", &text[..i]));
        }
    }
    each_string(&value, &mut |s| {
        for (a, b) in hex_runs(s) {
            let h = &s[a..b];
            if h.len() == 40 && !hashes.iter().any(|x| x == h) {
                hashes.push(h.to_owned());
            }
        }
    });
    let known = hashes.clone();
    map_strings(
        &value,
        &|s| {
            let mut out = String::new();
            let mut last = 0;
            for (a, b) in hex_runs(s) {
                let h = &s[a..b];
                if h.len() < 7 {
                    continue;
                }
                let Some(i) = known.iter().position(|full| full.starts_with(h)) else {
                    continue;
                };
                out.push_str(&s[last..a]);
                out.push_str(&if h.len() == 40 { format!("<H{i}>") } else { format!("<h{i}>") });
                last = b;
            }
            out.push_str(&s[last..]);
            out
        },
        None,
    )
}

fn resolve_arg(value: &str, root: &str, hashes: &[String]) -> String {
    let mut s = value.replace("<root>", root);
    for (i, full) in hashes.iter().enumerate() {
        s = s.replace(&format!("<H{i}>"), full).replace(&format!("<h{i}>"), &full[..7]);
    }
    s
}

fn status_json(s: NotesStatus) -> Value {
    json!({
        "initialized": s.initialized, "branch": s.branch, "clean": s.clean,
        "staged": s.staged, "unstaged": s.unstaged, "untracked": s.untracked,
        "totalChanges": s.total_changes, "hasUpstream": s.has_upstream,
        "ahead": s.ahead, "behind": s.behind,
    })
}

fn log_json(entries: Vec<LogEntry>) -> Value {
    Value::Array(
        entries
            .into_iter()
            .map(|e| {
                json!({
                    "hash": e.hash, "shortHash": e.short_hash, "message": e.message, "date": e.date,
                    "filesChanged": e.files_changed,
                })
            })
            .collect(),
    )
}

fn versions_json(entries: Vec<FileVersion>) -> Value {
    Value::Array(
        entries
            .into_iter()
            .map(|e| {
                json!({
                    "hash": e.hash, "shortHash": e.short_hash, "message": e.message, "date": e.date,
                    "isNamedCheckpoint": e.is_named_checkpoint,
                })
            })
            .collect(),
    )
}

fn diff_json(files: Vec<DiffFile>) -> Value {
    json!({ "files": files.into_iter().map(|f| json!({ "path": f.path, "status": f.status, "diff": f.diff })).collect::<Vec<_>>() })
}

fn commit_json(r: CommitResult) -> Value {
    let mut o = Map::new();
    o.insert("committed".into(), json!(r.committed));
    if let Some(h) = r.hash {
        o.insert("hash".into(), json!(h));
    }
    if let Some(m) = r.message {
        o.insert("message".into(), json!(m));
    }
    Value::Object(o)
}

fn opt_str(v: &Value) -> Option<String> {
    v.as_str().map(str::to_owned)
}

fn call(root: &str, name: &str, args: &[Value], hashes: &[String]) -> Value {
    let a: Vec<Value> = args
        .iter()
        .map(|v| match v {
            Value::String(s) => json!(resolve_arg(s, root, hashes)),
            other => other.clone(),
        })
        .collect();
    let notes = notes_dir(root);
    let mut runner = Runner { notes: notes.clone() };
    let mut g = NotesGit::new(notes, &mut runner);
    let s = |i: usize| a[i].as_str().unwrap().to_owned();
    let result: Result<Value, NotesGitError> = match name {
        "status" => g.status().map(status_json),
        "log" => Ok(log_json(g.log(a[0].as_f64().unwrap(), a[1].as_f64().unwrap()))),
        "fileLog" => g.file_log(&s(0), a[1].as_f64().unwrap()).map(versions_json),
        "diff" => g.diff(opt_str(&a[0]).as_deref()).map(diff_json),
        "readRevision" => g.read_revision(&s(0), &s(1)).map(Value::String),
        "init" => g.init().map(|_| Value::Null),
        "deinit" => g.deinit().map(|_| Value::Null),
        "commit" => {
            let paths: Option<Vec<String>> = a[1]
                .as_array()
                .map(|p| p.iter().map(|x| x.as_str().unwrap().to_owned()).collect());
            g.commit(opt_str(&a[0]).as_deref(), paths.as_deref()).map(commit_json)
        }
        "restoreFile" => g.restore_file(&s(0), &s(1)).map(|m| json!({ "mtimeMs": m })),
        "sync" => g.sync(&s(0), Some(&s(1))).map(|r| {
            json!({ "branch": r.branch, "committed": r.committed, "pulled": r.pulled, "pushed": r.pushed })
        }),
        "resetFromOrigin" => g.reset_from_origin(&s(0), Some(&s(1))).map(|b| json!({ "branch": b })),
        other => panic!("unknown call {other}"),
    };
    match result {
        Ok(v) => json!({ "ok": v }),
        Err(e) => json!({ "err": { "status": e.status, "message": e.message } }),
    }
}

#[test]
fn scenarios_match_typescript() {
    let scratch = tempfile::tempdir().unwrap();
    let scratch_path = dunce_canonical(scratch.path());
    git_env();
    let g = golden();
    for scenario in g["scenarios"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let root = Path::new(&scratch_path).join(name);
        std::fs::create_dir_all(&root).unwrap();
        let root = root.to_string_lossy().into_owned();
        let mut hashes: Vec<String> = Vec::new();
        let expected = scenario["records"].as_array().unwrap();
        let mut index = 0;
        for (n, step) in scenario["steps"].as_array().unwrap().iter().enumerate() {
            let record = match step["do"].as_str().unwrap() {
                "call" => {
                    let r = call(
                        &root,
                        step["fn"].as_str().unwrap(),
                        step["args"].as_array().unwrap(),
                        &hashes,
                    );
                    normalize(r, &root, &mut hashes)
                }
                "snapshot" => normalize(snapshot(&root), &root, &mut hashes),
                _ => {
                    run_setup(&root, step);
                    continue;
                }
            };
            let want = map_strings(&expected[index], &|s| s.to_owned(), None);
            assert_eq!(record, want, "scenario {name}, step {n}: {step}");
            index += 1;
        }
        assert_eq!(index, expected.len(), "scenario {name} record count");
    }
}

/// `realpathSync.native` of a temp dir, without Windows' `\\?\` prefix.
fn dunce_canonical(p: &Path) -> String {
    let c = std::fs::canonicalize(p).unwrap().to_string_lossy().into_owned();
    c.strip_prefix(r"\\?\").map(str::to_owned).unwrap_or(c)
}

/// Restoring onto a directory fails with Node's `rename` text and leaves the
/// `.tmp` file, as the TypeScript did (Windows words it differently).
#[cfg(unix)]
#[test]
fn restore_onto_directory_reads_like_node() {
    git_env();
    let scratch = tempfile::tempdir().unwrap();
    let root = dunce_canonical(scratch.path());
    let notes = notes_dir(&root);
    let mut runner = Runner { notes: notes.clone() };
    let mut g = NotesGit::new(notes.clone(), &mut runner);
    g.init().unwrap();
    std::fs::create_dir_all(Path::new(&notes).join("sub/deep")).unwrap();
    std::fs::write(Path::new(&notes).join("sub/deep/n.md"), "x\n").unwrap();
    let hash = g.commit(Some("one"), None).unwrap().hash.unwrap();
    let err = g.restore_file("sub/deep", &hash).unwrap_err();
    assert_eq!(err.status, None);
    assert_eq!(
        err.message,
        format!("EISDIR: illegal operation on a directory, rename '{notes}/sub/deep.tmp' -> '{notes}/sub/deep'")
    );
    assert!(Path::new(&notes).join("sub/deep.tmp").exists());
}
