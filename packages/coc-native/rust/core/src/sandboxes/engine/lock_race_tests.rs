//! A new sandbox's fetch that loses a race with another git on the shared
//! clone (an agent's fetch or push in its own sandbox) is tried again after a
//! pause; any other failure is not. Time is paused, so no test waits.

use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use tokio::time::Instant;

use super::moving::tests::{git, remote, run};
use super::*;

const URL: &str = "https://github.com/acme/app";
const MOVED: &str =
    "error: cannot lock ref 'refs/remotes/origin/main': is at 49b3fb97 but expected 7e47f2a9";
const MOVED_NEWER_GIT: &str =
    "error: fetching ref refs/remotes/origin/main failed: incorrect old value provided";
const REF_LOCK: &str = "error: cannot lock ref 'refs/remotes/origin/main': Unable to create \
    '/data/sandboxes/repos/app.git/refs/remotes/origin/main.lock': File exists.\n\n\
    Another git process seems to be running in this repository";
const PACKED_LOCK: &str = "fatal: Unable to create \
    '/data/sandboxes/repos/app.git/packed-refs.lock': File exists.\n\n\
    Another git process seems to be running in this repository";
/// The sign-in the host gives for the repo, which fetches must keep.
const HEADER: &str = "AUTHORIZATION: basic made-up";
const OFFLINE: &str =
    "fatal: unable to access 'https://github.com/acme/app/': Could not resolve host: github.com";

/// Called before each fetch with its number (from 0) and folder; an answer is
/// the fetch's failure, nothing lets real git run.
type BeforeFetch = Box<dyn FnMut(usize, &Path) -> Option<String> + Send>;

struct RaceHost {
    records: Mutex<HashMap<String, Js>>,
    before_fetch: Mutex<BeforeFetch>,
    fetches: AtomicUsize,
    /// What real git's fetches said when they failed.
    failures: Mutex<Vec<String>>,
    /// The `env` each fetch was given.
    fetch_envs: Mutex<Vec<Vec<(String, String)>>>,
}

impl RaceHost {
    fn git(&self, args: &[Js]) -> ToolResult {
        let list = string_list(&args[0]);
        let cwd = PathBuf::from(args[1].js_string());
        let env = match args.get(2).map(|options| options.prop("env")) {
            Some(Js::Obj(env)) => env.iter().map(|(k, v)| (k.clone(), v.js_string())).collect(),
            _ => Vec::new(),
        };
        let fetch = list.first().is_some_and(|first| first == "fetch");
        if fetch {
            lock(&self.fetch_envs).push(env.clone());
            let attempt = self.fetches.fetch_add(1, Ordering::SeqCst);
            let failed = {
                let mut before_fetch = lock(&self.before_fetch);
                before_fetch(attempt, &cwd)
            };
            if let Some(message) = failed {
                return Err(ToolError::new(message));
            }
        }
        let list: Vec<&str> = list.iter().map(String::as_str).collect();
        run(&cwd, &list, &env).map(Js::Str).map_err(|error| {
            if fetch {
                lock(&self.failures).push(error.clone());
            }
            ToolError::new(error)
        })
    }
}

impl Host for RaceHost {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        let answer = match op {
            "settings" => Ok(Js::obj(vec![("maxSandboxes", Js::Num(10.0))])),
            "records" => Ok(Js::Arr(lock(&self.records).values().cloned().collect())),
            "record" => {
                Ok(lock(&self.records).get(&args[0].js_string()).cloned().unwrap_or(Js::Undef))
            }
            "putRecord" => {
                lock(&self.records).insert(text(&args[0], "id"), args[0].clone());
                Ok(Js::Undef)
            }
            "now" => Ok(Js::str("2026-01-01T00:00:00.000Z")),
            "credentialHeader" => Ok(Js::str(HEADER)),
            "git" => self.git(&args),
            _ => Ok(Js::Undef),
        };
        Box::pin(std::future::ready(answer))
    }
}

/// A remote, and a machine whose shared clone of it is already there, so a
/// new sandbox fetches.
struct Machine {
    engine: Engine<RaceHost>,
    dir: tempfile::TempDir,
    clone: PathBuf,
}

