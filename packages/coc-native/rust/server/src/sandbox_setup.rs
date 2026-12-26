//! What a sandbox needs of this computer when no Node server runs
//! ([`crate::own_sandboxes`]): a repo's setup command and how busy the machine
//! is. Was `defaultRunSetup` and `readMachineLoad` in coc's
//! `server/sandboxes/sandbox-manager.ts`.

use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use coc_native_core::child_process::{command, inherited_env, kill_tree, SIGTERM};
use coc_native_core::ralph::json::Js;

/// The longest a setup command may run.
pub const LIMIT: Duration = Duration::from_secs(30 * 60);
/// The output kept while it runs; the record keeps 4000 characters.
const KEPT: usize = 8000;
const LOOK: Duration = Duration::from_millis(25);

#[cfg(not(windows))]
fn shell(script: &str) -> Command {
    command("/bin/sh", &["-c".to_owned(), script.to_owned()], Stdio::null())
}

/// As Node's `spawn` with `shell: true`: cmd.exe gets the command unchanged.
#[cfg(windows)]
fn shell(script: &str) -> Command {
    use std::os::windows::process::CommandExt;
    let program = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_owned());
    let mut shell = command(program, &[], Stdio::null());
    shell.raw_arg(format!("/d /s /c \"{script}\""));
    shell
}

/// Runs `script` in `cwd` with the variables `env` added, for at most `limit`:
/// whether it went well, and the end of what it wrote. Blocks.
pub fn run(script: &str, cwd: &str, env: &[(String, String)], limit: Duration) -> (bool, String) {
    let mut shell = shell(script);
    shell.current_dir(cwd).env_clear().envs(inherited_env()).envs(env.iter().cloned());
    run_command(shell, limit, || {})
}

/// [`run`] for a `command` with piped output. `stop` is called before its
/// processes on this computer are ended for taking too long.
pub fn run_command(mut command: Command, limit: Duration, stop: impl Fn()) -> (bool, String) {
    let deadline = Instant::now() + limit;
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => return (false, error.to_string()),
    };
    let output = Arc::new(Mutex::new(Vec::new()));
    let pipes: [Option<Box<dyn Read + Send>>; 2] = [
        child.stdout.take().map(|pipe| Box::new(pipe) as _),
        child.stderr.take().map(|pipe| Box::new(pipe) as _),
    ];
    let readers: Vec<_> = pipes.into_iter().flatten().map(|pipe| keep(pipe, &output)).collect();
    let (mut stopped, mut status) = (false, None);
    loop {
        if status.is_none() {
            status = child.try_wait().ok().flatten();
        }
        // What it left running may still write.
        if status.is_some() && readers.iter().all(|reader| reader.is_finished()) {
            break;
        }
        if Instant::now() >= deadline {
            if status.is_some() {
                break;
            }
            if !stopped {
                stop();
                kill_tree(&mut child, SIGTERM);
                stopped = true;
            } else if Instant::now() >= deadline + Duration::from_secs(5) {
                // It ignores being asked.
                kill_tree(&mut child, coc_native_core::child_process::SIGKILL);
            }
        }
        std::thread::sleep(LOOK);
    }
    let output = output.lock().unwrap_or_else(PoisonError::into_inner);
    let mut text = String::from_utf8_lossy(&output).into_owned();
    if stopped {
        text += &format!("\nStopped after {} minutes", limit.as_secs_f64() / 60.0);
    }
    let skipped = text.chars().count().saturating_sub(KEPT);
    let text = text.chars().skip(skipped).collect();
    (!stopped && status.is_some_and(|status| status.success()), text)
}

/// Reads `pipe` to its end, keeping the end of what came.
fn keep(
    mut pipe: Box<dyn Read + Send>,
    output: &Arc<Mutex<Vec<u8>>>,
) -> std::thread::JoinHandle<()> {
    let output = Arc::clone(output);
    std::thread::spawn(move || {
        let mut chunk = [0; 8192];
        while let Ok(read @ 1..) = pipe.read(&mut chunk) {
            let mut output = output.lock().unwrap_or_else(PoisonError::into_inner);
            output.extend_from_slice(&chunk[..read]);
            // A character takes four bytes at most.
            let extra = output.len().saturating_sub(KEPT * 4);
            output.drain(..extra);
        }
    })
}

