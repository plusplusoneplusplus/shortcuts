//! One-click whisper.cpp install for Admin > Voice.
//!
//! - Windows: download the official `whisper-bin-x64.zip` from the latest
//!   whisper.cpp GitHub release into `<dataDir>/voice/bin` and unzip it with
//!   the `tar` that ships with Windows 10 and later. No admin rights needed.
//! - macOS: whisper.cpp publishes no command-line binary for macOS, so run
//!   `brew install whisper-cpp`. Without Homebrew the install reports the
//!   Homebrew install command instead.
//! - Other platforms: not supported; the page keeps the manual steps.
//!
//! Nothing runs until a person presses Install. Commands are fixed argument
//! vectors, never a shell.

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex};
use std::thread;
use std::time::Duration;

use super::proc::{self, RunOutcome, Tail, FETCH_FAILED};
use super::whisper::{find_managed_whisper_binary, managed_whisper_dir};
use crate::forge_skills::node_path;

pub const WHISPER_WINDOWS_ZIP_URL: &str =
    "https://github.com/ggml-org/whisper.cpp/releases/latest/download/whisper-bin-x64.zip";
pub const HOMEBREW_INSTALL_COMMAND: &str =
    "/bin/bash -c \"$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)\"";
const BREW_CANDIDATES: [&str; 2] = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"];
const INSTALL_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const OUTPUT_TAIL_CHARS: usize = 2000;

/// How a one-click install runs on `platform` (Node's `process.platform`):
/// `zip`, `brew` or `none`.
pub fn whisper_installer(platform: &str) -> &'static str {
    match platform {
        "win32" => "zip",
        "darwin" => "brew",
        _ => "none",
    }
}

/// This host's `process.platform`.
pub fn host_platform() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        std::env::consts::OS
    }
}

/// `brew` on PATH, else in the usual Homebrew prefixes.
pub fn find_brew() -> Option<String> {
    let path = std::env::var("PATH").unwrap_or_default();
    let delimiter = if cfg!(windows) { ';' } else { ':' };
    for dir in path.split(delimiter).filter(|d| !d.is_empty()) {
        let candidate = node_path::join(&[dir, "brew"]);
        if Path::new(&candidate).exists() {
            return Some(candidate);
        }
    }
    BREW_CANDIDATES.iter().find(|p| Path::new(p).exists()).map(|p| (*p).to_owned())
}

/// The running or last install.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct InstallState {
    /// `running`, `failed` or `done`.
    pub status: &'static str,
    /// What is happening now, in a few words.
    pub step: String,
    pub received_bytes: Option<f64>,
    pub total_bytes: Option<f64>,
    pub error: Option<String>,
}

type Job = Arc<Mutex<InstallState>>;

static JOBS: LazyLock<Mutex<HashMap<String, Job>>> = LazyLock::new(Mutex::default);

/// The current or last install for this data dir, if any ran since start.
pub fn whisper_install_state(data_dir: &str) -> Option<InstallState> {
    let job = JOBS.lock().unwrap_or_else(|e| e.into_inner()).get(data_dir).cloned()?;
    let state = job.lock().unwrap_or_else(|e| e.into_inner()).clone();
    Some(state)
}

/// Overrides for tests; the defaults are the real host and URLs.
#[derive(Clone, Debug, Default)]
pub struct InstallOptions {
    /// `process.platform` to install for.
    pub platform: Option<String>,
    /// The Windows zip's URL.
    pub zip_url: Option<String>,
    /// The `brew` to run; `Some(None)` means Homebrew is missing.
    pub brew: Option<Option<String>>,
    /// The `tar` that unpacks the zip.
    pub tar: Option<String>,
}

fn update(job: &Job, f: impl FnOnce(&mut InstallState)) {
    f(&mut job.lock().unwrap_or_else(|e| e.into_inner()));
}

/// Run a command, failing with the tail of its output.
fn run_command(
    command: &str,
    args: &[String],
    env: Option<&[(String, String)]>,
) -> Result<(), String> {
    let tail = Tail::new(OUTPUT_TAIL_CHARS);
    match proc::run(command, args, env, INSTALL_TIMEOUT, tail.clone(), tail.clone()) {
        RunOutcome::Exited { code: Some(0), .. } => Ok(()),
        RunOutcome::Exited { code, .. } => Err(format!(
            "{} exited with code {}: {}",
            node_path::basename(command),
            proc::code_text(code),
            proc::last_lines(&tail.text(), 3)
        )),
        RunOutcome::TimedOut { .. } => Err("The install timed out".into()),
        RunOutcome::SpawnFailed(message) => Err(message),
    }
}

/// Windows 10+ ships bsdtar, which unpacks zip files; prefer it over any other tar on PATH.
fn windows_tar() -> String {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
    let system_tar = node_path::join(&[&root, "System32", "tar.exe"]);
    if Path::new(&system_tar).exists() {
        system_tar
    } else {
        "tar".into()
    }
}

