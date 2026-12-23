use super::*;

const CALL: &str = r#"{"kind":"model_call","input_tokens":100,"cached_tokens":40,"cache_write_tokens":10,"output_tokens":20,"cost_usd":0.5}"#;

#[test]
fn sums_model_calls_and_ignores_other_records() {
    let text = format!(
        "{CALL}\n{{\"kind\":\"tool\",\"x\":\"model_call\"}}\n{}\n",
        r#"{"kind":"model_call","input_tokens":50,"output_tokens":5,"cost_usd":0.25}"#
    );
    let usage = parse_usage(&text, None).unwrap();
    assert_eq!(usage.input_tokens, 150.0);
    assert_eq!(usage.output_tokens, 25.0);
    assert_eq!(usage.cache_read_tokens, 40.0);
    assert_eq!(usage.cache_write_tokens, 10.0);
    assert_eq!(usage.total_tokens, 175.0);
    assert_eq!(usage.turn_count, 2.0);
    assert_eq!(usage.cost_usd, Some(0.75));
    assert_eq!(usage.token_limit, None);
    assert_eq!(usage.current_tokens, None);
}

#[test]
fn only_whole_parsable_lines_count() {
    assert_eq!(parse_usage(CALL, None), None);
    assert_eq!(parse_usage("", None), None);
    let text = format!("not json \"model_call\"\n{CALL}\n{CALL}");
    assert_eq!(parse_usage(&text, None).unwrap().turn_count, 1.0);
}

#[test]
fn cost_stays_unset_when_unpriced_and_bad_counts_are_zero() {
    let text =
        "{\"kind\":\"model_call\",\"input_tokens\":-5,\"output_tokens\":\"7\",\"cost_usd\":null}\n";
    let usage = parse_usage(text, Some(1000.0)).unwrap();
    assert_eq!(usage.input_tokens, 0.0);
    assert_eq!(usage.output_tokens, 0.0);
    assert_eq!(usage.cost_usd, None);
    // No input on the latest call: no meter.
    assert_eq!(usage.token_limit, None);
}

#[test]
fn context_meter_uses_the_latest_non_compaction_call() {
    let text = format!(
        "{CALL}\n{}\n",
        r#"{"kind":"model_call","purpose":"compaction","input_tokens":900,"output_tokens":90}"#
    );
    let usage = parse_usage(&text, Some(200_000.0)).unwrap();
    assert_eq!(usage.token_limit, Some(200_000.0));
    assert_eq!(usage.current_tokens, Some(120.0));
}

#[test]
fn compactions_with_offsets_triggers_and_errors() {
    let first = r#"{"kind":"compaction","reason":"threshold","tokens_before":5000,"estimated_tokens_after":800}"#;
    let second =
        r#"{"kind":"compaction_failed","reason":"weird","error":"boom","tokens_before":0}"#;
    let text = format!("{first}\né{CALL}\n{second}\n{{\"kind\":\"compaction\"");
    let events = parse_compactions(&text);
    assert_eq!(events.len(), 2);
    assert_eq!(
        events[0],
        JournalCompaction {
            offset: 0,
            completed: true,
            trigger: "threshold",
            tokens_before: Some(5000.0),
            tokens_after: Some(800.0),
            error: None,
        }
    );
    let second_offset = first.len() + 1 + "é".len() + CALL.len() + 1;
    assert_eq!(
        events[1],
        JournalCompaction {
            offset: second_offset,
            completed: false,
            trigger: "other",
            tokens_before: None,
            tokens_after: None,
            error: Some("boom".into()),
        }
    );
    assert!(parse_compactions("{\"kind\":\"compaction\"}").is_empty());
}

#[test]
fn journal_paths_only_for_session_folder_names() {
    let home = Path::new("/h");
    assert_eq!(
        journal_path(home, "sess-1.a_b"),
        Some(home.join("sessions").join("sess-1.a_b").join("log").join("journal.jsonl"))
    );
    for bad in ["", ".x", "-x", "a/b", "a..b", "a b", "é"] {
        assert_eq!(journal_path(home, bad), None, "{bad}");
    }
}

#[test]
fn reads_only_what_was_appended() {
    let dir = tempfile::tempdir().unwrap();
    let journal = dir.path().join("journal.jsonl");
    assert_eq!(journal_size(&journal), 0);
    assert_eq!(read_since(&journal, 0), None);
    std::fs::write(&journal, format!("{CALL}\n")).unwrap();
    let start = journal_size(&journal);
    assert_eq!(read_since(&journal, start), None);
    std::fs::write(&journal, format!("{CALL}\n{CALL}\n")).unwrap();
    assert_eq!(read_since(&journal, start).unwrap(), format!("{CALL}\n"));
}

#[test]
fn reads_models_with_and_without_a_display_name() {
    let model = |id: &str, name: &str| FreehandModel { id: id.into(), name: name.into() };
    assert_eq!(
        parse_models("gpt-6-astra  (GPT-6 Astra)\nclaude-opus-5-5\n\n"),
        [model("gpt-6-astra", "GPT-6 Astra"), model("claude-opus-5-5", "claude-opus-5-5")]
    );
    assert_eq!(
        parse_models("m1\r\nnot a model line here\r\nm2  (Two (2))\r\nm3 ()\nm4 (x\nm(5)\n"),
        [model("m1", "m1"), model("m2", "Two (2)"), model("m(5)", "m(5)")]
    );
}

#[test]
fn a_freehand_that_cannot_run_says_why() {
    let launch = AcpSpawnOptions {
        command: "coc-no-such-freehand".into(),
        args: vec!["models".into()],
        cwd: None,
        env: None,
    };
    assert_eq!(list_models(&launch).unwrap_err(), "spawn coc-no-such-freehand ENOENT");
}
