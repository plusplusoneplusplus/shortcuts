//! Whole notes syncs over real git repositories, replayed against what the
//! TypeScript `SyncEngine` did. `fixtures/sync_run/golden.json` was recorded
//! by `fixtures/sync_run/generate-golden.cjs`; the step kinds are described
//! there. Commit ids, times, folders and git's own error texts are replaced
//! by the same rules on both sides.
#![cfg(unix)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use coc_base::workspace::Host;
use coc_native_core::dreams::now_millis;
use coc_native_core::forge_git::repo::RepoGit;
use coc_native_core::forge_git::transport::{ProcessSpawner, Route};
use coc_native_core::git::running::RunningRecord;
use coc_native_core::notes_fs::NOTE_TEMP_SUFFIX;
use coc_native_core::notes_sync::files::{copy_tree, Deletes, DiskCall};
use coc_native_core::notes_sync::git::{MirrorRunner, SyncGit, SyncGitRunner};
use coc_native_core::notes_sync::run::{
    run_sync, AiAnswer, LogLevel, SyncHost, SyncJob, EARLIER_GIT_WAIT,
};
use coc_native_core::transcripts::json::Json;
use regex::Regex;
use serde_json::{json, Map, Value};

const HOST_NAME: &str = "this-device";

fn fixture(name: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(name);
    serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
}

fn git(dir: &Path, args: &[&str]) -> Vec<u8> {
    let out = Command::new("git").args(args).current_dir(dir).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    out.stdout
}

fn git_text(dir: &Path, args: &[&str]) -> String {
    String::from_utf8(git(dir, args)).unwrap()
}

fn show(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(text) if !text.contains('\0') => text.to_owned(),
        _ => format!("base64:{}", STANDARD.encode(bytes)),
    }
}

fn bytes_of(text: &str) -> Vec<u8> {
    match text.strip_prefix("base64:") {
        Some(encoded) => STANDARD.decode(encoded).unwrap(),
        None => text.as_bytes().to_vec(),
    }
}

fn read_folder(dir: &Path, prefix: &str, into: &mut Map<String, Value>) {
    for entry in fs::read_dir(dir).unwrap() {
        let entry = entry.unwrap();
        let name = format!("{prefix}{}", entry.file_name().to_str().unwrap());
        if entry.file_type().unwrap().is_dir() {
            read_folder(&entry.path(), &format!("{name}/"), into);
        } else {
            into.insert(name, show(&fs::read(entry.path()).unwrap()).into());
        }
    }
}

fn write_files(dir: &Path, files: &Value) {
    for (name, text) in files.as_object().unwrap() {
        let target = dir.join(name);
        match text.as_str() {
            Some(text) => {
                fs::create_dir_all(target.parent().unwrap()).unwrap();
                fs::write(&target, bytes_of(text)).unwrap();
            }
            None if target.is_dir() => fs::remove_dir_all(&target).unwrap(),
            None => {
                let _ = fs::remove_file(&target);
            }
        }
    }
}

/// The generator's `normal`.
struct Normal {
    root: String,
    rules: Vec<(Regex, &'static str)>,
}

impl Normal {
    fn new(root: &Path) -> Self {
        let rule = |pattern: &str, with| (Regex::new(pattern).unwrap(), with);
        Normal {
            root: root.to_str().unwrap().to_owned(),
            rules: vec![
                rule(r"(?s)(git [^\n]*? failed:).*$", "$1"),
                rule(r"\d{4}-\d\d-\d\dT\d\d[:-]\d\d[:-]\d\d[.-]\d{3}Z", "<time>"),
                rule(r"\b[0-9a-f]{40}\b", "<sha>"),
                rule(r"(Reconcile pushed )[0-9a-f]{8}", "$1<sha>"),
            ],
        }
    }

    fn text(&self, text: &str) -> String {
        let text = text.replace(&self.root, "<root>").replace(HOST_NAME, "<host>");
        self.rules
            .iter()
            .fold(text, |text, (pattern, with)| pattern.replace_all(&text, *with).into_owned())
    }

    fn value(&self, value: &Value) -> Value {
        match value {
            Value::String(s) => self.text(s).into(),
            Value::Array(items) => items.iter().map(|v| self.value(v)).collect(),
            Value::Object(map) => {
                Value::Object(map.iter().map(|(k, v)| (k.clone(), self.value(v))).collect())
            }
            other => other.clone(),
        }
    }
}

struct TestHost<'a> {
    normal: &'a Normal,
    ai: Option<String>,
    status: &'a mut Map<String, Value>,
    logs: Vec<String>,
    prompts: Vec<Value>,
}

impl SyncHost for TestHost<'_> {
    fn log(&mut self, level: LogLevel, message: String) {
        self.logs.push(format!("{}: {}", level.as_str(), self.normal.text(&message)));
    }

    fn status(&mut self, changes: Vec<(&'static str, Json)>) {
        for (key, value) in changes {
            assert!(self.status.contains_key(key), "unknown status field {key}");
            self.status.insert(key.into(), serde_json::from_str(&value.stringify()).unwrap());
        }
    }

    fn ask_ai(&mut self, prompt: String) -> Option<Result<AiAnswer, String>> {
        let mode = self.ai.as_deref()?;
        let asked = &prompt[prompt.find("File: ").unwrap()..];
        self.prompts.push(json!({
            "text": self.normal.text(asked),
            "inProgress": self.status["inProgress"],
            "reconcileInProgress": self.status["reconcileInProgress"],
        }));
        let file = asked["File: ".len()..].lines().next().unwrap();
        let said = |text: &str| {
            Ok(AiAnswer { success: true, response: Some(text.to_owned()), error: None })
        };
        Some(match mode {
            "merge" => said(&format!("# merged {file}\n")),
            "fence" => said("```md\n# fenced\n```"),
            "markers" => said("<<<<<<< still here"),
            "blank" => said("  \n"),
            "refuse" => Ok(AiAnswer { error: Some("quota used up".into()), ..Default::default() }),
            "silent" => Ok(AiAnswer::default()),
            "throw" => Err("Error: offline".into()),
            other => panic!("unknown AI mode {other}"),
        })
    }

    fn now_ms(&mut self) -> i64 {
        now_millis()
    }
}