/// `{cpus, loadAvg1m, totalMemBytes, availableMemBytes?}`. macOS counts its
/// file cache as used, so there the free memory says nothing.
pub fn machine() -> Js {
    let cpus = std::thread::available_parallelism().map_or(1, |cpus| cpus.get());
    let (total, available) = memory();
    let available = available.filter(|_| !cfg!(target_os = "macos"));
    Js::obj(vec![
        ("cpus", Js::Num(cpus as f64)),
        ("loadAvg1m", Js::Num((load() * 100.0).round() / 100.0)),
        ("totalMemBytes", Js::Num(total)),
        ("availableMemBytes", Js::opt_num(available)),
    ])
}

#[cfg(unix)]
fn load() -> f64 {
    let mut average = [0.0];
    // SAFETY: there is room for the one number asked for.
    match unsafe { libc::getloadavg(average.as_mut_ptr(), 1) } {
        1 => average[0],
        _ => 0.0,
    }
}

/// Windows has no load average; Node says 0 too.
#[cfg(not(unix))]
fn load() -> f64 {
    0.0
}

/// The memory there is and, when known, what programs can still get.
#[cfg(unix)]
fn memory() -> (f64, Option<f64>) {
    // SAFETY: `sysconf` only reads.
    let (pages, size) =
        unsafe { (libc::sysconf(libc::_SC_PHYS_PAGES), libc::sysconf(libc::_SC_PAGESIZE)) };
    let info = std::fs::read_to_string("/proc/meminfo").unwrap_or_default();
    let available = info.lines().find_map(|line| line.strip_prefix("MemAvailable:"));
    let available = available.and_then(|rest| rest.trim().trim_end_matches(" kB").parse().ok());
    (pages as f64 * size as f64, available.map(|kb: f64| kb * 1024.0))
}

#[cfg(windows)]
fn memory() -> (f64, Option<f64>) {
    #[repr(C)]
    #[derive(Default)]
    struct Status {
        length: u32,
        load: u32,
        total: u64,
        available: u64,
        others: [u64; 5],
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalMemoryStatusEx(status: *mut Status) -> i32;
    }
    let mut status = Status { length: std::mem::size_of::<Status>() as u32, ..Status::default() };
    // SAFETY: `status` is a MEMORYSTATUSEX that says its own size.
    match unsafe { GlobalMemoryStatusEx(&mut status) } {
        0 => (0.0, None),
        _ => (status.total as f64, Some(status.available as f64)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn a_setup_command_runs_in_its_folder_with_its_variables() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().canonicalize().unwrap();
        let env = [("MADE_UP".to_owned(), "yes".to_owned())];
        let run = |script| run(script, cwd.to_str().unwrap(), &env, LIMIT);
        assert_eq!(run("pwd; echo $MADE_UP"), (true, format!("{}\nyes\n", cwd.display())));
        assert_eq!(run("echo oh >&2; exit 3"), (false, "oh\n".to_owned()));
        let (ok, output) = run("yes x | head -c 100000; echo end");
        assert!(ok && output.ends_with("end\n") && output.len() == KEPT, "{}", output.len());
        let missing = super::run("true", "/no/such/folder", &[], LIMIT);
        assert!(!missing.0 && !missing.1.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_setup_command_that_takes_too_long_is_stopped_with_what_it_started() {
        let dir = tempfile::tempdir().unwrap();
        let limit = Duration::from_millis(600);
        let started = Instant::now();
        let script = "echo begun; (sleep 60; touch late) & sleep 60";
        let (ok, output) = run(script, dir.path().to_str().unwrap(), &[], limit);
        assert!(!ok);
        assert!(output.starts_with("begun\n\nStopped after 0.01 minutes"), "{output}");
        assert!(started.elapsed() < Duration::from_secs(20));
    }

    #[cfg(windows)]
    #[test]
    fn a_setup_command_gets_its_quotes_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let env = [("MADE_UP".to_owned(), "yes".to_owned())];
        let cwd = dir.path().to_str().unwrap();
        let (ok, output) = run(r#"echo "a b" %MADE_UP%&& exit 3"#, cwd, &env, LIMIT);
        assert_eq!((ok, output.trim()), (false, r#""a b" yes"#));
    }

    #[test]
    fn the_machine_says_what_it_has() {
        let machine = machine();
        assert!(machine.prop("cpus").to_number() >= 1.0);
        assert!(machine.prop("totalMemBytes").to_number() > 1e8);
        assert!(machine.prop("loadAvg1m").to_number() >= 0.0);
        let available = machine.prop("availableMemBytes");
        assert_eq!(available == Js::Undef, cfg!(target_os = "macos"));
    }
}
