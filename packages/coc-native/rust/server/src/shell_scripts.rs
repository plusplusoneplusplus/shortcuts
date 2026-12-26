//! Shell scripts the queue's tasks run: those of a `run-script` task, which
//! Node hands over from its place around the task (coc's
//! `executors/shell-executor.ts`) or, without Node, `turn_start` runs, and those
//! before and after a chat ([`crate::chat_scripts`]).
//!
//! A script runs as in Node (`spawn` with `shell: true`) and is over once it
//! and all that hold its output have ended. Unlike there, it has no stdin to
//! wait for, and its time limit ends everything it started, not only the shell.
//! On Windows a job object holds what it started (`coc_native_core::process_job`), since
//! Git's shell leaves programs there without a parent to find them by.
//!
//! Operations Node calls, as `shell_scripts/<op>`:
//!
//! - `run` `{id, script, workingDirectory?, timeoutMs?}`: run it to its end.
//!   Answers `{stdout, stderr, exitCode, timedOut, durationMs}`.
//! - `stop` `{id}`: end the script and every process it started. It may come
//!   before `run`.

use std::collections::HashMap;
use std::io;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use coc_native_core::child_process::{self, is_switch, spawn_error_message};
use coc_native_core::process_tree::{capture, terminate, ProcessRow, SystemHost, DEFAULT_GRACE};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::agent_git;
use crate::chat_database::ChatDatabase;
use crate::internal::{argument, ChannelError, ErrorCode, Registry};

#[cfg(windows)]
use coc_native_core::process_job as job;

const AREA: &str = "shell_scripts";
/// How long the scripts get to end when this process does.
const CLOSING: Duration = Duration::from_secs(5);

/// How a script ended.
#[derive(Debug)]
pub struct Ran {
    pub stdout: String,
    pub stderr: String,
    /// `None` when a signal ended it, a stop, or the time limit.
    pub code: Option<i32>,
    pub timed_out: bool,
    pub took: Duration,
}

/// The scripts that run.
#[derive(Clone, Default)]
pub struct ShellScripts(Arc<Inner>);

#[derive(Default)]
struct Inner {
    /// Says where the data folder is, for the accounts Git uses.
    chats: Option<ChatDatabase>,
    /// What stops those Node asked for, by its id.
    stops: Mutex<HashMap<String, CancellationToken>>,
    closing: CancellationToken,
    /// Read for as long as a script runs.
    running: Arc<tokio::sync::RwLock<()>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Run {
    id: String,
    script: String,
    working_directory: Option<String>,
    timeout_ms: Option<f64>,
}

#[derive(Deserialize)]
struct Stop {
    id: String,
}

impl ShellScripts {
    pub fn new(chats: Option<ChatDatabase>) -> Self {
        Self(Arc::new(Inner { chats, ..Default::default() }))
    }

    fn stops(&self) -> MutexGuard<'_, HashMap<String, CancellationToken>> {
        self.0.stops.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn register(&self, registry: &mut Registry) {
        let scripts = self.clone();
        registry.register(AREA, "run", move |body| {
            let scripts = scripts.clone();
            async move {
                let Run { id, script, working_directory, timeout_ms } = argument(body)?;
                let stop = scripts.stops().entry(id.clone()).or_default().clone();
                let limit = timeout_ms.filter(|ms| *ms > 0.0);
                let limit = limit.and_then(|ms| Duration::try_from_secs_f64(ms / 1000.0).ok());
                let ran = scripts.run(&script, working_directory.as_deref(), limit, &stop).await;
                scripts.stops().remove(&id);
                let ran = ran.map_err(|error| ChannelError::new(ErrorCode::Internal, error))?;
                Ok(json!({
                    "stdout": ran.stdout,
                    "stderr": ran.stderr,
                    "exitCode": ran.code,
                    "timedOut": ran.timed_out,
                    "durationMs": ran.took.as_millis() as u64,
                }))
            }
        });
        let scripts = self.clone();
        registry.register(AREA, "stop", move |body| {
            let scripts = scripts.clone();
            async move {
                let Stop { id } = argument(body)?;
                scripts.stops().entry(id).or_default().cancel();
                Ok(Value::Null)
            }
        });
    }

