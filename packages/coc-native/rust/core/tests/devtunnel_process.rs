//! Dev Tunnels process handling against a fake `devtunnel` (a shell script on
//! Unix, a `.cmd` on Windows) on a temporary `PATH`: management calls,
//! timeouts, the reconcile end to end, and the host child's output, exit and
//! tree kill. The real Dev Tunnels service is never called.

use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use coc_native_core::devtunnel::cli::{
    self, configure, resolve_cli_path, ConfigureResult, ErrorCategory,
};
use coc_native_core::devtunnel::host::{HostEvent, HostProcess};
use coc_native_core::devtunnel::run::run_cli;
use coc_native_core::devtunnel::url::select_url;

const HOST_URL: &str = "https://k0n84s8w-4000.usw2.devtunnels.ms";

#[cfg(unix)]
const SCRIPT_NAME: &str = "devtunnel";
#[cfg(windows)]
const SCRIPT_NAME: &str = "devtunnel.cmd";

#[cfg(unix)]
const SCRIPT: &str = r#"#!/bin/sh
case "$1" in
  create) echo "Tunnel already exists: $2" >&2; exit 1 ;;
  port)
    case "$2" in
      list) if [ -f "$FAKE_DT_STATE" ]; then printf 'Port Number  Protocol\n%s  http\n' "$(cat "$FAKE_DT_STATE")"; else echo "Found 0 tunnel ports."; fi ;;
      delete) rm -f "$FAKE_DT_STATE" ;;
      create) echo "$5" > "$FAKE_DT_STATE"; echo "Created tunnel port: $5 http" ;;
    esac ;;
  login) echo "Error: Not logged in." ; exit 1 ;;
  slow) sleep 30 & wait ;;
  big) head -c 1100000 /dev/zero | tr '\0' 'a' ;;
  utf8) printf 'caf\303\251\n' ;;
  host)
    if [ "$2" = "crash" ]; then echo "fatal: boom" >&2; exit 3; fi
    echo "Hosting port: 4000"
    echo "Connect via browser: https://k0n84s8w.usw2.devtunnels.ms:4000, https://k0n84s8w-4000.usw2.devtunnels.ms"
    sleep 60 & wait ;;
esac
"#;

#[cfg(windows)]
const SCRIPT: &str = "@echo off\r
if \"%1\"==\"create\" (echo Tunnel already exists: %2 1>&2& exit /b 1)\r
if \"%1\"==\"port\" goto port\r
if \"%1\"==\"login\" (echo Error: Not logged in.& exit /b 1)\r
if \"%1\"==\"slow\" (ping -n 31 127.0.0.1 >nul& exit /b 0)\r
if \"%1\"==\"host\" goto host\r
exit /b 0\r
:port\r
if \"%2\"==\"list\" (if exist \"%FAKE_DT_STATE%\" (echo Port Number  Protocol& for /f \"usebackq\" %%p in (\"%FAKE_DT_STATE%\") do echo %%p  http) else (echo Found 0 tunnel ports.))\r
if \"%2\"==\"delete\" del \"%FAKE_DT_STATE%\"\r
if \"%2\"==\"create\" ((echo %5)>\"%FAKE_DT_STATE%\"& echo Created tunnel port: %5 http)\r
exit /b 0\r
:host\r
if \"%2\"==\"crash\" (echo fatal: boom 1>&2& exit /b 3)\r
echo Hosting port: 4000\r
echo Connect via browser: https://k0n84s8w.usw2.devtunnels.ms:4000, https://k0n84s8w-4000.usw2.devtunnels.ms\r
ping -n 61 127.0.0.1 >nul\r
";

struct Fake {
    dir: tempfile::TempDir,
}

impl Fake {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join(SCRIPT_NAME);
        std::fs::write(&script, SCRIPT).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        // Children inherit the environment; the state file lives with the script.
        std::env::set_var("FAKE_DT_STATE", dir.path().join("port"));
        Self { dir }
    }

    fn cli(&self) -> PathBuf {
        self.dir.path().join(SCRIPT_NAME)
    }
}

fn args(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| (*s).to_owned()).collect()
}

/// One test at a time: they share `FAKE_DT_STATE`.
fn serial() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(unix)]
#[test]
fn resolves_the_fake_from_a_temp_path() {
    let _guard = serial();
    let fake = Fake::new();
    let dir = fake.dir.path().to_str().unwrap();
    let path_value = format!("/nonexistent-dir:{dir}");
    let resolved = resolve_cli_path(&path_value, "/nonexistent-home", false, cli::is_file).unwrap();
    assert_eq!(Path::new(&resolved), fake.cli());
    assert_eq!(
        resolve_cli_path("/nonexistent-dir", "/nonexistent-home", false, cli::is_file),
        None
    );
}

#[test]
fn a_missing_binary_is_enoent_data() {
    let result =
        run_cli(Path::new("___no_such_devtunnel_binary___"), &args(&["create", "x"]), 5_000.0);
    assert_eq!(result.exit_code, -1.0);
    assert_eq!(result.spawn_error.unwrap().code.as_deref(), Some("ENOENT"));
    let missing = cli::classify(&run_cli(Path::new("/no/such/devtunnel"), &[], 5_000.0));
    assert_eq!(missing, Some(ErrorCategory::CliMissing));
}

#[test]
fn non_zero_exits_are_classified() {
    let _guard = serial();
    let fake = Fake::new();
    let result = run_cli(&fake.cli(), &args(&["login"]), 10_000.0);
    assert_eq!(result.exit_code, 1.0);
    assert!(result.spawn_error.is_none());
    assert_eq!(cli::classify(&result), Some(ErrorCategory::Unauthenticated));
}