fn sync(job: &SyncJob, host: &mut TestHost<'_>) {
    let dir = job.sync_repo_dir.to_str().unwrap();
    let machine = Host::current();
    let route = Route::from_context(machine.resolve_context(Some(dir)), None);
    let repo = RepoGit::new(dir, route, &ProcessSpawner, None, machine);
    run_sync(&mut MirrorRunner::new(&repo), host, job);
}

fn replay(case: &Value, root: &Path) {
    let name = case["name"].as_str().unwrap();
    let remote = root.join("remote.git");
    let other = root.join("other");
    let notes = root.join("data/repos/my_work/notes");
    let mirror = root.join("data/sync/my-work");
    let lock = root.join("data/sync/my-work.lock");
    let hook = remote.join("hooks/pre-receive");
    let normal = Normal::new(root);
    git(root, &["init", "--bare", "-q", remote.to_str().unwrap()]);

    let mut url = remote.clone();
    let mut ai = None;
    let mut status = json!({
        "inProgress": false, "lastSyncTime": null, "lastError": null, "enabled": false,
        "reconcileInProgress": false, "reconcileReport": null, "pushPending": false,
        "lastPushError": null, "lastResolution": null,
    })
    .as_object()
    .unwrap()
    .clone();
    let mut expected = case["syncs"].as_array().unwrap().iter();

    for step in case["steps"].as_array().unwrap() {
        if let Some(files) = step.get("local") {
            write_files(&notes, files);
        }
        if let Some(files) = step.get("remote") {
            let _ = fs::remove_dir_all(&other);
            git(root, &["clone", "-q", remote.to_str().unwrap(), other.to_str().unwrap()]);
            write_files(&other, files);
            git(&other, &["add", "-A"]);
            git(&other, &["commit", "-q", "--allow-empty", "-m", "from another device"]);
            let (hooks, off) = (remote.join("hooks"), remote.join("hooks.off"));
            fs::rename(&hooks, &off).unwrap();
            git(&other, &["push", "-q", "origin", "HEAD"]);
            fs::rename(&off, &hooks).unwrap();
        }
        if let Some(mode) = step.get("ai") {
            ai = mode.as_str().map(str::to_owned);
        }
        if let Some(files) = step.get("mirror") {
            write_files(&mirror, files);
        }
        if let Some(files) = step.get("unrelated") {
            let _ = fs::remove_dir_all(&mirror);
            fs::create_dir_all(&mirror).unwrap();
            git(&mirror, &["init", "-q"]);
            git(&mirror, &["remote", "add", "origin", remote.to_str().unwrap()]);
            write_files(&mirror, files);
            git(&mirror, &["add", "-A"]);
            git(&mirror, &["commit", "-q", "-m", "unrelated"]);
        }
        if step.get("baseline").is_some() {
            let marker = r#"{"version":1,"mergedCommit":"x","reconciledAt":"y"}"#;
            fs::write(mirror.join(".git/coc-reconciled.json"), marker).unwrap();
        }
        match step.get("reject") {
            Some(Value::Null) => {
                let _ = fs::remove_file(&hook);
            }
            Some(refs) => {
                let refs = refs.as_str().unwrap();
                let script = format!(
                    "#!/bin/sh\nwhile read -r old new ref; do case \"$ref\" in {refs}) exit 1;; esac; done\n"
                );
                coc_base::programs::write_program(&hook, script).unwrap();
            }
            None => {}
        }
        if let Some(to) = step.get("url") {
            url = to.as_str().map_or(remote.clone(), |name| root.join(name));
        }
        if let Some(name) = step.get("move") {
            std::os::unix::fs::symlink(&remote, root.join(name.as_str().unwrap())).unwrap();
        }
        match step.get("lock") {
            Some(Value::Null) => {
                let _ = fs::remove_file(&lock);
            }
            Some(holder) => {
                let holder = match holder.as_str().unwrap() {
                    "self" => std::process::id().to_string(),
                    other => other.to_owned(),
                };
                fs::create_dir_all(lock.parent().unwrap()).unwrap();
                fs::write(&lock, holder).unwrap();
            }
            None => {}
        }
        if step.get("sync").is_none() {
            continue;
        }

        let job = SyncJob {
            sync_repo_dir: mirror.clone(),
            local_dir: notes.clone(),
            lock_path: lock.clone(),
            git_remote: url.to_str().unwrap().to_owned(),
            hostname: HOST_NAME.into(),
            push_pending: status["pushPending"].as_bool().unwrap(),
            earlier_git_wait: EARLIER_GIT_WAIT,
        };
        // The generator's engine is rebuilt with each AI mode.
        let mut host = TestHost {
            normal: &normal,
            ai: ai.clone(),
            status: &mut status,
            logs: vec![],
            prompts: vec![],
        };
        sync(&job, &mut host);
        let (logs, prompts) = (host.logs, host.prompts);

        let marker = |name: &str| {
            fs::read_to_string(mirror.join(".git").join(name))
                .map_or(Value::Null, |text| normal.text(&text).into())
        };
        let has_head = !git(&remote, &["for-each-ref", "refs/heads"]).is_empty();
        let (mut tree, mut history, mut head) = (Value::Null, vec![], String::new());
        if has_head {
            head = git_text(&remote, &["rev-parse", "HEAD"]).trim().to_owned();
            let mut files = Map::new();
            for path in git_text(&remote, &["ls-tree", "-r", "--name-only", "-z", "HEAD"])
                .split('\0')
                .filter(|p| !p.is_empty())
            {
                let blob = git(&remote, &["show", &format!("HEAD:{path}")]);
                files.insert(path.to_owned(), show(&blob).into());
            }
            tree = Value::Object(files);
            history = git_text(&remote, &["log", "--format=%P%x00%B%x01", "HEAD"])
                .split('\u{1}')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|entry| {
                    let (parents, body) = entry.split_once('\0').unwrap_or(("", entry));
                    let count = parents.split_whitespace().count();
                    // A root commit prints an empty parent list.
                    let body = body.trim_start_matches('\0');
                    format!("{count} {}", normal.text(body.trim()))
                })
                .collect();
        }
        let tags: Vec<String> =
            git_text(&remote, &["tag", "-l"]).lines().map(|t| normal.text(t)).collect();
        let local = if notes.exists() {
            let mut files = Map::new();
            read_folder(&notes, "", &mut files);
            Value::Object(files)
        } else {
            Value::Null
        };
        let landed = match &status["reconcileReport"] {
            Value::Null => Value::Null,
            report => (report["mergedCommit"].as_str() == Some(&head)).into(),
        };
        let actual = json!({
            "logs": logs,
            "prompts": prompts,
            "status": normal.value(&Value::Object(status.clone())),
            "landed": landed,
            "local": local,
            "remote": tree,
            "history": history,
            "tags": tags,
            "baseline": marker("coc-reconciled.json"),
            "resolution": marker("coc-last-resolution.json"),
            "locked": lock.exists(),
        });
        let expected = expected.next().unwrap();
        for (field, value) in expected.as_object().unwrap() {
            assert_eq!(&actual[field], value, "{name}: {field} after {:#}", json!(actual["logs"]));
        }
    }
    assert!(expected.next().is_none());
}