    /// Runs `script` in `folder` until it ends, `limit` is over or `stop`
    /// fires. An error when it could not be started, in Node's words.
    pub async fn run(
        &self,
        script: &str,
        folder: Option<&str>,
        limit: Option<Duration>,
        stop: &CancellationToken,
    ) -> Result<Ran, String> {
        let _running = self.0.running.clone().read_owned().await;
        let started = Instant::now();
        let (shell, mut command) = shell(script);
        if let Some(folder) = folder.filter(|folder| !folder.is_empty()) {
            command.current_dir(folder);
        }
        for (name, _) in std::env::vars_os().filter(|(name, _)| is_switch(name)) {
            command.env_remove(name);
        }
        if let Some(data_dir) = self.0.chats.as_ref().and_then(ChatDatabase::data_dir) {
            command.envs(agent_git::env(&data_dir));
        }
        let mut child = tokio::process::Command::from(command)
            .spawn()
            .map_err(|error| spawn_error_message(&shell, &error))?;
        let started_by = Started::by(&child);
        let (out, err) = (child.stdout.take(), child.stderr.take());
        let ended = async {
            let (stdout, stderr) = tokio::join!(read(out), read(err));
            (stdout, stderr, child.wait().await)
        };
        let mut ended = std::pin::pin!(ended);
        let limit = async {
            match limit {
                Some(limit) => tokio::time::sleep(limit).await,
                None => std::future::pending().await,
            }
        };
        let (mut stopped, mut timed_out) = (false, false);
        let whole = tokio::select! {
            whole = &mut ended => whole,
            () = limit => {
                timed_out = true;
                started_by.end().await;
                ended.await
            }
            () = stop.cancelled() => {
                stopped = true;
                started_by.end().await;
                ended.await
            }
            () = self.0.closing.cancelled() => {
                started_by.end().await;
                drop(_running);
                // What it was for goes on after the restart, so it must not
                // hear of a script that failed.
                std::future::pending().await
            }
        };
        let (stdout, stderr, status) = whole;
        let status = status.map_err(|error: io::Error| error.to_string())?;
        Ok(Ran {
            stdout,
            stderr,
            // Whatever its shell makes of the end of what it waited for: on
            // Windows that ends first, and a script could seem to succeed.
            code: status.code().filter(|_| !timed_out && !stopped),
            timed_out,
            took: started.elapsed(),
        })
    }

    /// Ends every script, when this process ends.
    pub async fn close(&self) {
        self.0.closing.cancel();
        let _ = tokio::time::timeout(CLOSING, self.0.running.write()).await;
    }
}

/// Node's `shell: true`: the shell, and the command that has it run `script`.
pub(crate) fn shell(script: &str) -> (String, Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let shell = std::env::var("ComSpec").ok().filter(|shell| !shell.is_empty());
        let shell = shell.unwrap_or_else(|| "cmd.exe".to_owned());
        let args = ["/d", "/s", "/c"].map(str::to_owned);
        let mut command = child_process::command(&shell, &args, Stdio::null());
        command.raw_arg(format!("\"{script}\""));
        (shell, command)
    }
    #[cfg(not(windows))]
    {
        let shell = "/bin/sh";
        let args = ["-c", script].map(str::to_owned);
        (shell.to_owned(), child_process::command(shell, &args, Stdio::null()))
    }
}

