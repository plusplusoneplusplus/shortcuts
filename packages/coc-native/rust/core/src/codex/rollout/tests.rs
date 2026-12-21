use super::*;
use std::io::Write;

fn token_line(total: Option<f64>, window: Option<f64>) -> String {
    let info = match total {
        None => serde_json::json!(null),
        Some(total) => serde_json::json!({
            "total_token_usage": { "total_tokens": total + 100.0 },
            "last_token_usage": { "total_tokens": total },
            "model_context_window": window,
        }),
    };
    serde_json::json!({
        "timestamp": "2026-07-25T00:00:00.000Z",
        "type": "event_msg",
        "payload": { "type": "token_count", "info": info, "rate_limits": null },
    })
    .to_string()
}

fn compacted_line() -> String {
    format!(
        r#"{{"timestamp":"2026-07-25T00:00:01.000Z","type":"compacted","payload":{{"message":"{}"}}}}"#,
        "x".repeat(100)
    )
}

fn write_rollout(root: &Path, date: &str, thread: &str, lines: &[String]) -> PathBuf {
    let dir = root.join(date);
    fs::create_dir_all(&dir).unwrap();
    let path = dir.join(format!("rollout-2026-07-25T00-00-00-{thread}.jsonl"));
    fs::write(&path, lines.join("\n") + "\n").unwrap();
    path
}

#[test]
fn reads_the_newest_token_count_and_window() {
    let root = tempfile::tempdir().unwrap();
    write_rollout(
        root.path(),
        "2026/07/25",
        "t1",
        &[
            token_line(Some(1000.0), Some(258_400.0)),
            r#"{"type":"event_msg","payload":{"type":"agent_message"}}"#.into(),
            token_line(Some(76_223.0), Some(258_400.0)),
        ],
    );
    let (usage, path) = read_context_usage("t1", root.path(), None).unwrap();
    assert_eq!(usage.current_tokens, 76_223.0);
    assert_eq!(usage.token_limit, Some(258_400.0));
    assert!(path.to_string_lossy().contains("t1"));
}

#[test]
fn null_window_and_null_info() {
    let root = tempfile::tempdir().unwrap();
    write_rollout(
        root.path(),
        "2026/07/25",
        "t1",
        &[token_line(Some(4000.0), None), token_line(None, None), "{not json".into()],
    );
    let (usage, _) = read_context_usage("t1", root.path(), None).unwrap();
    assert_eq!(usage, RolloutTokenUsage { current_tokens: 4000.0, token_limit: None });
}

#[test]
fn missing_inputs_yield_nothing() {
    let root = tempfile::tempdir().unwrap();
    assert!(read_context_usage("t1", root.path(), None).is_none());
    assert!(read_context_usage("", root.path(), None).is_none());
    assert!(read_context_usage("t1", Path::new(""), None).is_none());
    assert!(read_context_usage("t1", &root.path().join("nope"), None).is_none());
    assert!(read_model(&root.path().join("nope")).is_none());
    assert_eq!(size(&root.path().join("nope")), None);
    let scan = scan_compactions(&root.path().join("nope"), 7);
    assert_eq!(scan, RolloutCompactionScan { end_offset: 7, ..Default::default() });
}

#[test]
fn walks_newest_date_first_and_uses_a_live_cache() {
    let root = tempfile::tempdir().unwrap();
    let old = write_rollout(root.path(), "2025/12/31", "t1", &[token_line(Some(1.0), None)]);
    let new = write_rollout(root.path(), "2026/01/02", "t1", &[token_line(Some(2.0), None)]);
    // A same-named file outside the date tree, and a file for another thread.
    fs::write(root.path().join("rollout-x-t1.jsonl"), "").unwrap();
    write_rollout(root.path(), "2026/02/01", "other", &[token_line(Some(3.0), None)]);
    assert_eq!(locate("t1", root.path(), None), Some(new.clone()));
    assert_eq!(locate("t1", root.path(), Some(&old)), Some(old.clone()));
    let gone = root.path().join("gone.jsonl");
    assert_eq!(locate("t1", root.path(), Some(&gone)), Some(new));
}