/// The identity and defaults the golden was recorded with.
fn git_config(dir: &Path) {
    let config = dir.join("gitconfig");
    fs::write(
        &config,
        "[user]\nname = Sync Test\nemail = sync-test@example.test\n[init]\ndefaultBranch = main\n\
         [core]\nautocrlf = false\n[commit]\ngpgsign = false\n[gc]\nauto = 0\n",
    )
    .unwrap();
    std::env::set_var("GIT_CONFIG_GLOBAL", config);
    std::env::set_var("GIT_CONFIG_NOSYSTEM", "1");
    std::env::set_var("GIT_TERMINAL_PROMPT", "0");
}

#[test]
fn syncs_like_the_typescript_did() {
    let home = tempfile::tempdir().unwrap();
    // The process environment is shared, so everything that needs git runs in
    // this one test.
    git_config(home.path());

    let golden = fixture("sync_run/golden.json");
    let cases = golden.as_array().unwrap();
    assert!(cases.len() >= 60);
    let next = AtomicUsize::new(0);
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| loop {
                let index = next.fetch_add(1, Ordering::Relaxed);
                let Some(case) = cases.get(index) else {
                    break;
                };
                let root = home.path().join(format!("s{index}"));
                fs::create_dir(&root).unwrap();
                replay(case, &root.canonicalize().unwrap());
            });
        }
    });

    conflicts_in_names_git_quotes_are_resolved(home.path());
    notes_saved_during_a_sync_are_kept(home.path());
    notes_saved_during_a_reconcile_are_kept(home.path());
    remote_changes_arrive_while_a_note_is_saved_here(home.path());
    a_push_right_before_the_pull_arrives(home.path());
    a_base_that_cannot_be_read_stops_the_sync(home.path());
    the_same_line_changed_on_both_sides_keeps_both(home.path());
    for (name, then) in
        [("stopped-before-push", Then::StopBefore), ("stopped-after-push", Then::StopAfter)]
    {
        a_sync_stopped_at_its_push_loses_nothing(home.path(), name, then);
    }
    a_sync_stopped_in_its_copy_back_loses_nothing(home.path());
    a_merge_stopped_before_its_copy_back_loses_nothing(home.path());
    a_marker_naming_a_lost_commit_merges_both_sides(home.path());
    a_sync_killed_during_its_push_loses_nothing(home.path(), "killed-in-push", false);
    a_sync_killed_during_its_push_loses_nothing(home.path(), "killed-marker-cut", true);
    an_earlier_git_still_running_stops_the_sync(home.path());
}

const KILLED_SYNC_ROOT: &str = "COC_TEST_KILLED_SYNC_ROOT";

/// The sync [`SyncWorld::kill_during_push`] kills, in a process of its own
/// (this test binary again). Does nothing in a normal test run.
#[test]
fn a_sync_to_be_killed() {
    let Ok(root) = std::env::var(KILLED_SYNC_ROOT) else { return };
    let mut world = SyncWorld::open(PathBuf::from(root));
    let logs = world.sync_with(vec![]);
    panic!("the push was meant to hang until the process is killed: {logs:?}");
}

/// What an injected step does with the git command it waits for.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Then {
    Run,
    Fail,
    /// CoC stops just before the command: the sync ends there (a panic the
    /// test catches).
    StopBefore,
    /// CoC stops just after the command.
    StopAfter,
}

/// One step injected into the mirror's git: `during` runs just before the
/// first command that names `command` (a person saving notes, another
/// device pushing), which then runs, fails or stops the sync.
struct Step<'a> {
    command: &'static str,
    then: Then,
    during: Option<Box<dyn FnOnce() + 'a>>,
}

fn step<'a>(command: &'static str, then: Then, during: impl FnOnce() + 'a) -> Step<'a> {
    Step { command, then, during: Some(Box::new(during)) }
}

fn at(command: &'static str, then: Then) -> Step<'static> {
    Step { command, then, during: None }
}

/// The mirror's git with [`Step`]s injected.
struct During<'a, R: SyncGitRunner> {
    git: R,
    steps: Vec<Step<'a>>,
}

impl<R: SyncGitRunner> SyncGitRunner for During<'_, R> {
    fn run(&mut self, args: &[String]) -> Result<String, String> {
        let names = |step: &Step| args.iter().any(|arg| arg == step.command);
        let Some(index) = self.steps.iter().position(names) else {
            return self.git.run(args);
        };
        let step = self.steps.remove(index);
        if let Some(during) = step.during {
            during();
        }
        match step.then {
            Then::Run => self.git.run(args),
            Then::Fail => Err(format!("git {} failed: unable to access the remote", step.command)),
            Then::StopBefore => panic!("CoC stopped before git {}", step.command),
            Then::StopAfter => {
                let ran = self.git.run(args);
                panic!("CoC stopped after git {}: {ran:?}", step.command)
            }
        }
    }

    fn file_bytes(&mut self, rev: &str, path: &str) -> Result<Option<Vec<u8>>, String> {
        self.git.file_bytes(rev, path)
    }
}

/// A notes folder, its mirror and a bare remote under `root`, synced by
/// [`SyncWorld::sync`].
struct SyncWorld {
    root: PathBuf,
    remote: PathBuf,
    notes: PathBuf,
    mirror: PathBuf,
    normal: Normal,
    status: Map<String, Value>,
    /// How long a sync waits for a git an earlier sync started.
    git_wait: Duration,
}

impl SyncWorld {
    fn new(home: &Path, name: &str) -> Self {
        let root = home.join(name);
        fs::create_dir(&root).unwrap();
        let root = root.canonicalize().unwrap();
        git(&root, &["init", "--bare", "-q", "remote.git"]);
        Self::open(root)
    }

