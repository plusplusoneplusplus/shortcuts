//! One-shot RPCs against `tests/fixtures/codex_client/fake-app-server.mjs`
//! (skipped without `node`).

use std::path::PathBuf;
use std::process::Command;
use std::time::{Duration, Instant};

use super::*;

fn spawn(mode: Option<&str>) -> Option<(CodexAppServerSpawnOptions, tempfile::TempDir)> {
    let node = std::env::var("NODE").unwrap_or_else(|_| "node".into());
    if !Command::new(&node).arg("--version").output().is_ok_and(|o| o.status.success()) {
        eprintln!("skipped: node not found");
        return None;
    }
    let dir = tempfile::tempdir().expect("tempdir");
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/codex_client/fake-app-server.mjs");
    let mut env: Vec<(String, String)> =
        std::env::vars().filter(|(k, _)| k != "FAKE_RPC").collect();
    env.push(("FAKE_CODEX_LOG".into(), dir.path().join("log.txt").to_string_lossy().into_owned()));
    env.push(("FAKE_RPC".into(), mode.unwrap_or("").into()));
    let options = CodexAppServerSpawnOptions {
        command: node,
        prefix_args: vec![script.to_string_lossy().into_owned()],
        env: Some(env),
    };
    Some((options, dir))
}

fn log(dir: &tempfile::TempDir) -> Vec<String> {
    std::fs::read_to_string(dir.path().join("log.txt"))
        .unwrap_or_default()
        .lines()
        .map(str::to_owned)
        .collect()
}

macro_rules! fake {
    ($mode:expr) => {
        match spawn($mode) {
            Some(fake) => fake,
            None => return,
        }
    };
}

#[test]
fn reads_rate_limits() {
    let (spawn, dir) = fake!(None);
    let result = read_rate_limits(&spawn, RATE_LIMITS_TIMEOUT).expect("rate limits");
    assert_eq!(
        result.as_deref(),
        Some(r#"{"rateLimits":{"primary":{"usedPercent":42,"windowDurationMins":300}}}"#)
    );
    assert_eq!(log(&dir)[1..], ["initialize", "initialized", "account/rateLimits/read"]);
}

#[test]
fn rate_limits_error_answer() {
    let (spawn, _dir) = fake!(Some("error"));
    assert_eq!(
        read_rate_limits(&spawn, RATE_LIMITS_TIMEOUT),
        Err("rate limits unavailable".into())
    );
}

#[test]
fn rate_limits_early_exit_keeps_code_and_stderr() {
    let (spawn, _dir) = fake!(Some("exit"));
    assert_eq!(
        read_rate_limits(&spawn, RATE_LIMITS_TIMEOUT),
        Err("Codex app-server stdio exited before returning rate limits (exit code 2): not signed in".into())
    );
}

#[test]
fn rate_limits_time_out() {
    let (spawn, _dir) = fake!(Some("hang"));
    let started = Instant::now();
    assert_eq!(
        read_rate_limits(&spawn, Duration::from_millis(500)),
        Err(RATE_LIMITS_TIMED_OUT.into())
    );
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[test]
fn missing_binary_is_the_spawn_error() {
    let spawn = CodexAppServerSpawnOptions {
        command: "coc-no-such-codex-binary".into(),
        prefix_args: Vec::new(),
        env: None,
    };
    let error = read_rate_limits(&spawn, RATE_LIMITS_TIMEOUT).expect_err("fails");
    assert!(error.contains("coc-no-such-codex-binary"), "{error}");
    assert!(
        matches!(compact_thread(&spawn, "t"), Err(CompactError::Failed(m)) if m.contains("coc-no-such-codex-binary"))
    );
}

#[test]
fn compacts_and_reports_first_and_last_totals() {
    let (spawn, dir) = fake!(Some("compacted"));
    let done = compact_thread(&spawn, "thread-x").expect("compacted");
    assert_eq!(done, Compaction { first_total: Some(5000.0), latest_total: Some(1200.0) });
    assert_eq!(
        log(&dir)[1..],
        ["initialize", "initialized", "thread/resume", "thread/compact/start"]
    );
}

#[test]
fn compaction_item_also_finishes() {
    let (spawn, _dir) = fake!(Some("item"));
    let done = compact_thread(&spawn, "thread-x").expect("compacted");
    assert_eq!(done.latest_total, Some(1200.0));
}

#[test]
fn compaction_unsupported() {
    let (spawn, _dir) = fake!(Some("unsupported"));
    assert_eq!(compact_thread(&spawn, "thread-x"), Err(CompactError::Unsupported));
}

#[test]
fn compaction_errors() {
    let (spawn, _dir) = fake!(Some("compact-error"));
    assert_eq!(
        compact_thread(&spawn, "thread-x"),
        Err(CompactError::Failed("compaction failed".into()))
    );
    let (spawn, _dir) = fake!(Some("compacted"));
    assert_eq!(
        compact_thread(&spawn, "missing"),
        Err(CompactError::Failed(
            "Codex thread/resume failed for thread missing: thread not found".into()
        ))
    );
    let (spawn, _dir) = fake!(Some("exit"));
    assert_eq!(
        compact_thread(&spawn, "thread-x"),
        Err(CompactError::Failed(
            "Codex app-server stdio exited before completing compaction (exit code 4): crashed while compacting".into()
        ))
    );
}

#[test]
fn usage_total_follows_the_nullish_fallback() {
    let total = |text: &str| usage_total(&Json::parse(text).expect("json"));
    assert_eq!(
        total(r#"{"tokenUsage":{"last":{"totalTokens":7},"total":{"totalTokens":9}}}"#),
        Some(7.0)
    );
    assert_eq!(
        total(r#"{"tokenUsage":{"last":{"totalTokens":null},"total":{"totalTokens":9}}}"#),
        Some(9.0)
    );
    assert_eq!(total(r#"{"tokenUsage":{"total":{"totalTokens":9}}}"#), Some(9.0));
    assert_eq!(
        total(r#"{"tokenUsage":{"last":{"totalTokens":"7"},"total":{"totalTokens":9}}}"#),
        None
    );
    assert_eq!(total(r#"{}"#), None);
    let item = |text: &str| is_compaction_item(&Json::parse(text).expect("json"));
    assert!(item(r#"{"item":{"type":"contextCompaction"}}"#));
    assert!(item(r#"{"item":{"item_type":"context_compaction"}}"#));
    assert!(!item(r#"{"item":{"type":"agentMessage","item_type":"context_compaction"}}"#));
    assert!(!item(r#"{}"#));
}
