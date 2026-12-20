use coc_native_core::forge_review::*;
use serde_json::{json, Value};

fn parsed(response: &str) -> Value {
    serde_json::from_str(&parse_findings(response).unwrap()).unwrap()
}

#[test]
fn stats_keep_first_seen_key_order() {
    let comments = vec![
        json!({"severity": "warning", "category": "style", "rule": "b"}),
        json!({"severity": "error", "category": "bug", "rule": "a"}),
        json!({"severity": "warning", "category": "style", "rule": "b"}),
        json!({"severity": "info", "category": "general", "rule": ""}),
    ];
    assert_eq!(
        compute_stats(&comments),
        r#"{"totalComments":4,"bySeverity":{"error":1,"warning":2,"info":1,"suggestion":0},"byCategory":{"style":2,"bug":1,"general":1},"byRule":{"b":2,"a":1}}"#
    );
    assert_eq!(derive_assessment(1.0, 5.0), "fail");
    assert_eq!(derive_assessment(0.0, 1.0), "needs-attention");
    assert_eq!(derive_assessment(0.0, 0.0), "pass");
}

#[test]
fn extract_json_tries_direct_then_fences_then_span() {
    assert_eq!(extract_json(" [1] "), Some(json!([1])));
    assert_eq!(extract_json("a ```json\nnope\n``` ```\n{\"x\":1}\n```"), Some(json!({"x": 1})));
    assert_eq!(extract_json("see {\"x\":2} ok"), Some(json!({"x": 2})));
    assert_eq!(extract_json("no json here"), None);
}

#[test]
fn findings_normalize_and_skip_unusable_entries() {
    let found = parsed(
        r#"{"findings":[
            {"file":"a.ts","description":"d","severity":" HIGH ","category":"Security gap","line":3,"rule":"r"},
            {"filePath":"b.ts"},
            {"filePath":"c.ts","description":"d","line":2,"endLine":5}
        ]}"#,
    );
    assert_eq!(found[0]["severity"], "error");
    assert_eq!(found[0]["category"], "security");
    assert_eq!(found[0]["lineRange"], json!({"startLine": 3, "endLine": 3}));
    assert_eq!(found[0]["rule"], "r");
    assert_eq!(found[1]["lineRange"], json!({"startLine": 2, "endLine": 5}));
    assert_eq!(found.as_array().unwrap().len(), 2);
    assert_eq!(
        parsed("a single {\"description\":\"d\",\"file\":\"z\"} finding")[0]["filePath"],
        "z"
    );
}

#[test]
fn findings_error_where_the_js_parser_threw() {
    let err = parse_findings(r#"[{"filePath":"a","description":"d","severity":5}]"#).unwrap_err();
    assert_eq!(err, "raw.toLowerCase is not a function");
    assert!(parse_findings("[null]").unwrap_err().contains("reading 'filePath'"));
}

#[test]
fn prompt_names_the_source_and_focus_files() {
    let source = json!({"kind": "pr-iteration", "repositoryRoot": "/r", "pullRequestId": 7, "iterationId": 3});
    let prompt = build_prompt(&source, &["a.ts".to_string(), "b.ts".to_string()]);
    assert!(
        prompt.starts_with("Review the code changes from pull request #7 iteration 3 in /r.\n\n")
    );
    assert!(prompt.contains("Focus only on these files: a.ts, b.ts\n\nReturn your findings"));
    assert!(!build_prompt(&source, &[]).contains("Focus only"));
}