    /// The world set up under `root` (by another process too).
    fn open(root: PathBuf) -> Self {
        let remote = root.join("remote.git");
        let status = json!({
            "inProgress": false, "lastSyncTime": null, "lastError": null, "enabled": false,
            "reconcileInProgress": false, "reconcileReport": null, "pushPending": false,
            "lastPushError": null, "lastResolution": null,
        });
        SyncWorld {
            normal: Normal::new(&root),
            notes: root.join("notes"),
            mirror: root.join("mirror"),
            remote,
            root,
            status: status.as_object().unwrap().clone(),
            git_wait: EARLIER_GIT_WAIT,
        }
    }

    /// One sync that ends without an error; `during` runs just before its
    /// first push. Answers the log.
    fn sync(&mut self, during: Option<Box<dyn FnOnce() + '_>>) -> Vec<String> {
        let steps =
            during.map(|during| Step { command: "push", then: Then::Run, during: Some(during) });
        let logs = self.sync_with(steps.into_iter().collect());
        assert_eq!(self.status["lastError"], Value::Null, "{logs:?}");
        logs
    }

    /// A sync that CoC stops at one of `steps`.
    fn stopped(&mut self, steps: Vec<Step<'_>>) {
        let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.sync_with(steps)));
        assert!(ran.is_err(), "the sync was not stopped: {:?}", ran.ok());
    }

    /// One sync with `steps` injected into its git. Answers the log.
    fn sync_with(&mut self, steps: Vec<Step<'_>>) -> Vec<String> {
        let job = SyncJob {
            sync_repo_dir: self.mirror.clone(),
            local_dir: self.notes.clone(),
            lock_path: self.root.join("mirror.lock"),
            git_remote: self.remote.to_str().unwrap().to_owned(),
            hostname: HOST_NAME.into(),
            push_pending: false,
            earlier_git_wait: self.git_wait,
        };
        let mut host = TestHost {
            normal: &self.normal,
            ai: None,
            status: &mut self.status,
            logs: vec![],
            prompts: vec![],
        };
        let dir = self.mirror.to_str().unwrap();
        let machine = Host::current();
        let route = Route::from_context(machine.resolve_context(Some(dir)), None);
        let repo = RepoGit::new(dir, route, &ProcessSpawner, None, machine);
        let mut runner = During { git: MirrorRunner::new(&repo), steps };
        run_sync(&mut runner, &mut host, &job);
        host.logs
    }

    /// Run one sync in a process of its own and kill it (SIGKILL) while its
    /// push waits in the remote's `pre-receive` hook. The git push outlives
    /// it, held by the hook until the answered file is written; the hook then
    /// refuses the push: a push cut off by a kill never lands.
    fn kill_during_push(&self) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let (pushing, release) = (self.root.join("pushing"), self.root.join("release"));
        let hooks = self.remote.join("hooks");
        fs::create_dir_all(&hooks).unwrap();
        let hook = hooks.join("pre-receive");
        let script = format!(
            "#!/bin/sh\ncat >/dev/null\n: > '{}'\nwhile [ ! -e '{}' ]; do sleep 0.05; done\nexit 1\n",
            pushing.display(),
            release.display(),
        );
        fs::write(&hook, script).unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();

        let mut sync = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "a_sync_to_be_killed", "--nocapture"])
            .env(KILLED_SYNC_ROOT, &self.root)
            .spawn()
            .unwrap();
        let started = Instant::now();
        while !pushing.exists() {
            if let Some(status) = sync.try_wait().unwrap() {
                panic!("the sync ended before its push: {status}");
            }
            assert!(started.elapsed() < Duration::from_secs(120), "the sync never pushed");
            std::thread::sleep(Duration::from_millis(50));
        }
        sync.kill().unwrap();
        sync.wait().unwrap();
        // The running hook has its script; the next push runs none.
        fs::remove_file(&hook).unwrap();
        release
    }

    /// The gits entered as running in the mirror.
    fn entered_gits(&self) -> usize {
        fs::read_dir(self.root.join("mirror.git-running")).map_or(0, Iterator::count)
    }

    fn push_from_another_device(&self, files: &Value) {
        push_from_another_device(&self.root, &self.remote, files);
    }

    fn last_error(&self) -> String {
        self.status["lastError"].as_str().unwrap_or_default().to_owned()
    }

    /// The notes folder: every file and its text.
    fn notes(&self) -> Value {
        let mut files = Map::new();
        read_folder(&self.notes, "", &mut files);
        Value::Object(files)
    }

    /// The remote's notes at its HEAD: every file and its text.
    fn remote_notes(&self) -> Value {
        let names = git_text(&self.remote, &["ls-tree", "-r", "--name-only", "HEAD"]);
        let files = names.lines().map(|name| {
            let text = git_text(&self.remote, &["show", &format!("HEAD:{name}")]);
            (name.to_owned(), Value::String(text))
        });
        Value::Object(files.collect())
    }
}

/// Another device commits `files` to `remote`, from a clone under `root`.
fn push_from_another_device(root: &Path, remote: &Path, files: &Value) {
    let other = root.join("other");
    let _ = fs::remove_dir_all(&other);
    git(root, &["clone", "-q", remote.to_str().unwrap(), other.to_str().unwrap()]);
    write_files(&other, files);
    git(&other, &["add", "-A"]);
    git(&other, &["commit", "-q", "-m", "from another device"]);
    git(&other, &["push", "-q", "origin", "HEAD"]);
}

/// A note saved, created or deleted while a sync runs (between its copy out
/// and its copy back) is neither overwritten nor brought back. A note changed
/// here and by the pull holds both changes, merged from the copied-out text.
/// The next sync sends all of it to the remote.
fn notes_saved_during_a_sync_are_kept(home: &Path) {
    let mut world = SyncWorld::new(home, "saved-during-sync");
    let base = "one\ntwo\nthree\nfour\nfive\n";
    write_files(
        &world.notes,
        &json!({
            "unchanged.md": "as it was\n", "changed-here.md": base, "both.md": base,
            "deleted-here.md": "deleted here\n",
        }),
    );
    world.sync(None);
    world.push_from_another_device(&json!({ "both.md": "ONE\ntwo\nthree\nfour\nfive\n" }));

    let notes = world.notes.clone();
    let logs = world.sync(Some(Box::new(move || {
        write_files(
            &notes,
            &json!({
                "changed-here.md": "one\ntwo\nthree\nfour\nfive\nsaved during the sync\n",
                "both.md": "one\ntwo\nthree\nfour\nFIVE here\n",
                "deleted-here.md": null,
                "new-here.md": "new here\n",
            }),
        );
    })));

    let expected = json!({
        "unchanged.md": "as it was\n",
        "changed-here.md": "one\ntwo\nthree\nfour\nfive\nsaved during the sync\n",
        "both.md": "ONE\ntwo\nthree\nfour\nFIVE here\n",
        "new-here.md": "new here\n",
    });
    assert_eq!(world.notes(), expected, "{logs:?}");
    assert!(logs.iter().any(|line| line.contains("Combined both.md")), "{logs:?}");

    // Nothing changed meanwhile: the next sync takes nothing back.
    world.sync(None);
    assert_eq!(world.notes(), expected);
    assert_eq!(world.remote_notes(), expected);
}

