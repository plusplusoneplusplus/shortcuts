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
use coc_native_core::notes_fs::{
    write_note as save_note, ContentOptions, WriteOutcome, NOTE_TEMP_SUFFIX,
};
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

/// Restoring onto a directory fails with Node's `rename` text (Windows words
/// it differently) and removes its temporary file again.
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
    let rename = format!("EISDIR: illegal operation on a directory, rename '{notes}/sub/.");
    let onto = format!("{NOTE_TEMP_SUFFIX}' -> '{notes}/sub/deep'");
    assert!(err.message.starts_with(&rename) && err.message.ends_with(&onto), "{}", err.message);
    assert_eq!(names_in(&Path::new(&notes).join("sub")), ["deep"]);
}

/// The names in `dir`, sorted: a leftover temporary file shows up here.
fn names_in(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

/// Names git quotes when it prints them without `-z`.
fn awkward_names() -> Vec<String> {
    let mut names: Vec<String> =
        ["Plain.md", "Mit Leerzeichen.md", "Übersicht ä.md", "灯塔/Notiz.md"]
            .map(String::from)
            .to_vec();
    if cfg!(unix) {
        names.extend(["with \"quote\".md", "with\ttab.md", "line\nbreak.md"].map(String::from));
    }
    names
}

fn sorted(mut names: Vec<String>) -> Vec<String> {
    names.sort();
    names
}

fn write_note(notes: &str, name: &str, text: &str) {
    let file = Path::new(notes).join(name);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
}

/// `(path, status)` of a diff, by path.
fn paths_and_statuses(files: &[DiffFile]) -> Vec<(String, String)> {
    let mut got: Vec<_> = files.iter().map(|f| (f.path.clone(), f.status.clone())).collect();
    got.sort();
    got
}

fn all_with(names: &[String], status: &str) -> Vec<(String, String)> {
    sorted(names.to_vec()).into_iter().map(|name| (name, status.to_owned())).collect()
}

#[test]
fn awkward_names_in_status_diffs_and_commits() {
    git_env();
    let scratch = tempfile::tempdir().unwrap();
    let notes = notes_dir(&dunce_canonical(scratch.path()));
    let mut runner = Runner { notes: notes.clone() };
    let mut g = NotesGit::new(notes.clone(), &mut runner);
    g.init().unwrap();
    let names = awkward_names();

    for name in &names {
        write_note(&notes, name, "eins\n");
    }
    let untracked: Vec<String> = names
        .iter()
        .map(|name| if name.starts_with("灯塔/") { "灯塔/".to_owned() } else { name.clone() })
        .collect();
    assert_eq!(g.status().unwrap().untracked, sorted(untracked));

    let added = g.commit(Some("one"), None).unwrap().hash.unwrap();
    assert!(g.status().unwrap().clean);
    let commit = g.diff(Some(added.as_str())).unwrap();
    assert_eq!(paths_and_statuses(&commit), all_with(&names, "A"));
    assert!(commit.iter().all(|f| f.diff.contains("+eins")), "{commit:?}");

    for name in &names {
        write_note(&notes, name, "zwei\n");
    }
    let status = g.status().unwrap();
    assert_eq!(status.unstaged, sorted(names.clone()));
    assert!(status.staged.is_empty() && status.untracked.is_empty());
    let changes = g.diff(None).unwrap();
    assert_eq!(paths_and_statuses(&changes), all_with(&names, "M"));
    assert!(
        changes.iter().all(|f| f.diff.contains("-eins") && f.diff.contains("+zwei")),
        "{changes:?}"
    );

    let picked = [names[1].clone(), names[3].clone()];
    let checkpoint = g.commit(Some("[v] picked"), Some(&picked[..])).unwrap();
    assert!(checkpoint.committed);
    let checkpoint = checkpoint.hash.unwrap();
    let one_commit = g.diff(Some(checkpoint.as_str())).unwrap();
    assert_eq!(paths_and_statuses(&one_commit), all_with(&picked, "M"));
    let left: Vec<String> = names.iter().filter(|n| !picked.contains(n)).cloned().collect();
    assert_eq!(g.status().unwrap().unstaged, sorted(left));
    g.commit(Some("rest"), None).unwrap();

    let git_in_notes = |args: &[&str]| {
        let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
        git(&notes, &args).unwrap()
    };
    git_in_notes(&["mv", "Übersicht ä.md", "Übersicht ö.md"]);
    std::fs::remove_file(Path::new(&notes).join("Mit Leerzeichen.md")).unwrap();
    let status = g.status().unwrap();
    assert_eq!(status.staged, vec!["Übersicht ö.md".to_owned()]);
    assert_eq!(status.unstaged, vec!["Mit Leerzeichen.md".to_owned()]);
    let changes = g.diff(None).unwrap();
    assert_eq!(
        paths_and_statuses(&changes),
        vec![
            ("Mit Leerzeichen.md".to_owned(), "D".to_owned()),
            ("Übersicht ö.md".to_owned(), "R".to_owned()),
        ]
    );
    assert!(changes.iter().all(|f| !f.diff.is_empty()), "{changes:?}");
}

#[test]
fn restore_writes_the_exact_bytes_of_the_version() {
    git_env();
    let scratch = tempfile::tempdir().unwrap();
    let notes = notes_dir(&dunce_canonical(scratch.path()));
    let mut runner = Runner { notes: notes.clone() };
    let mut g = NotesGit::new(notes.clone(), &mut runner);
    g.init().unwrap();
    let names = awkward_names();

    for name in &names {
        write_note(&notes, name, "eins\n");
    }
    let with_break = g.commit(Some("with line break"), None).unwrap().hash.unwrap();
    for name in &names {
        write_note(&notes, name, "zwei");
    }
    let without_break = g.commit(Some("without line break"), None).unwrap().hash.unwrap();

    for name in &names {
        let file = Path::new(&notes).join(name);
        g.restore_file(name, &with_break).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"eins\n", "{name:?}");
        assert!(g.status().unwrap().unstaged.contains(name), "{name:?}");
        g.restore_file(name, &without_break).unwrap();
        assert_eq!(std::fs::read(&file).unwrap(), b"zwei", "{name:?}");
    }
    assert!(g.status().unwrap().clean);
}