fn download(url: &str, to: &str, job: &Job) -> Result<(), String> {
    proc::runtime()?.block_on(async {
        let client = proc::http_client(false, None)?;
        let mut res = client.get(url).send().await.map_err(|_| FETCH_FAILED.to_owned())?;
        if !res.status().is_success() {
            return Err(format!("Download failed: HTTP {}", res.status().as_u16()));
        }
        let total = res
            .headers()
            .get(reqwest::header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<f64>().ok())
            .filter(|n| *n > 0.0);
        update(job, |s| {
            s.received_bytes = Some(0.0);
            if total.is_some() {
                s.total_bytes = total;
            }
        });
        let mut file = fs::File::create(to).map_err(|e| e.to_string())?;
        while let Some(chunk) = res.chunk().await.map_err(|_| "terminated".to_owned())? {
            file.write_all(&chunk).map_err(|e| e.to_string())?;
            update(job, |s| {
                s.received_bytes = Some(s.received_bytes.unwrap_or(0.0) + chunk.len() as f64)
            });
        }
        file.flush().map_err(|e| e.to_string())
    })
}

fn install_from_zip(
    data_dir: &str,
    job: &Job,
    options: &InstallOptions,
    windows: bool,
) -> Result<(), String> {
    let dir = managed_whisper_dir(data_dir);
    let staging = format!("{dir}.{}.staging", std::process::id());
    let _ = fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
    let result = (|| {
        update(job, |s| s.step = "Downloading whisper.cpp".into());
        let zip = node_path::join(&[&staging, "whisper-bin-x64.zip"]);
        download(options.zip_url.as_deref().unwrap_or(WHISPER_WINDOWS_ZIP_URL), &zip, job)?;
        update(job, |s| s.step = "Unpacking".into());
        let tar = options.tar.clone().unwrap_or_else(windows_tar);
        run_command(&tar, &["-xf".into(), zip.clone(), "-C".into(), staging.clone()], None)?;
        let _ = fs::remove_file(&zip);
        let _ = fs::remove_dir_all(&dir);
        fs::rename(&staging, &dir).map_err(|e| e.to_string())
    })();
    let _ = fs::remove_dir_all(&staging);
    result?;
    if find_managed_whisper_binary(data_dir, windows).is_none() {
        return Err("The download did not contain whisper-cli".into());
    }
    Ok(())
}

fn install_with_brew(job: &Job, options: &InstallOptions) -> Result<(), String> {
    let brew = match &options.brew {
        Some(brew) => brew.clone(),
        None => find_brew(),
    };
    let Some(brew) = brew else {
        return Err(format!(
            "Homebrew is not installed. Install it in Terminal with: {HOMEBREW_INSTALL_COMMAND} and then press Install again."
        ));
    };
    update(job, |s| s.step = "Running brew install whisper-cpp".into());
    let env: Vec<(String, String)> =
        ["HOMEBREW_NO_AUTO_UPDATE", "HOMEBREW_NO_INSTALL_CLEANUP", "HOMEBREW_NO_ENV_HINTS"]
            .iter()
            .map(|k| ((*k).to_owned(), "1".to_owned()))
            .collect();
    run_command(&brew, &["install".into(), "whisper-cpp".into()], Some(&env))
}

/// Start an install in the background. Returns false when one is already
/// running; progress and the outcome are read back with [`whisper_install_state`].
/// The returned handle finishes with the install (tests wait on it).
pub fn start_whisper_install(
    data_dir: &str,
    options: InstallOptions,
) -> Option<thread::JoinHandle<()>> {
    let mut jobs = JOBS.lock().unwrap_or_else(|e| e.into_inner());
    if jobs
        .get(data_dir)
        .is_some_and(|j| j.lock().unwrap_or_else(|e| e.into_inner()).status == "running")
    {
        return None;
    }
    let job: Job = Arc::new(Mutex::new(InstallState {
        status: "running",
        step: "Starting".into(),
        ..Default::default()
    }));
    jobs.insert(data_dir.to_owned(), Arc::clone(&job));
    drop(jobs);
    let platform = options.platform.clone().unwrap_or_else(|| host_platform().to_owned());
    let data_dir = data_dir.to_owned();
    let handle = thread::Builder::new()
        .name("whisper-install".into())
        .spawn(move || {
            let result = match whisper_installer(&platform) {
                "zip" => install_from_zip(&data_dir, &job, &options, platform == "win32"),
                "brew" => install_with_brew(&job, &options),
                _ => Err("One-click install is available on Windows and macOS. Install whisper.cpp with your package manager.".into()),
            };
            update(&job, |s| match result {
                Ok(()) => {
                    s.status = "done";
                    s.step = "Installed".into();
                }
                Err(message) => {
                    s.status = "failed";
                    s.error = Some(message);
                }
            });
        })
        .expect("spawn install thread");
    Some(handle)
}