/// The same for the first sync with a remote that already has notes: a note
/// saved or created while the merge is pushed stays as saved, and the next
/// sync sends it.
fn notes_saved_during_a_reconcile_are_kept(home: &Path) {
    let mut world = SyncWorld::new(home, "saved-during-reconcile");
    world.push_from_another_device(&json!({ "remote.md": "from the remote\n" }));
    write_files(&world.notes, &json!({ "local.md": "from here\n" }));

    let notes = world.notes.clone();
    let logs = world.sync(Some(Box::new(move || {
        write_files(
            &notes,
            &json!({ "local.md": "saved during the merge\n", "new-here.md": "new here\n" }),
        );
    })));

    let expected = json!({
        "local.md": "saved during the merge\n",
        "new-here.md": "new here\n",
        "remote.md": "from the remote\n",
    });
    assert!(logs.iter().any(|line| line.contains("Initial reconcile")), "{logs:?}");
    assert_eq!(world.notes(), expected, "{logs:?}");
    world.sync(None);
    assert_eq!(world.notes(), expected);
    assert_eq!(world.remote_notes(), expected);
}

/// Git prints `"My not\303\251.md"` for such a name. The TypeScript took the
/// quoted text for the path, could not resolve it, and every later sync
/// failed on the unfinished merge.
fn conflicts_in_names_git_quotes_are_resolved(home: &Path) {
    let steps = json!([
        { "local": { "My noté.md": "one\n" } }, { "sync": true },
        { "remote": { "My noté.md": "there\n" } }, { "local": { "My noté.md": "here\n" } },
    ]);
    let root = home.join("quoted");
    fs::create_dir(&root).unwrap();
    let root = root.canonicalize().unwrap();
    let case = json!({ "name": "quoted", "steps": steps, "syncs": [{}] });
    replay(&case, &root);

    let normal = Normal::new(&root);
    let mut status = json!({
        "inProgress": false, "lastSyncTime": null, "lastError": null, "pushPending": false,
        "lastPushError": null, "lastResolution": null,
    })
    .as_object()
    .unwrap()
    .clone();
    let mut host =
        TestHost { normal: &normal, ai: None, status: &mut status, logs: vec![], prompts: vec![] };
    let job = SyncJob {
        sync_repo_dir: root.join("data/sync/my-work"),
        local_dir: root.join("data/repos/my_work/notes"),
        lock_path: root.join("data/sync/my-work.lock"),
        git_remote: root.join("remote.git").to_str().unwrap().to_owned(),
        hostname: HOST_NAME.into(),
        push_pending: false,
        earlier_git_wait: EARLIER_GIT_WAIT,
    };
    sync(&job, &mut host);
    assert_eq!(status["lastError"], Value::Null);
    assert_eq!(
        status["lastResolution"]["files"],
        json!([{ "path": "My noté.md", "strategy": "simple" }])
    );
    let merged = "here\n\nthere\n";
    assert_eq!(fs::read_to_string(job.local_dir.join("My noté.md")).unwrap(), merged);
    assert_eq!(git(&root.join("remote.git"), &["show", "HEAD:My noté.md"]), merged.as_bytes());
}

fn write_tree(dir: &Path, entries: &Value) {
    fs::create_dir_all(dir).unwrap();
    let entries = entries.as_array().unwrap();
    let stamp = |path: &Path, entry: &Value| {
        if let Some(ms) = entry["mtimeMs"].as_f64() {
            let time = std::time::UNIX_EPOCH + std::time::Duration::from_secs_f64(ms / 1000.0);
            let file = fs::File::open(path).unwrap();
            file.set_times(fs::FileTimes::new().set_accessed(time).set_modified(time)).unwrap();
        }
    };
    for entry in entries {
        let path = dir.join(entry["name"].as_str().unwrap());
        if entry["isDir"] == true {
            match &entry["children"] {
                Value::Null => write_tree(&path, &json!([])),
                children => write_tree(&path, children),
            }
        } else {
            let content = entry["content"].as_str().unwrap_or("");
            fs::write(&path, STANDARD.decode(content).unwrap()).unwrap();
            stamp(&path, entry);
        }
    }
    // Folder times last: writing a child changes its parent's.
    for entry in entries.iter().filter(|e| e["isDir"] == true) {
        stamp(&dir.join(entry["name"].as_str().unwrap()), entry);
    }
}

/// The tree pairs the planner's golden verified on a real disk, through the
/// snapshot, the plan and the copy: the same calls in the same order.
#[test]
fn copies_trees_with_the_calls_the_typescript_made() {
    let home = tempfile::tempdir().unwrap();
    let probe = home.path().join("probe");
    fs::write(&probe, "").unwrap();
    if home.path().join("PROBE").exists() {
        // Recorded on a case-sensitive disk.
        return;
    }
    let golden = fixture("sync_mirror/golden.json");
    let mut replayed = 0;
    for case in golden["mirror"].as_array().unwrap() {
        if case["diskVerified"] != true {
            continue;
        }
        replayed += 1;
        let root = home.path().join(format!("c{replayed}"));
        let (src, dest) = (root.join("src"), root.join("dest"));
        for (dir, tree) in [(&src, &case["src"]), (&dest, &case["dest"])] {
            if !tree.is_null() {
                write_tree(dir, tree);
            }
        }
        let rel = |path: &Path| path.strip_prefix(&root).unwrap().to_str().unwrap().to_owned();
        let mut log = Vec::new();
        let ignore: Vec<String> = serde_json::from_value(case["ignore"].clone()).unwrap();
        let deletes = if case["mirrorDeletes"] == true {
            Deletes::Mirror { preserve_newer_than_ms: case["preserveNewerThanMs"].as_f64() }
        } else {
            Deletes::None
        };
        let copied = copy_tree(&src, &dest, &ignore, deletes, &mut |call| {
            log.push(match call {
                DiskCall::Mkdir(p) => format!("mkdir {}", rel(p)),
                DiskCall::RemoveDir(p) => format!("rm {}", rel(p)),
                DiskCall::Unlink(p) => format!("unlink {}", rel(p)),
                DiskCall::Copy(a, b) => format!("copy {} -> {}", rel(a), rel(b)),
                DiskCall::SetTimes(p) => format!("utimes {}", rel(p)),
            });
        })
        .unwrap();
        assert_eq!(json!(log), case["log"], "{}", case["name"]);
        assert_eq!(json!(copied), case["copied"], "{}", case["name"]);
    }
    assert!(replayed >= 40);
}

