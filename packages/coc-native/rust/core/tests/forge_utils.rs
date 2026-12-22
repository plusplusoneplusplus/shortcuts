use coc_native_core::forge_utils::{
    ai_response::*, final_reply::*, paste::*, preview::*, template::*, version::*,
};
use serde_json::json;
use std::collections::HashMap;

fn units(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

fn fields(names: &[&str]) -> Vec<String> {
    names.iter().map(|s| s.to_string()).collect()
}

#[test]
fn versions_follow_number_semantics() {
    assert_eq!(compare_versions("1.2.3", "1.2.4"), Some(-1));
    assert_eq!(compare_versions("2", "1.9.9"), Some(1));
    assert_eq!(compare_versions("1.0", "1.0.0"), Some(0));
    assert_eq!(compare_versions("0x10", "16"), Some(0));
    assert_eq!(compare_versions("1..2", "1.0.2"), Some(0));
    for bad in ["", "1.2.3.4", "1.x", "-1", "abc", "Infinity", "0x"] {
        assert_eq!(compare_versions(bad, "1.0.0"), None, "{bad}");
    }
}

#[test]
fn extract_json_prefers_fences_then_the_first_structure() {
    assert_eq!(extract_json("x ```json\n{\"a\":1}\n``` y").as_deref(), Some("{\"a\":1}"));
    assert_eq!(extract_json("see [1,2] then {\"a\":[3]}").as_deref(), Some("[3]"));
    assert_eq!(extract_json("text {\"a\":1} tail {\"b\":2}").as_deref(), Some("{\"b\":2}"));
    assert_eq!(
        extract_json("name: Ada\nage = 3").as_deref(),
        Some("{\"name\":\"Ada\",\"age\":\"3\"}")
    );
    assert_eq!(extract_json("nothing here"), None);
}

#[test]
fn parse_ai_response_coerces_and_repairs() {
    let got =
        parse_ai_response("{'Ok': 'yes', n: '4', s: 'x',}", &fields(&["ok", "n", "s", "gone"]))
            .unwrap();
    let got: Vec<(&str, &str)> = got.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    assert_eq!(got, [("ok", "true"), ("n", "4"), ("s", "\"x\""), ("gone", "null")]);
    let rebuilt = parse_ai_response(
        r#"[{"field":"a","value":1},{"key":"b","value":{"z":1,"y":2}}]"#,
        &fields(&["a", "b"]),
    )
    .unwrap();
    assert_eq!(rebuilt[1].1, r#"{"z":1,"y":2}"#);
    assert_eq!(
        parse_ai_response("[1,2]", &fields(&["a"])).unwrap_err(),
        "AI returned array instead of object"
    );
    let text = parse_ai_response("The status is done and count: 7", &fields(&["status", "count"]))
        .unwrap();
    assert_eq!(text, [("status".into(), "\"done\"".into()), ("count".into(), "7".into())]);
    assert_eq!(
        parse_ai_response("hello", &fields(&["x"])).unwrap_err(),
        "No JSON found in AI response"
    );
}

#[test]
fn templates_preserve_special_and_report_missing() {
    let values = HashMap::from([("name".to_string(), "World".to_string())]);
    let loose = Options { strict: false, missing: Missing::Empty, preserve_special: true };
    assert_eq!(
        substitute("Hi {{name}} {{ITEMS}} {{x}}!", &values, loose).unwrap(),
        "Hi World {{ITEMS}} !"
    );
    let keep = Options { missing: Missing::Preserve, ..loose };
    assert_eq!(substitute("{{x}}", &values, keep).unwrap(), "{{x}}");
    let strict = Options { strict: true, ..loose };
    assert_eq!(substitute("{{x}}", &values, strict), Err(MissingVariable("x".into())));
    assert_eq!(extract_variables("{{a}} {{ITEMS}} {{a}}", true), ["a"]);
    assert_eq!(extract_variables("{{a}} {{ITEMS}}", false), ["a", "ITEMS"]);
    assert!(has_variables("{{a}}") && !has_variables("{a}"));
}

#[test]
fn previews_strip_markup_and_truncate_in_utf16() {
    let got = compute_message_preview(
        &units(
            "<chat-style>x</chat-style>\nSee [docs](http://x) `code` ```\nblock\n``` <b>now</b>",
        ),
        120,
    );
    assert_eq!(got, Some(units("See docs now")));
    assert_eq!(compute_message_preview(&units("```x```"), 120), None);
    assert_eq!(compute_message_preview(&units("abcdef  "), 3), Some(units("abc")));
    let reply = compute_reply_preview(&units(
        "## Title\nOutcome: **fixed** `a.ts` see https://x.y/z.\n- done",
    ));
    assert_eq!(reply, Some(units("fixed a.ts see done")));
}

#[test]
fn final_reply_uses_text_after_the_last_tool() {
    let turns = vec![
        json!({"role": "user", "content": "go"}),
        json!({"role": "assistant", "timeline": [
            {"type": "content", "content": "working"},
            {"type": "tool-complete", "toolCall": {"name": "bash", "status": "completed"}},
            {"type": "content", "content": " done "},
            {"type": "tool-complete", "toolCall": {"name": "coc_llm_tools-react"}},
        ]}),
    ];
    assert_eq!(final_reply_text(&turns).as_deref(), Some("done"));
    assert_eq!(final_reply_text(&turns[..1]), None);
    let ended_on_tool = vec![
        turns[0].clone(),
        json!({"role": "assistant", "timeline": [
            {"type": "content", "content": "ran it"},
            {"type": "tool-start", "toolCall": {"name": "bash"}},
        ]}),
    ];
    assert_eq!(final_reply_text(&ended_on_tool).as_deref(), Some(""));
    assert_eq!(latest_note_text(&ended_on_tool), "ran it");
    let completed = vec![json!({"role": "assistant", "timeline": [
        {"type": "tool-complete", "toolCall": {"name": "task_complete", "status": "completed", "args": {"summary": " ok "}}},
    ]})];
    assert_eq!(final_reply_text(&completed).as_deref(), Some("ok"));
}

#[test]
fn paste_heuristics() {
    assert_eq!(sniff_content_extension("  {\"a\": 1}"), ".json");
    assert_eq!(sniff_content_extension("{oops"), ".json");
    assert_eq!(sniff_content_extension("[1, 2"), ".txt");
    assert_eq!(sniff_content_extension("[\"a\""), ".json");
    assert_eq!(sniff_content_extension("intro\n# Head"), ".md");
    assert_eq!(sniff_content_extension("plain"), ".txt");
    let big = "x".repeat(PASTE_THRESHOLD + 1);
    let (question, pasted) = separate_question_from_paste(&format!("Why?\n\n{big}"));
    assert_eq!((question.as_deref(), pasted.len()), (Some("Why?"), big.len()));
    assert_eq!(separate_question_from_paste("short\n\ntext").0, None);
    assert_eq!(build_paste_file_reference("/t/a.txt", 5.0, Some("Q")).lines().next(), Some("Q"));
}

fn scratch(name: &str) -> String {
    let dir = std::env::temp_dir().join(format!("forge-paste-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir.canonicalize().unwrap().to_string_lossy().trim_start_matches(r"\\?\").to_string()
}

fn set_age(path: &str, ms: u64) {
    let then = std::time::SystemTime::now() - std::time::Duration::from_millis(ms);
    std::fs::File::options().write(true).open(path).unwrap().set_modified(then).unwrap();
}

#[test]
fn rewrite_large_prompt_saves_the_paste_and_references_it() {
    let data = scratch("rewrite");
    assert_eq!(rewrite_large_prompt(&"x".repeat(PASTE_THRESHOLD), &data, "ws").unwrap(), None);
    let paste = "y".repeat(PASTE_THRESHOLD + 1);
    let got = rewrite_large_prompt(&format!("Why?\n\n{paste}"), &data, "ws").unwrap().unwrap();
    let dir = std::path::Path::new(&data).join("repos").join("ws").join(PASTE_CONTEXT_DIR);
    let name = std::path::Path::new(&got.file_path).file_name().unwrap().to_string_lossy();
    assert_eq!(got.file_path, dir.join(&*name).to_string_lossy());
    assert!(name.len() == 12 && name.ends_with(".txt"), "{name}");
    assert!(name[..8].bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
    assert_eq!(std::fs::read_to_string(&got.file_path).unwrap(), paste);
    assert_eq!(
        got.rewritten_prompt,
        build_paste_file_reference(&got.file_path, paste.len() as f64, Some("Why?"))
    );
    remove_paste_file(&got.file_path);
    remove_paste_file(&got.file_path);
    assert!(!std::path::Path::new(&got.file_path).exists());
    std::fs::remove_dir_all(&data).unwrap();
}

#[cfg(unix)]
#[test]
fn rewrite_large_prompt_reports_node_style_errors() {
    let data = scratch("blocked");
    std::fs::write(format!("{data}/repos"), "file").unwrap();
    let err = rewrite_large_prompt(&"x".repeat(PASTE_THRESHOLD + 1), &data, "ws").unwrap_err();
    assert_eq!(err, format!("ENOTDIR: not a directory, mkdir '{data}/repos/ws/paste-context'"));
    std::fs::remove_dir_all(&data).unwrap();
}

#[test]
fn cleanup_deletes_only_stale_regular_files() {
    let data = scratch("cleanup");
    assert_eq!(cleanup_all_stale_paste_files(&data, DEFAULT_MAX_AGE_MS), 0);
    let big = "z".repeat(PASTE_THRESHOLD + 1);
    let old = rewrite_large_prompt(&big, &data, "a").unwrap().unwrap().file_path;
    let other = rewrite_large_prompt(&big, &data, "b").unwrap().unwrap().file_path;
    let fresh = rewrite_large_prompt(&big, &data, "a").unwrap().unwrap().file_path;
    set_age(&old, 7_200_000);
    set_age(&other, 7_200_000);
    std::fs::create_dir_all(format!("{}/nested", paste_dir(&data, "a"))).unwrap();
    std::fs::write(format!("{data}/repos/loose.txt"), "x").unwrap();
    assert_eq!(cleanup_all_stale_paste_files(&data, DEFAULT_MAX_AGE_MS), 2);
    assert!(std::path::Path::new(&fresh).exists());
    set_age(&fresh, 5_000);
    assert_eq!(cleanup_all_stale_paste_files(&data, 3_600_000.0), 0);
    assert_eq!(cleanup_all_stale_paste_files(&data, 1_000.0), 1);
    std::fs::remove_dir_all(&data).unwrap();
}
