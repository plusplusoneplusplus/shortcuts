//! One-click install of a toolchain preset's server into CoC's own data
//! folder (`<dataDir>/language-servers/<id>/`) with the host's own package
//! manager (was the running half of coc's `server/language-servers/
//! installer.ts`). Nothing is installed globally, nothing runs until a person
//! asks, and no shell is involved. What runs is planned in
//! [`super::runtimes`].

use std::collections::HashMap;
use std::io::Read;
use std::process::Stdio;
use std::sync::mpsc::channel;
use std::sync::{Arc, LazyLock, Mutex};
use std::thread;
use std::time::Duration;

use coc_base::store_owner::is_rust_switch;
use tokio::sync::oneshot;

use super::archive_install::install_archive;
use super::runtimes::{
    install_failure_message, plan_install, InstallPlan, RuntimeContext, RuntimeHost,
};
use crate::child_process::{self, Supervised, SIGTERM};

/// An install that takes longer than this is stopped and reported as failed.
pub const INSTALL_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// Installer output kept for the failure message.
const OUTPUT_TAIL_BYTES: usize = 4000;

/// How long to wait for the last output after the installer exited; something
/// it left behind may hold the pipes open.
const DRAIN_GRACE: Duration = Duration::from_secs(2);

/// `Err` is the message to show.
pub type InstallResult = Result<(), String>;

/// Callers waiting for a running install, by data folder and definition.
type InFlight = HashMap<(String, String), Vec<oneshot::Sender<InstallResult>>>;

static IN_FLIGHT: LazyLock<Mutex<InFlight>> = LazyLock::new(Mutex::default);

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

/// Installs a definition's server on its own thread. Concurrent calls for the
/// same definition share one install.
pub fn install(
    data_dir: String,
    definition_id: String,
    ctx: RuntimeContext,
    host: impl RuntimeHost + Send + 'static,
    timeout: Duration,
) -> oneshot::Receiver<InstallResult> {
    let (done, installed) = oneshot::channel();
    let key = (data_dir, definition_id);
    {
        let mut running = lock(&IN_FLIGHT);
        if let Some(waiting) = running.get_mut(&key) {
            waiting.push(done);
            return installed;
        }
        running.insert(key.clone(), vec![done]);
    }
    thread::spawn(move || {
        let result = run(&key.0, &key.1, &ctx, &host, timeout);
        let waiting = lock(&IN_FLIGHT).remove(&key).unwrap_or_default();
        for done in waiting {
            let _ = done.send(result.clone());
        }
    });
    installed
}

fn run(
    data_dir: &str,
    definition_id: &str,
    ctx: &RuntimeContext,
    host: &dyn RuntimeHost,
    timeout: Duration,
) -> InstallResult {
    let plan = plan_install(data_dir, definition_id, ctx, host)
        .map_err(|_| "Could not look for the installer.".to_owned())?;
    let (root, bin_dir, install) = match plan {
        InstallPlan::Unsupported { message } | InstallPlan::MissingTool { message } => {
            return Err(message)
        }
        InstallPlan::Download { root, url, sha256 } => return install_archive(url, sha256, &root),
        InstallPlan::Run { root, bin_dir, command } => (root, bin_dir, command),
    };
    std::fs::create_dir_all(bin_dir).map_err(|e| e.to_string())?;
    let mut command = child_process::command(&install.command, &install.args, Stdio::null());
    command.current_dir(root);
    for (key, _) in std::env::vars_os().filter(|(key, _)| key.to_str().is_some_and(is_rust_switch))
    {
        command.env_remove(key);
    }
    command.envs(install.env_add);
    let mut child =
        command.spawn().map_err(|e| child_process::spawn_error_message(&install.command, &e))?;

    let output = Arc::new(Mutex::new(Vec::new()));
    let (reader_done, readers_done) = channel();
    let stdout = child.stdout.take().map(|pipe| Box::new(pipe) as Box<dyn Read + Send>);
    let stderr = child.stderr.take().map(|pipe| Box::new(pipe) as Box<dyn Read + Send>);
    for mut pipe in [stdout, stderr].into_iter().flatten() {
        let output = Arc::clone(&output);
        let reader_done = reader_done.clone();
        thread::spawn(move || {
            let mut chunk = [0u8; 8192];
            while let Ok(read @ 1..) = pipe.read(&mut chunk) {
                let mut output = lock(&output);
                output.extend_from_slice(&chunk[..read]);
                let excess = output.len().saturating_sub(OUTPUT_TAIL_BYTES);
                output.drain(..excess);
            }
            let _ = reader_done.send(());
        });
    }
    let (exited, exit) = channel();
    let child =
        Supervised::watch(child, "language-server-install", readers_done, 2, DRAIN_GRACE, {
            move |status| {
                let _ = exited.send(status);
            }
        })
        .map_err(|e| e.to_string())?;
    let status = exit.recv_timeout(timeout).unwrap_or_else(|_| {
        child.kill(SIGTERM);
        let _ = exit.recv_timeout(DRAIN_GRACE * 2);
        None
    });
    let (code, _) = child_process::exit_code_and_signal(status);
    if code == Some(0) {
        return Ok(());
    }
    let output = String::from_utf8_lossy(&lock(&output)).into_owned();
    Err(install_failure_message(code.map(f64::from), &output))
}