/// The two directions the sync uses, over what `.git` and `.lock` hold.
#[test]
fn a_copy_never_touches_ignored_names() {
    let home = tempfile::tempdir().unwrap();
    let (notes, repo): (PathBuf, PathBuf) = (home.path().join("notes"), home.path().join("repo"));
    write_files(&notes, &json!({ "a.md": "a" }));
    write_files(
        &repo,
        &json!({ ".git/HEAD": "ref", ".lock": "1", "sub/.git/x": "y", "b.md": "b" }),
    );
    let all = Deletes::Mirror { preserve_newer_than_ms: None };
    let ignore = coc_native_core::notes_sync::files::ignore_names();
    copy_tree(&notes, &repo, &ignore, all, &mut |_| {}).unwrap();
    assert!(repo.join(".git/HEAD").exists() && repo.join(".lock").exists());
    assert!(!repo.join("b.md").exists());
    copy_tree(&repo, &notes, &ignore, all, &mut |_| {}).unwrap();
    assert!(!notes.join(".git").exists() && !notes.join(".lock").exists());
}

/// A note writer's temporary file, still being written or left by a crash, is
/// not a note: a copy neither brings it across nor deletes it, the reconcile
/// scan skips it, and staging the mirror leaves it out. The names come from
/// `notes_fs::note_temp_path`.
#[test]
fn note_temporary_files_are_never_copied_or_committed() {
    let home = tempfile::tempdir().unwrap();
    let (notes, repo): (PathBuf, PathBuf) = (home.path().join("notes"), home.path().join("repo"));
    let notes_temp = format!("sub/.a.md.1{NOTE_TEMP_SUFFIX}");
    let repo_temp = format!("sub/.b.md.2{NOTE_TEMP_SUFFIX}");
    write_files(&notes, &json!({ "sub/a.md": "a", (notes_temp.clone()): "half of a" }));
    write_files(&repo, &json!({ "sub/b.md": "b", (repo_temp.clone()): "half of b" }));
    let all = Deletes::Mirror { preserve_newer_than_ms: None };
    let ignore = coc_native_core::notes_sync::files::ignore_names();

    copy_tree(&notes, &repo, &ignore, all, &mut |_| {}).unwrap();
    assert!(repo.join("sub/a.md").exists() && !repo.join("sub/b.md").exists());
    assert!(!repo.join(&notes_temp).exists() && repo.join(&repo_temp).exists());

    copy_tree(&repo, &notes, &ignore, all, &mut |_| {}).unwrap();
    assert!(notes.join(&notes_temp).exists(), "a save in progress lost its file");
    assert!(!notes.join(&repo_temp).exists());

    let scanned = coc_native_core::notes_sync::reconcile::scan_tree(&notes, &ignore).unwrap();
    let scanned: Vec<&str> = scanned.iter().map(|(path, _)| path.as_str()).collect();
    assert_eq!(scanned, ["sub/a.md"]);

    git(&repo, &["init", "-q"]);
    let dir = repo.to_str().unwrap();
    let machine = Host::current();
    let route = Route::from_context(machine.resolve_context(Some(dir)), None);
    let mirror = RepoGit::new(dir, route, &ProcessSpawner, None, machine);
    let mut runner = MirrorRunner::new(&mirror);
    assert!(SyncGit::new(&mut runner).stage_all(&ignore).unwrap());
    assert_eq!(git_text(&repo, &["diff", "--cached", "--name-only"]), "sub/a.md\n");
}

/// A note changed only on the remote arrives here and one deleted there
/// disappears here, while an unrelated note is saved here during the sync;
/// after the next sync the remote holds all of it.
fn remote_changes_arrive_while_a_note_is_saved_here(home: &Path) {
    let mut world = SyncWorld::new(home, "remote-changes-arrive");
    write_files(
        &world.notes,
        &json!({ "changed-there.md": "old\n", "deleted-there.md": "doomed\n", "mine.md": "mine\n" }),
    );
    world.sync(None);
    world.push_from_another_device(
        &json!({ "changed-there.md": "new from there\n", "deleted-there.md": null }),
    );

    let notes = world.notes.clone();
    let logs = world.sync(Some(Box::new(move || {
        write_files(&notes, &json!({ "mine.md": "mine, saved during the sync\n" }));
    })));

    let expected = json!({
        "changed-there.md": "new from there\n",
        "mine.md": "mine, saved during the sync\n",
    });
    assert_eq!(world.notes(), expected, "{logs:?}");
    world.sync(None);
    assert_eq!(world.notes(), expected);
    assert_eq!(world.remote_notes(), expected);
}

/// Another device pushes right before the pull runs, after the local commit:
/// the pull takes its change, it arrives here, and it is still on the remote
/// after the next sync.
fn a_push_right_before_the_pull_arrives(home: &Path) {
    let mut world = SyncWorld::new(home, "push-before-pull");
    write_files(&world.notes, &json!({ "a.md": "a\n", "b.md": "b\n" }));
    world.sync(None);
    write_files(&world.notes, &json!({ "a.md": "a, changed here\n" }));

    let (root, remote) = (world.root.clone(), world.remote.clone());
    let logs = world.sync_with(vec![step("pull", Then::Run, move || {
        push_from_another_device(&root, &remote, &json!({ "b.md": "b, changed there\n" }));
    })]);

    assert_eq!(world.status["lastError"], Value::Null, "{logs:?}");
    let expected = json!({ "a.md": "a, changed here\n", "b.md": "b, changed there\n" });
    assert_eq!(world.notes(), expected, "{logs:?}");
    world.sync(None);
    assert_eq!(world.notes(), expected);
    assert_eq!(world.remote_notes(), expected);
}