async fn read(stream: Option<impl AsyncRead + Unpin>) -> String {
    let mut bytes = Vec::new();
    if let Some(mut stream) = stream {
        let _ = stream.read_to_end(&mut bytes).await;
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// The processes of a script.
pub(crate) struct Started {
    pid: Option<u32>,
    #[cfg(windows)]
    job: Option<job::Job>,
}

impl Started {
    /// What `child`, which began just now, starts.
    pub(crate) fn by(child: &tokio::process::Child) -> Self {
        Self {
            pid: child.id(),
            // One that has ended has no job, and nothing to end.
            #[cfg(windows)]
            job: child.raw_handle().and_then(|handle| {
                // SAFETY: the child is not yet waited on, so its handle is open.
                let job = unsafe { job::Job::of(handle) };
                job.inspect_err(|error| eprintln!("[coc-server] a script has no job: {error}")).ok()
            }),
        }
    }

    /// Ends the script and every process it started.
    pub(crate) async fn end(&self) {
        let Some(pid) = self.pid else { return };
        let ended = tokio::task::spawn_blocking(move || {
            let mut tree = capture(pid, &SystemHost);
            if tree.members.is_empty() && cfg!(unix) {
                // It ended by itself; what it left behind is still in its group.
                let row = ProcessRow {
                    pid,
                    ppid: 0,
                    pgid: Some(pid),
                    name: String::new(),
                    started: None,
                };
                tree.members.push(row);
            }
            terminate(&tree, DEFAULT_GRACE, &SystemHost)
        });
        match ended.await {
            Ok(ended) if ended.survivors.is_empty() => {}
            Ok(ended) => {
                eprintln!(
                    "[coc-server] processes of a stopped script still run: {:?}",
                    ended.survivors
                )
            }
            Err(error) => eprintln!("[coc-server] could not stop a script: {error}"),
        }
        #[cfg(windows)]
        if let Some(Err(error)) = self.job.as_ref().map(job::Job::end) {
            eprintln!("[coc-server] could not end a script's job: {error}");
        }
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;

    /// Git's shell starts `sleep` without a parent that still runs.
    #[tokio::test]
    async fn a_stop_ends_what_git_s_shell_started() {
        let folder = tempfile::tempdir().unwrap();
        std::fs::write(folder.path().join("wait.sh"), "echo begun; sleep 600; echo no").unwrap();
        let stop = CancellationToken::new();
        let scripts = ShellScripts::default();
        let run = scripts.run("sh wait.sh", folder.path().to_str(), None, &stop);
        let mut run = std::pin::pin!(run);
        assert!(tokio::time::timeout(Duration::from_secs(3), &mut run).await.is_err());
        stop.cancel();
        let ran = tokio::time::timeout(Duration::from_secs(60), run).await.unwrap().unwrap();
        assert_eq!(ran.stdout, "begun\n");
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    async fn run(script: &str, limit: Option<Duration>) -> Ran {
        ShellScripts::default().run(script, None, limit, &CancellationToken::new()).await.unwrap()
    }

    #[tokio::test]
    async fn answers_what_a_script_said_and_how_it_ended() {
        let folder = tempfile::tempdir().unwrap();
        let folder = folder.path().canonicalize().unwrap();
        let ran = ShellScripts::default()
            .run("pwd; echo oops >&2; exit 3", folder.to_str(), None, &CancellationToken::new())
            .await
            .unwrap();
        assert_eq!(ran.stdout.trim_end(), folder.to_str().unwrap());
        assert_eq!((ran.stderr.as_str(), ran.code, ran.timed_out), ("oops\n", Some(3), false));
        // Nothing to read, instead of waiting for it.
        assert_eq!(run("cat", None).await.code, Some(0));
    }

    #[tokio::test]
    async fn a_missing_folder_is_node_s_error() {
        let scripts = ShellScripts::default();
        let ran = scripts.run("true", Some("/no/such"), None, &CancellationToken::new()).await;
        assert_eq!(ran.unwrap_err(), "spawn /bin/sh ENOENT");
    }

    #[tokio::test]
    async fn the_limit_ends_all_that_a_script_started() {
        let ran =
            run("echo begun; sleep 60 & sleep 60; echo not here", Some(Duration::from_millis(300)));
        let ran = tokio::time::timeout(Duration::from_secs(20), ran).await.unwrap();
        assert_eq!((ran.stdout.as_str(), ran.code, ran.timed_out), ("begun\n", None, true));
    }

    #[tokio::test]
    async fn a_stopped_script_never_succeeds() {
        let folder = tempfile::tempdir().unwrap();
        let begun = folder.path().join("begun");
        let script = format!("trap 'exit 0' TERM; echo > '{}'; sleep 60 & wait", begun.display());
        let (scripts, stop) = (ShellScripts::default(), CancellationToken::new());
        let ran = async {
            while !begun.exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            stop.cancel();
        };
        let (ran, ()) = tokio::join!(scripts.run(&script, None, None, &stop), ran);
        assert_eq!(ran.unwrap().code, None);
    }

    #[tokio::test]
    async fn a_stop_ends_it_even_before_it_runs() {
        let mut registry = Registry::default();
        ShellScripts::default().register(&mut registry);
        let call = |op: &str, body| registry.get(AREA, op).unwrap()(body);
        call("stop", json!({ "id": "a" })).await.unwrap();
        let ran = call("run", json!({ "id": "a", "script": "sleep 60" }));
        let ran = tokio::time::timeout(Duration::from_secs(20), ran).await.unwrap().unwrap();
        assert_eq!((&ran["exitCode"], &ran["timedOut"]), (&Value::Null, &false.into()));
        // Its id is free again.
        let ran = call("run", json!({ "id": "a", "script": "echo hi" })).await.unwrap();
        assert_eq!((&ran["stdout"], &ran["exitCode"]), (&"hi\n".into(), &0.into()));
    }

    #[tokio::test]
    async fn closing_ends_the_scripts_and_nobody_hears_of_it() {
        let scripts = ShellScripts::default();
        let stop = CancellationToken::new();
        let mut run = std::pin::pin!(scripts.run("sleep 60", None, None, &stop));
        let soon = Duration::from_millis(300);
        assert!(tokio::time::timeout(soon, &mut run).await.is_err());
        tokio::select! {
            _ = &mut run => panic!("it ended"),
            closed = tokio::time::timeout(CLOSING, scripts.close()) => closed.unwrap(),
        }
        assert!(tokio::time::timeout(soon, &mut run).await.is_err());
    }
}
