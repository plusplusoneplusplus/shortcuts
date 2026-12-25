//! Running a one-click install against fake package managers on PATH.
#![cfg(unix)]

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::time::Duration;

use coc_native_core::language_servers::host::HostFacts;
use coc_native_core::language_servers::install::{install, InstallResult};
use tokio::sync::oneshot;

const LIMIT: Duration = Duration::from_secs(20);

/// A machine whose PATH holds only `tools`, each a shell script.
fn begin(
    dir: &Path,
    id: &str,
    tools: &[(&str, &str)],
    timeout: Duration,
) -> oneshot::Receiver<InstallResult> {
    let bin = dir.join("bin");
    fs::create_dir_all(&bin).unwrap();
    for (name, body) in tools {
        let file = bin.join(name);
        if !file.exists() {
            fs::write(&file, format!("#!/bin/sh\n{body}\n")).unwrap();
            fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
    let facts = HostFacts { node_path: "node".into(), ..HostFacts::default() };
    let data_dir = dir.join("data").to_string_lossy().into_owned();
    let env = [("PATH".to_owned(), bin.to_string_lossy().into_owned())];
    let ctx = facts.context(&data_dir, None, Some(&env));
    install(data_dir, id.to_owned(), ctx, facts, timeout)
}

fn finish(installed: oneshot::Receiver<InstallResult>) -> InstallResult {
    installed.blocking_recv().unwrap()
}

#[test]
fn installs_into_the_managed_folder() {
    let dir = tempfile::tempdir().unwrap();
    finish(begin(dir.path(), "go", &[("go", "echo \"$@\" > \"$GOBIN/ran\"")], LIMIT)).unwrap();
    let ran = dir.path().join("data/language-servers/go/bin/ran");
    assert!(fs::read_to_string(ran).unwrap().contains("gopls"));
}

#[test]
fn installs_the_typescript_server_with_a_typescript_it_can_drive() {
    let dir = tempfile::tempdir().unwrap();
    finish(begin(dir.path(), "typescript", &[("npm", "echo \"$@\" > \"$3/ran\"")], LIMIT)).unwrap();
    let ran = fs::read_to_string(dir.path().join("data/language-servers/typescript/ran")).unwrap();
    assert!(ran.ends_with(" typescript-language-server typescript@5\n"), "{ran}");
}

#[test]
fn shares_one_install_between_concurrent_calls() {
    let dir = tempfile::tempdir().unwrap();
    let tools = [("go", "echo x >> \"$GOBIN/runs\"; sleep 0.5")];
    let first = begin(dir.path(), "go", &tools, LIMIT);
    let second = begin(dir.path(), "go", &tools, LIMIT);
    finish(first).unwrap();
    finish(second).unwrap();
    let runs = dir.path().join("data/language-servers/go/bin/runs");
    assert_eq!(fs::read_to_string(runs).unwrap(), "x\n");
}

#[test]
fn reports_a_failure_with_the_end_of_its_output() {
    let dir = tempfile::tempdir().unwrap();
    let failing = [("go", "echo network unreachable >&2; exit 1")];
    let message = finish(begin(dir.path(), "go", &failing, LIMIT)).unwrap_err();
    assert!(message.contains("network unreachable"), "{message}");
}

#[test]
fn stops_an_install_that_takes_too_long() {
    let dir = tempfile::tempdir().unwrap();
    let stuck = [("go", "exec sleep 60")];
    let message = finish(begin(dir.path(), "go", &stuck, Duration::from_millis(300))).unwrap_err();
    assert!(message.contains("timed out"), "{message}");
}

#[test]
fn says_which_package_manager_is_missing_and_what_cannot_be_installed() {
    let dir = tempfile::tempdir().unwrap();
    let message = finish(begin(dir.path(), "csharp", &[], LIMIT)).unwrap_err();
    assert!(message.contains("dotnet"), "{message}");
    assert!(finish(begin(dir.path(), "kotlin", &[], LIMIT)).is_err());
}