/// Reading a base fails: the sync ends with an error before any note here
/// changes, and the next sync takes the remote's change and keeps the one
/// saved here.
fn a_base_that_cannot_be_read_stops_the_sync(home: &Path) {
    let mut world = SyncWorld::new(home, "base-unreadable");
    write_files(&world.notes, &json!({ "a.md": "a\n", "b.md": "b\n" }));
    world.sync(None);
    world.push_from_another_device(&json!({ "a.md": "a, changed there\n" }));
    write_files(&world.notes, &json!({ "b.md": "b, changed here\n" }));

    let logs = world.sync_with(vec![at("hash-object", Then::Fail)]);

    let error = world.last_error();
    assert!(error.starts_with("Could not read what this sync copied out"), "{error} {logs:?}");
    let before = json!({ "a.md": "a\n", "b.md": "b, changed here\n" });
    assert_eq!(world.notes(), before);

    world.sync(None);
    let expected = json!({ "a.md": "a, changed there\n", "b.md": "b, changed here\n" });
    assert_eq!(world.notes(), expected);
    assert_eq!(world.remote_notes(), expected);
}

/// The same line changed here during the sync and on the remote: the note
/// holds both lines afterwards, and no conflict markers.
fn the_same_line_changed_on_both_sides_keeps_both(home: &Path) {
    let mut world = SyncWorld::new(home, "same-line");
    write_files(&world.notes, &json!({ "note.md": "one\ntwo\nthree\nfour\n" }));
    world.sync(None);
    world.push_from_another_device(&json!({ "note.md": "one\ntwo\nthree (there)\nfour\n" }));

    let notes = world.notes.clone();
    let logs = world.sync(Some(Box::new(move || {
        write_files(&notes, &json!({ "note.md": "one\ntwo\nthree (here)\nfour\n" }));
    })));

    let note = fs::read_to_string(world.notes.join("note.md")).unwrap();
    assert!(note.contains("three (here)") && note.contains("three (there)"), "{note} {logs:?}");
    for marker in ["<<<<<<<", "=======", ">>>>>>>", "|||||||"] {
        assert!(!note.contains(marker), "{note}");
    }
    assert!(note.starts_with("one\ntwo\n") && note.ends_with("four\n"), "{note}");
    world.sync(None);
    assert_eq!(world.remote_notes(), json!({ "note.md": note }));
}

/// The other device changed `a.md`, this one `b.md`; both changes must be
/// here and on the remote.
fn changed_on_both_devices(home: &Path, name: &str) -> SyncWorld {
    let mut world = SyncWorld::new(home, name);
    write_files(&world.notes, &json!({ "a.md": "a\n", "b.md": "b\n" }));
    world.sync(None);
    world.push_from_another_device(&json!({ "a.md": "a, changed there\n" }));
    write_files(&world.notes, &json!({ "b.md": "b, changed here\n" }));
    world
}

/// CoC stops just before the push (the mirror has pulled, the notes folder
/// has not) or just after it (the remote has this sync's merge too). The
/// next sync must not put this device's old `a.md` over the pulled one.
fn a_sync_stopped_at_its_push_loses_nothing(home: &Path, name: &str, then: Then) {
    let mut world = changed_on_both_devices(home, name);
    world.stopped(vec![at("push", then)]);
    assert_eq!(world.notes(), json!({ "a.md": "a\n", "b.md": "b, changed here\n" }));

    let logs = world.sync(None);

    assert!(logs.iter().any(|line| line.contains("last sync stopped")), "{logs:?}");
    let expected = json!({ "a.md": "a, changed there\n", "b.md": "b, changed here\n" });
    assert_eq!(world.notes(), expected, "{logs:?}");
    assert_eq!(world.remote_notes(), expected);
    world.sync(None);
    assert_eq!(world.notes(), expected);
    assert_eq!(world.remote_notes(), expected);
}

/// CoC stops in the middle of the copy back: at the merge of a note changed
/// on both sides, other pulled notes possibly taken already.
fn a_sync_stopped_in_its_copy_back_loses_nothing(home: &Path) {
    let mut world = changed_on_both_devices(home, "stopped-in-copy-back");
    write_files(&world.notes, &json!({ "m.md": "1\n2\n3\n4\n5\n" }));
    world.sync(None);
    world.push_from_another_device(&json!({ "m.md": "ONE\n2\n3\n4\n5\n" }));

    let notes = world.notes.clone();
    world.stopped(vec![
        step("push", Then::Run, move || {
            write_files(&notes, &json!({ "m.md": "1\n2\n3\n4\nFIVE\n" }));
        }),
        at("merge-file", Then::StopBefore),
    ]);
    assert_eq!(fs::read_to_string(world.notes.join("m.md")).unwrap(), "1\n2\n3\n4\nFIVE\n");

    let logs = world.sync(None);

    let expected = json!({
        "a.md": "a, changed there\n",
        "b.md": "b, changed here\n",
        "m.md": "ONE\n2\n3\n4\nFIVE\n",
    });
    assert_eq!(world.notes(), expected, "{logs:?}");
    assert_eq!(world.remote_notes(), expected);
}

/// CoC stops the first merge with a remote that already has notes after its
/// push and before its copy back: the next sync merges again and loses
/// nothing.
fn a_merge_stopped_before_its_copy_back_loses_nothing(home: &Path) {
    let mut world = SyncWorld::new(home, "merge-stopped");
    world.push_from_another_device(&json!({ "remote.md": "from the remote\n" }));
    write_files(&world.notes, &json!({ "local.md": "from here\n" }));
    // `-u` names the branch push, after the backup tag's.
    world.stopped(vec![at("-u", Then::StopAfter)]);
    assert_eq!(world.notes(), json!({ "local.md": "from here\n" }));

    let logs = world.sync(None);

    assert!(logs.iter().any(|line| line.contains("Initial reconcile")), "{logs:?}");
    let expected = json!({ "local.md": "from here\n", "remote.md": "from the remote\n" });
    assert_eq!(world.notes(), expected, "{logs:?}");
    assert_eq!(world.remote_notes(), expected);
    world.sync(None);
    assert_eq!(world.notes(), expected);
}