#[test]
fn drops_lines_cut_by_the_tail_window() {
    let root = tempfile::tempdir().unwrap();
    // One huge record before the newest token_count pushes everything older
    // out of the window; a record cut by the window start is skipped.
    let filler = format!(r#"{{"type":"event_msg","payload":{{"text":"{}"}}}}"#, "y".repeat(70_000));
    let path = write_rollout(
        root.path(),
        "2026/07/25",
        "t1",
        &[token_line(Some(10.0), None), filler, token_line(Some(20.0), Some(9.0))],
    );
    assert_eq!(read_tail_usage(&path).unwrap().current_tokens, 20.0);
    let path = write_rollout(
        root.path(),
        "2026/07/26",
        "t2",
        &[token_line(Some(10.0), None), format!(r#"{{"x":"{}"}}"#, "y".repeat(70_000))],
    );
    assert_eq!(read_tail_usage(&path), None);
}

#[test]
fn model_from_tail_then_head() {
    let root = tempfile::tempdir().unwrap();
    let ctx = |model: &str| {
        serde_json::json!({ "type": "turn_context", "payload": { "model": model } }).to_string()
    };
    let path = write_rollout(root.path(), "2026/07/25", "t1", &[ctx("a"), ctx("  b  ")]);
    assert_eq!(read_model(&path).as_deref(), Some("b"));
    let filler = format!(r#"{{"x":"{}"}}"#, "y".repeat(70_000));
    let path = write_rollout(root.path(), "2026/07/26", "t2", &[ctx("head-model"), filler]);
    assert_eq!(read_model(&path).as_deref(), Some("head-model"));
    let path = write_rollout(root.path(), "2026/07/27", "t3", &[ctx(" ")]);
    assert_eq!(read_model(&path), None);
}

#[test]
fn compacted_heads() {
    assert!(is_compacted_head(r#"{"timestamp":"t","type":"compacted","payload":{}}"#));
    assert!(is_compacted_head(r#"  { "type" : "compacted" }"#));
    assert!(is_compacted_head("{\"timestamp\" :\"\" , \"type\":\"compacted\""));
    assert!(!is_compacted_head(r#"{"timestamp":"t","type":"event_msg"}"#));
    assert!(!is_compacted_head(r#"{"payload":{"type":"compacted"}}"#));
    assert!(!is_compacted_head(r#"{"timestamp":1,"type":"compacted"}"#));
    assert!(!is_compacted_head(r#"{"type":"compactedX"}"#));
}

#[test]
fn scans_compactions_with_tokens_around_them() {
    let root = tempfile::tempdir().unwrap();
    let lines = [
        token_line(Some(100.0), None),
        token_line(Some(900.0), None),
        compacted_line(),
        token_line(Some(50.0), None),
        compacted_line(),
    ];
    let path = write_rollout(root.path(), "2026/07/25", "t1", &lines);
    let scan = scan_compactions(&path, 0);
    let first_offset = (lines[0].len() + lines[1].len() + 2) as u64;
    let second_offset = first_offset + (lines[2].len() + lines[3].len() + 2) as u64;
    assert_eq!(
        scan.compactions,
        vec![
            RolloutCompaction {
                offset: first_offset,
                tokens_before: Some(900.0),
                tokens_after: Some(50.0)
            },
            RolloutCompaction {
                offset: second_offset,
                tokens_before: Some(50.0),
                tokens_after: None
            },
        ]
    );
    assert_eq!(scan.first_tokens, Some(100.0));
    assert_eq!(scan.last_tokens, Some(50.0));
    assert_eq!(scan.end_offset, size(&path).unwrap());

    // Resuming from the end finds nothing new.
    let again = scan_compactions(&path, scan.end_offset);
    assert_eq!(again, RolloutCompactionScan { end_offset: scan.end_offset, ..Default::default() });
}

#[test]
fn a_line_still_being_written_waits_for_the_next_scan() {
    let root = tempfile::tempdir().unwrap();
    let path = write_rollout(root.path(), "2026/07/25", "t1", &[token_line(Some(1.0), None)]);
    let whole = size(&path).unwrap();
    let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
    file.write_all(&compacted_line().as_bytes()[..40]).unwrap();
    let scan = scan_compactions(&path, 0);
    assert!(scan.compactions.is_empty());
    assert_eq!(scan.end_offset, whole);
    file.write_all(&compacted_line().as_bytes()[40..]).unwrap();
    file.write_all(b"\n").unwrap();
    let scan = scan_compactions(&path, whole);
    assert_eq!(scan.compactions.len(), 1);
    assert_eq!(scan.compactions[0].offset, whole);
}

#[test]
fn huge_lines_across_chunks_keep_only_their_head() {
    let root = tempfile::tempdir().unwrap();
    let huge = format!(
        r#"{{"timestamp":"t","type":"compacted","payload":{{"m":"{}"}}}}"#,
        "z".repeat(SCAN_CHUNK_BYTES * 2 + 17)
    );
    // A long token_count-looking line is never parsed.
    let long_token = format!(
        r#"{{"payload":{{"type":"token_count","pad":"{}","info":{{"last_token_usage":{{"total_tokens":5}}}}}}}}"#,
        "p".repeat(LONG_LINE_BYTES)
    );
    let lines = [token_line(Some(7.0), None), huge, long_token, token_line(Some(8.0), None)];
    let path = write_rollout(root.path(), "2026/07/25", "t1", &lines);
    let scan = scan_compactions(&path, 0);
    assert_eq!(scan.compactions.len(), 1);
    assert_eq!(scan.compactions[0].offset, (lines[0].len() + 1) as u64);
    assert_eq!(scan.compactions[0].tokens_before, Some(7.0));
    assert_eq!(scan.compactions[0].tokens_after, Some(8.0));
    assert_eq!(scan.end_offset, size(&path).unwrap());
}
