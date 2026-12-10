//! Unit coverage for the JavaScript-compatible pieces of `transcripts`.
//! End-to-end parity with the old TypeScript parsers lives in
//! `test/transcripts-parity.test.ts`.

use std::fs;
use std::time::{Duration, UNIX_EPOCH};

use coc_native_core::transcripts::json::Json;
use coc_native_core::transcripts::{iso_time, read_copilot_session_state, snippet_for_query};

fn stringify(text: &str) -> String {
    Json::parse(text).expect("valid JSON").stringify()
}

#[test]
fn numbers_print_like_javascript() {
    for (input, expected) in [
        ("0", "0"),
        ("-0", "0"),
        ("1.0", "1"),
        ("1.5", "1.5"),
        ("-2.25", "-2.25"),
        ("100", "100"),
        ("1e21", "1e+21"),
        ("1e20", "100000000000000000000"),
        ("1e-7", "1e-7"),
        ("0.000001", "0.000001"),
        ("123456789012345678901234", "1.2345678901234569e+23"),
        ("12345678901234567890", "12345678901234567000"),
        ("0.1", "0.1"),
        ("5e-324", "5e-324"),
    ] {
        assert_eq!(stringify(input), expected, "{input}");
    }
}

#[test]
fn objects_keep_insertion_order_and_last_duplicate_value() {
    assert_eq!(stringify(r#"{"b":1,"a":2,"b":3}"#), r#"{"b":3,"a":2}"#);
    let many: Vec<String> = (0..40).map(|i| format!(r#""k{i}":{i}"#)).collect();
    let text = format!("{{{},\"k5\":\"last\"}}", many.join(","));
    let value = Json::parse(&text).unwrap();
    assert_eq!(value.get("k5"), Some(&Json::Str("last".into())));
    assert!(value.stringify().starts_with(r#"{"k0":0,"k1":1,"k2":2,"k3":3,"k4":4,"k5":"last""#));
}

#[test]
fn strings_escape_like_json_stringify() {
    assert_eq!(stringify(r#""q\"\\\u0001 é\n\t""#), "\"q\\\"\\\\\\u0001\u{2028}é\\n\\t\"");
}

#[test]
fn iso_time_matches_date_to_iso_string() {
    assert_eq!(iso_time(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
    assert_eq!(
        iso_time(UNIX_EPOCH + Duration::from_millis(1_781_526_896_789)),
        "2026-06-15T12:34:56.789Z"
    );
    assert_eq!(
        iso_time(UNIX_EPOCH + Duration::from_micros(951_782_400_000_999)),
        "2000-02-29T00:00:00.000Z"
    );
}

#[test]
fn snippets_use_utf16_windows_and_javascript_case_folding() {
    let raw = format!("{}İstanbul{}", "a".repeat(70), "b ".repeat(40));
    // `'İ'.toLowerCase()` is two code units ("i̇"), so plain "istanbul" misses, as in JS.
    assert_eq!(snippet_for_query(&raw, "istanbul"), None);
    let snippet = snippet_for_query(&raw, "İSTANBUL").expect("matches");
    assert_eq!(snippet, format!("{}İstanbul{}", "a".repeat(60), "b ".repeat(30).trim_end()));
    assert_eq!(snippet_for_query("Hello\n\n  World", "world"), Some("Hello World".into()));
    assert_eq!(snippet_for_query("abc", "   "), None);
    assert_eq!(snippet_for_query("abc", "zzz"), None);
    assert_eq!(snippet_for_query("😀😀 tail", "TAIL"), Some("😀😀 tail".into()));
}

#[test]
fn copilot_null_line_poisons_the_log() {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir(dir.path().join("s")).unwrap();
    let ok = r#"{"type":"user.message","data":{"content":"hi"}}"#;
    fs::write(dir.path().join("s/events.jsonl"), format!("{ok}\n")).unwrap();
    assert!(read_copilot_session_state(dir.path(), "s").is_some());
    fs::write(dir.path().join("s/events.jsonl"), format!("{ok}\nnull\n")).unwrap();
    assert_eq!(read_copilot_session_state(dir.path(), "s"), None);
}

#[cfg(unix)]
#[test]
fn store_walk_skips_symlinks() {
    use coc_native_core::transcripts::{TranscriptFormat, TranscriptStore};

    let dir = tempfile::tempdir().unwrap();
    let meta = r#"{"type":"session_meta","payload":{"id":"a","cwd":"/r"}}"#;
    fs::write(dir.path().join("rollout-a.jsonl"), meta).unwrap();
    std::os::unix::fs::symlink(
        dir.path().join("rollout-a.jsonl"),
        dir.path().join("rollout-link.jsonl"),
    )
    .unwrap();
    let store = TranscriptStore::new(TranscriptFormat::Codex, 10);
    let listed = store.list(&[dir.path().to_path_buf()], Some("rollout-"));
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].metadata.id, "a");
}