// cmd.exe's `echo` goes through the console code page, so Unix only.
#[cfg(unix)]
#[test]
fn output_is_decoded_as_utf8() {
    let _guard = serial();
    let fake = Fake::new();
    let result = run_cli(&fake.cli(), &args(&["utf8"]), 10_000.0);
    assert_eq!(result.exit_code, 0.0);
    assert!(result.stdout.contains("café"), "{:?}", result.stdout);
}

#[test]
fn a_hung_call_is_killed_at_the_timeout() {
    let _guard = serial();
    let fake = Fake::new();
    let started = Instant::now();
    let result = run_cli(&fake.cli(), &args(&["slow"]), 1_000.0);
    assert!(started.elapsed() < Duration::from_secs(10), "{:?}", started.elapsed());
    assert_eq!(result.exit_code, -1.0);
    assert!(result.spawn_error.is_some());
    assert!(result.stderr.ends_with("\ndevtunnel slow timed out after 1s"), "{:?}", result.stderr);
}

#[cfg(unix)]
#[test]
fn output_past_the_buffer_cap_is_an_error() {
    let _guard = serial();
    let fake = Fake::new();
    let result = run_cli(&fake.cli(), &args(&["big"]), 10_000.0);
    assert_eq!(result.exit_code, -1.0);
    assert_eq!(result.stdout.len(), 1024 * 1024);
    assert_eq!(
        result.spawn_error.unwrap().code.as_deref(),
        Some("ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
    );
}

#[test]
fn reconcile_end_to_end_binds_then_rebinds() {
    let _guard = serial();
    let fake = Fake::new();
    let cli = fake.cli();
    let mut calls = Vec::new();
    let mut run = |args: &[String]| {
        calls.push(args.join(" "));
        run_cli(&cli, args, 10_000.0)
    };
    assert_eq!(configure("box-coc", 4000.0, &mut run), ConfigureResult::Ok { port: 4000.0 });
    assert_eq!(configure("box-coc", 4000.0, &mut run), ConfigureResult::Ok { port: 4000.0 });
    assert_eq!(configure("box-coc", 5000.0, &mut run), ConfigureResult::Ok { port: 5000.0 });
    assert_eq!(
        calls,
        [
            "create box-coc",
            "port list box-coc",
            "port create box-coc -p 4000 --protocol http",
            "create box-coc",
            "port list box-coc",
            "create box-coc",
            "port list box-coc",
            "port delete box-coc -p 4000",
            "port create box-coc -p 5000 --protocol http",
        ]
    );
}

fn spawn_host(cli: &Path, id: &str) -> (HostProcess, mpsc::Receiver<HostEvent>) {
    let (sender, receiver) = mpsc::channel();
    let sender = std::sync::Mutex::new(sender);
    let host = HostProcess::spawn(cli, &args(&["host", id]), move |event| {
        let _ = sender.lock().unwrap().send(event);
    })
    .unwrap();
    (host, receiver)
}

#[test]
fn the_host_reports_its_url_and_dies_with_its_tree() {
    let _guard = serial();
    let fake = Fake::new();
    let (host, events) = spawn_host(&fake.cli(), "box-coc");
    assert!(host.pid() > 0);
    let mut output = String::new();
    let deadline = Instant::now() + Duration::from_secs(20);
    while select_url(&output, 4000.0).is_none() {
        match events.recv_timeout(deadline.saturating_duration_since(Instant::now())).unwrap() {
            HostEvent::Output(chunk) => output.push_str(&chunk),
            exit => panic!("exited early: {exit:?} after {output:?}"),
        }
    }
    assert_eq!(select_url(&output, 4000.0).as_deref(), Some(HOST_URL));

    let killed_at = Instant::now();
    host.kill();
    let exit = loop {
        match events.recv_timeout(Duration::from_secs(20)).unwrap() {
            HostEvent::Output(_) => {}
            exit => break exit,
        }
    };
    // The `sleep` grandchild held the pipes; the group kill took it too, so
    // the exit did not wait out the drain grace.
    assert!(killed_at.elapsed() < Duration::from_secs(10));
    #[cfg(unix)]
    assert_eq!(exit, HostEvent::Exit { code: None, signal: Some("SIGKILL".into()) });
    #[cfg(windows)]
    assert!(matches!(exit, HostEvent::Exit { code: Some(_), signal: None }));
    // Nothing follows the exit, and a late kill is a no-op.
    host.kill();
    assert!(events.recv_timeout(Duration::from_millis(200)).is_err());
}

#[test]
fn a_crashing_host_reports_output_then_exit_code() {
    let _guard = serial();
    let fake = Fake::new();
    let (_host, events) = spawn_host(&fake.cli(), "crash");
    let mut output = String::new();
    let exit = loop {
        match events.recv_timeout(Duration::from_secs(20)).unwrap() {
            HostEvent::Output(chunk) => output.push_str(&chunk),
            exit => break exit,
        }
    };
    assert!(output.contains("fatal: boom"), "{output:?}");
    assert_eq!(exit, HostEvent::Exit { code: Some(3), signal: None });
}

#[test]
fn spawning_a_missing_host_binary_fails() {
    let error = HostProcess::spawn(Path::new("/no/such/devtunnel"), &args(&["host", "x"]), |_| {})
        .err()
        .unwrap();
    assert_eq!(error.kind(), std::io::ErrorKind::NotFound);
}