/// A save from the note's revision sent at the same moment as restoring a
/// version: both end without an error and the note holds one whole text, and
/// a save told "saved" is not lost to a restore that ran before it. No
/// temporary file stays.
#[test]
fn a_save_at_the_same_time_as_a_restore() {
    git_env();
    let scratch = tempfile::tempdir().unwrap();
    let notes = notes_dir(&dunce_canonical(scratch.path()));
    let mut runner = Runner { notes: notes.clone() };
    let mut g = NotesGit::new(notes.clone(), &mut runner);
    g.init().unwrap();
    write_note(&notes, "note.md", "eins\n");
    let version = g.commit(Some("eins"), None).unwrap().hash.unwrap();
    let note = Path::new(&notes).join("note.md");
    let selected = ContentOptions { is_default_root: false, allowed_prefixes: &[] };

    for round in 0..30u64 {
        write_note(&notes, "note.md", "zwei\n");
        let base =
            std::time::UNIX_EPOCH + std::time::Duration::from_millis(1_600_000_000_000 + round);
        std::fs::OpenOptions::new().write(true).open(&note).unwrap().set_modified(base).unwrap();
        let base = (1_600_000_000_000 + round) as f64;
        let start = std::sync::Barrier::new(2);

        let (restored, saved) = std::thread::scope(|scope| {
            let restore = scope.spawn(|| {
                let mut runner = Runner { notes: notes.clone() };
                let mut g = NotesGit::new(notes.clone(), &mut runner);
                start.wait();
                g.restore_file("note.md", &version)
            });
            let save = scope.spawn(|| {
                start.wait();
                save_note(Path::new(&notes), "note.md", "drei\n", Some(base), selected)
            });
            (restore.join().unwrap(), save.join().unwrap())
        });

        let restored = restored.unwrap_or_else(|error| panic!("round {round}: {error:?}"));
        let held = std::fs::read_to_string(&note).unwrap();
        match saved {
            // The restore came first: the save is told, and nothing of it lands.
            Ok(WriteOutcome::Conflict { current_content, current_mtime }) => {
                assert_eq!(held, "eins\n", "round {round}");
                assert_eq!(current_content, "eins\n", "round {round}");
                assert_eq!(current_mtime.round(), restored.round(), "round {round}");
            }
            // The save came first, and the restore then replaced it.
            Ok(WriteOutcome::Written { .. }) => assert_eq!(held, "eins\n", "round {round}"),
            Err(error) => panic!("round {round}: the save failed: {error:?}"),
        }
        assert_eq!(names_in(Path::new(&notes)), [".git", ".gitignore", "note.md"], "round {round}");
    }
}