impl Machine {
    fn new(before_fetch: impl FnMut(usize, &Path) -> Option<String> + Send + 'static) -> Self {
        let dir = tempfile::tempdir().unwrap();
        remote(dir.path());
        let data = dir.path().join("data").to_string_lossy().into_owned();
        let clone = rules::clone_path(&join(&data, &["sandboxes"]), URL).unwrap();
        fs::create_dir_all(Path::new(&clone).parent().unwrap()).unwrap();
        let from = dir.path().join("remote").to_string_lossy().into_owned();
        git(dir.path(), &["clone", "-q", "--bare", &from, &clone]);
        let clone = PathBuf::from(clone);
        git(&clone, &["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
        git(&clone, &["fetch", "-q"]);
        let host = RaceHost {
            records: Mutex::default(),
            before_fetch: Mutex::new(Box::new(before_fetch)),
            fetches: AtomicUsize::new(0),
            failures: Mutex::default(),
            fetch_envs: Mutex::default(),
        };
        Machine { engine: Engine::new(data, host), dir, clone }
    }

    /// Start a sandbox and wait until it is ready or failed.
    async fn start(&self) -> Js {
        let repo = Js::obj(vec![("url", Js::str(URL))]);
        let request = Js::obj(vec![("title", Js::str("Fix it")), ("repos", Js::Arr(vec![repo]))]);
        let args = Js::obj(vec![("request", request), ("options", Js::obj(vec![]))]);
        let made = self.engine.call("acquire", args).await.unwrap();
        let id = text(&made, "id");
        self.engine.0.pending.wait(&id).await;
        self.engine.0.record(&id).await.unwrap().unwrap()
    }

    fn fetches(&self) -> usize {
        self.engine.0.host.fetches.load(Ordering::SeqCst)
    }

    fn remote(&self) -> PathBuf {
        self.dir.path().join("remote")
    }
}

/// The pauses before the first `tries - 1` new tries.
fn paused(tries: usize) -> Duration {
    Duration::from_millis(LOCK_RACE_PAUSES_MS.iter().take(tries - 1).sum())
}

#[tokio::test(start_paused = true)]
async fn a_fetch_that_lost_a_race_for_a_ref_or_lock_is_tried_again() {
    for message in [MOVED, MOVED_NEWER_GIT, REF_LOCK, PACKED_LOCK] {
        for failures in [1, 2] {
            let machine =
                Machine::new(move |attempt, _| (attempt < failures).then(|| message.to_owned()));
            let started = Instant::now();
            let sandbox = machine.start().await;
            assert_eq!(status(&sandbox), "ready", "{message} x{failures}: {sandbox:?}");
            assert_eq!(machine.fetches(), failures + 1, "{message}");
            assert!(started.elapsed() >= paused(failures + 1), "{message}");
            let app = PathBuf::from(text(&repos(&sandbox)[0], "path"));
            assert_eq!(
                git(&app, &["rev-parse", "HEAD"]),
                git(&machine.remote(), &["rev-parse", "HEAD"])
            );
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_fetch_that_keeps_losing_fails_with_gits_message() {
    let machine = Machine::new(|_, _| Some(MOVED.to_owned()));
    let started = Instant::now();
    let sandbox = machine.start().await;
    assert_eq!(status(&sandbox), "failed");
    assert_eq!(text(&sandbox, "error"), format!("{LOCK_RACE_LOST}\n{MOVED}"));
    let tries = LOCK_RACE_PAUSES_MS.len() + 1;
    assert_eq!(machine.fetches(), tries);
    assert!(started.elapsed() >= paused(tries));
}

#[tokio::test(start_paused = true)]
async fn a_network_failure_is_not_tried_again() {
    let machine = Machine::new(|_, _| Some(OFFLINE.to_owned()));
    let started = Instant::now();
    let sandbox = machine.start().await;
    assert_eq!(status(&sandbox), "failed");
    assert_eq!(text(&sandbox, "error"), OFFLINE);
    assert_eq!(machine.fetches(), 1);
    assert!(started.elapsed() < paused(2));
}

#[test]
fn a_clash_of_ref_names_is_no_race() {
    let clash = "error: cannot lock ref 'refs/remotes/origin/a/b': 'refs/remotes/origin/a' \
        exists; cannot create 'refs/remotes/origin/a/b'";
    assert!(!lost_lock_race(clash));
    assert!(!lost_lock_race(OFFLINE));
    for message in [MOVED, MOVED_NEWER_GIT, REF_LOCK, PACKED_LOCK] {
        assert!(lost_lock_race(message), "{message}");
    }
}

/// Real git: another sandbox's git holds the lock of `origin/main` when the
/// new sandbox fetches, then finishes its own fetch, which moves that ref to
/// the remote's new commit. Each step happens at a fetch, not after a time.
#[tokio::test(start_paused = true)]
async fn a_fetch_waits_for_another_worktrees_git() {
    let held = Arc::new(Mutex::new(None::<PathBuf>));
    let other = held.clone();
    let machine = Machine::new(move |attempt, clone| {
        let lock_file = clone.join("refs/remotes/origin/main.lock");
        match attempt {
            // The other git is writing origin/main.
            0 => fs::write(&lock_file, "").unwrap(),
            // It is done: it fetched the new commit, and its lock is gone.
            1 => {
                fs::remove_file(&lock_file).unwrap();
                let sandbox = lock(&other).clone().unwrap();
                git(&sandbox, &["fetch", "-q", "origin"]);
            }
            _ => {}
        }
        None
    });
    let sandbox = machine.dir.path().join("data/sandboxes/other/app");
    fs::create_dir_all(sandbox.parent().unwrap()).unwrap();
    let path = sandbox.to_string_lossy().into_owned();
    git(&machine.clone, &["worktree", "add", "-q", "-b", "coc/other", &path, "origin/main"]);
    *lock(&held) = Some(sandbox);
    let remote = machine.remote();
    fs::write(remote.join("a.txt"), "two\n").unwrap();
    git(&remote, &["commit", "-q", "-am", "second"]);
    let moved_to = git(&remote, &["rev-parse", "HEAD"]);

    let made = machine.start().await;

    assert_eq!(status(&made), "ready", "{made:?}");
    assert_eq!(text(&repos(&made)[0], "baseSha"), moved_to);
    assert_eq!(machine.fetches(), 2);
    let failures = lock(&machine.engine.0.host.failures).clone();
    assert_eq!(failures.len(), 1, "{failures:?}");
    assert!(failures[0].contains("cannot lock ref 'refs/remotes/origin/main'"), "{}", failures[0]);
    assert!(lost_lock_race(&failures[0]), "{}", failures[0]);
}

/// Hold the lock of `origin/main` in the shared clone, as a git process outside
/// CoC would while it writes that ref, after the remote got a new commit, so
/// the fetch must write it. Answers the lock file and the new commit.
fn hold_main(machine: &Machine) -> (PathBuf, String) {
    let remote = machine.remote();
    fs::write(remote.join("a.txt"), "two\n").unwrap();
    git(&remote, &["commit", "-q", "-am", "second"]);
    let lock_file = machine.clone.join("refs/remotes/origin/main.lock");
    fs::write(&lock_file, "").unwrap();
    (lock_file, git(&remote, &["rev-parse", "HEAD"]))
}

/// Real git and a real lock file, released from outside after the third try.
#[tokio::test(start_paused = true)]
async fn a_lock_released_in_time_lets_the_sandbox_start() {
    let machine = Machine::new(|_, _| None);
    let (lock_file, moved_to) = hold_main(&machine);
    // Tries come at 0, 250, 750 and 1750 ms of paused time.
    let wait = tokio::time::sleep(Duration::from_millis(1_000));
    let release = tokio::spawn(async move {
        wait.await;
        fs::remove_file(&lock_file).unwrap();
    });

    let made = machine.start().await;

    release.await.unwrap();
    assert_eq!(status(&made), "ready", "{made:?}");
    assert_eq!(text(&repos(&made)[0], "baseSha"), moved_to);
    assert_eq!(machine.fetches(), 4);
    let failures = lock(&machine.engine.0.host.failures).clone();
    assert_eq!(failures.len(), 3, "{failures:?}");
    for failure in &failures {
        assert!(failure.contains("cannot lock ref 'refs/remotes/origin/main'"), "{failure}");
        assert!(failure.contains(".lock': File exists"), "{failure}");
    }
}

/// Real git and a real lock file that is never released.
#[tokio::test(start_paused = true)]
async fn a_lock_that_stays_fails_with_a_clear_message() {
    let machine = Machine::new(|_, _| None);
    let (lock_file, _) = hold_main(&machine);

    let made = machine.start().await;

    assert_eq!(status(&made), "failed");
    let tries = LOCK_RACE_PAUSES_MS.len() + 1;
    assert_eq!(machine.fetches(), tries);
    let failures = lock(&machine.engine.0.host.failures).clone();
    assert_eq!(failures.len(), tries, "{failures:?}");
    let error = text(&made, "error");
    let gits =
        error.strip_prefix(&format!("{LOCK_RACE_LOST}\n")).unwrap_or_else(|| panic!("{error}"));
    assert_eq!(gits, failures[tries - 1]);
    assert!(gits.contains("cannot lock ref 'refs/remotes/origin/main'"), "{gits}");
    // CoC never deletes another git's lock.
    assert!(lock_file.exists());
}

/// Every try of the fetch runs git in English and keeps the repo's sign-in.
#[tokio::test(start_paused = true)]
async fn the_fetch_runs_git_in_english_with_its_sign_in() {
    let machine = Machine::new(|attempt, _| (attempt == 0).then(|| MOVED.to_owned()));

    let made = machine.start().await;

    assert_eq!(status(&made), "ready", "{made:?}");
    let envs = lock(&machine.engine.0.host.fetch_envs).clone();
    assert_eq!(envs.len(), 2);
    for env in envs {
        let has = |name: &str, value: &str| env.iter().any(|(k, v)| k == name && v == value);
        assert!(has("LC_ALL", "C"), "{env:?}");
        assert!(has("GIT_CONFIG_VALUE_0", HEADER), "{env:?}");
    }
}

#[test]
fn the_c_locale_is_added_to_the_options() {
    let env = Js::obj(vec![("GIT_ASKPASS", Js::str(""))]);
    let options = Js::obj(vec![("network", Js::Bool(true)), ("env", env)]);
    let options = in_c_locale(options);
    assert_eq!(options.prop("network"), Js::Bool(true));
    assert_eq!(options.prop("env").prop("GIT_ASKPASS"), Js::str(""));
    assert_eq!(options.prop("env").prop("LC_ALL"), Js::str("C"));
    assert_eq!(in_c_locale(Js::Undef).prop("env").prop("LC_ALL"), Js::str("C"));
}