/// A marker naming a commit the mirror does not have: no copy out over the
/// pulled notes; the merge with the remote keeps both sides.
fn a_marker_naming_a_lost_commit_merges_both_sides(home: &Path) {
    let mut world = changed_on_both_devices(home, "marker-lost-commit");
    world.stopped(vec![at("push", Then::StopBefore)]);
    let marker = world.mirror.join(".git/coc-copy-back-pending");
    assert!(marker.exists());
    fs::write(&marker, format!("{}\n", "0123456789".repeat(4))).unwrap();

    let logs = world.sync(None);

    assert!(logs.iter().any(|line| line.contains("did not finish")), "{logs:?}");
    let a = fs::read_to_string(world.notes.join("a.md")).unwrap();
    assert!(a.contains("a, changed there"), "{a} {logs:?}");
    let b = fs::read_to_string(world.notes.join("b.md")).unwrap();
    assert!(b.contains("b, changed here"), "{b} {logs:?}");
    world.sync(None);
    assert_eq!(world.remote_notes(), world.notes());
    assert!(!marker.exists());
}

/// CoC killed during its push, as a real process: the other device changed
/// `a.md`, this one `b.md`. The killed sync leaves its sync lock file with
/// its process id, a push that never landed, and its marker; the test adds
/// what a kill at another moment leaves: git's `index.lock` and a marker
/// written halfway (`cut_marker`: the marker itself, else the temporary file
/// it is written through). None of it may block the next sync or make it
/// copy this device's old `a.md` over the pulled one.
fn a_sync_killed_during_its_push_loses_nothing(home: &Path, name: &str, cut_marker: bool) {
    let mut world = changed_on_both_devices(home, name);
    let release = world.kill_during_push();
    assert_eq!(world.entered_gits(), 1, "the git push the killed sync started");
    let git = world.mirror.join(".git");
    let marker = git.join("coc-copy-back-pending");
    let commit = fs::read_to_string(&marker).unwrap();
    assert!(world.root.join("mirror.lock").exists(), "the killed sync's lock is gone");
    assert_eq!(world.notes(), json!({ "a.md": "a\n", "b.md": "b, changed here\n" }));
    assert_eq!(world.remote_notes(), json!({ "a.md": "a, changed there\n", "b.md": "b\n" }));
    fs::write(git.join("index.lock"), "").unwrap();
    let half = &commit.trim()[..20];
    let written_halfway =
        if cut_marker { marker.clone() } else { git.join("coc-copy-back-pending.tmp") };
    fs::write(written_halfway, half).unwrap();

    // The git push outlives the killed CoC until the hook lets it go: the
    // next sync must wait for it before it touches anything.
    let lets_go = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(1500));
        fs::write(release, "").unwrap();
    });
    let started = Instant::now();
    let logs = world.sync(None);
    lets_go.join().unwrap();

    assert!(started.elapsed() >= Duration::from_millis(1400), "{:?}", started.elapsed());
    let waited = logs.iter().any(|line| line.contains("Waited") && line.contains("earlier sync"));
    assert!(waited, "{logs:?}");
    assert_eq!(world.entered_gits(), 0);
    let removed = logs.iter().find(|line| line.contains("Removed git lock files"));
    assert!(removed.is_some_and(|line| line.contains("index.lock")), "{logs:?}");
    if cut_marker {
        // Not a commit: the merge with the remote runs, which keeps both
        // sides.
        assert!(logs.iter().any(|line| line.contains("did not finish")), "{logs:?}");
        let a = fs::read_to_string(world.notes.join("a.md")).unwrap();
        assert!(a.contains("a, changed there"), "{a} {logs:?}");
        let b = fs::read_to_string(world.notes.join("b.md")).unwrap();
        assert!(b.contains("b, changed here"), "{b} {logs:?}");
        world.sync(None);
        assert_eq!(world.remote_notes(), world.notes());
    } else {
        assert!(logs.iter().any(|line| line.contains("last sync stopped")), "{logs:?}");
        let expected = json!({ "a.md": "a, changed there\n", "b.md": "b, changed here\n" });
        assert_eq!(world.notes(), expected, "{logs:?}");
        assert_eq!(world.remote_notes(), expected);
    }
    for left in ["coc-copy-back-pending", "coc-copy-back-pending.tmp", "index.lock"] {
        assert!(!git.join(left).exists(), "{left}");
    }
    assert!(!world.root.join("mirror.lock").exists());
}

/// A git an earlier sync started still runs (a real long-running process,
/// entered the way the mirror's runner enters its gits): the sync waits,
/// then ends with a message and changes nothing, not even the leftover
/// `index.lock`. Once that process has ended, the next sync goes on.
fn an_earlier_git_still_running_stops_the_sync(home: &Path) {
    let mut world = changed_on_both_devices(home, "earlier-git-running");
    let mut earlier = Command::new("sleep").arg("120").spawn().unwrap();
    let record = RunningRecord::new(world.root.join("mirror.git-running"));
    record.add(earlier.id(), Path::new("sleep")).unwrap();
    let index_lock = world.mirror.join(".git/index.lock");
    fs::write(&index_lock, "").unwrap();
    let head = git_text(&world.mirror, &["rev-parse", "HEAD"]);
    world.git_wait = Duration::from_millis(500);

    let logs = world.sync_with(vec![]);

    let error = world.last_error();
    assert!(error.contains("still runs in the mirror after waiting"), "{error} {logs:?}");
    assert!(error.contains(&format!("sleep (process {})", earlier.id())), "{error}");
    assert!(index_lock.exists());
    assert_eq!(world.entered_gits(), 1);
    assert_eq!(git_text(&world.mirror, &["rev-parse", "HEAD"]), head);
    assert!(!world.mirror.join(".git/coc-copy-back-pending").exists());
    assert_eq!(world.notes(), json!({ "a.md": "a\n", "b.md": "b, changed here\n" }));
    assert_eq!(world.remote_notes(), json!({ "a.md": "a, changed there\n", "b.md": "b\n" }));

    earlier.kill().unwrap();
    earlier.wait().unwrap();
    world.git_wait = EARLIER_GIT_WAIT;
    let logs = world.sync(None);

    let expected = json!({ "a.md": "a, changed there\n", "b.md": "b, changed here\n" });
    assert_eq!(world.notes(), expected, "{logs:?}");
    assert_eq!(world.remote_notes(), expected);
    assert!(!index_lock.exists());
    assert_eq!(world.entered_gits(), 0);
}