/// A temporary file a save left behind (a crash between write and rename) is
/// never committed and never shown: alone it is no change, and the notes are
/// clean.
#[test]
fn a_leftover_temporary_file_is_not_committed() {
    git_env();
    let scratch = tempfile::tempdir().unwrap();
    let notes = notes_dir(&dunce_canonical(scratch.path()));
    let mut runner = Runner { notes: notes.clone() };
    let mut g = NotesGit::new(notes.clone(), &mut runner);
    g.init().unwrap();
    let leftover = format!("sub/.0123{NOTE_TEMP_SUFFIX}");
    let top_leftover = format!(".4567{NOTE_TEMP_SUFFIX}");
    write_note(&notes, &leftover, "half a note");
    write_note(&notes, &top_leftover, "another half");

    // Alone, they are no change: the notes are clean.
    let status = g.status().unwrap();
    assert!(status.clean && status.total_changes == 0, "{status:?}");
    assert!(status.untracked.is_empty() && status.unstaged.is_empty(), "{status:?}");
    assert!(g.diff(None).unwrap().is_empty());
    assert!(!g.commit(None, None).unwrap().committed);

    write_note(&notes, "sub/note.md", "eins\n");
    let status = g.status().unwrap();
    assert_eq!(status.untracked, ["sub/"]);
    assert_eq!(status.total_changes, 1);
    let commit = g.commit(None, None).unwrap().hash.unwrap();
    let files = g.diff(Some(commit.as_str())).unwrap();
    assert_eq!(paths_and_statuses(&files), [("sub/note.md".to_owned(), "A".to_owned())]);
    assert!(g.status().unwrap().clean);

    write_note(&notes, "sub/note.md", "zwei\n");
    let status = g.status().unwrap();
    assert_eq!(status.unstaged, ["sub/note.md"]);
    assert!(status.untracked.is_empty() && status.total_changes == 1, "{status:?}");
    let changes = g.diff(None).unwrap();
    assert_eq!(paths_and_statuses(&changes), [("sub/note.md".to_owned(), "M".to_owned())]);
    assert!(Path::new(&notes).join(&leftover).exists());
    assert!(Path::new(&notes).join(&top_leftover).exists());
}

/// Restoring a note whose name has 250 bytes (an umlaut and Chinese
/// characters): the temporary file beside it must not repeat that name.
#[test]
fn restore_a_note_with_a_250_byte_name() {
    git_env();
    let scratch = tempfile::tempdir().unwrap();
    let notes = notes_dir(&dunce_canonical(scratch.path()));
    let mut runner = Runner { notes: notes.clone() };
    let mut g = NotesGit::new(notes.clone(), &mut runner);
    g.init().unwrap();
    let name = format!("Üab{}.md", "灯".repeat(81));
    assert_eq!(name.len(), 250);
    write_note(&notes, &name, "eins\n");
    let version = g.commit(Some("eins"), None).unwrap().hash.unwrap();
    write_note(&notes, &name, "zwei\n");

    g.restore_file(&name, &version).unwrap();

    assert_eq!(std::fs::read_to_string(Path::new(&notes).join(&name)).unwrap(), "eins\n");
    assert_eq!(names_in(Path::new(&notes)), [".git".to_owned(), ".gitignore".to_owned(), name]);
}
