use coc_native_core::forge_tasks::*;

#[test]
fn file_names_split_known_doc_types_and_versions() {
    assert_eq!(parse_file_name("task1.md"), ("task1".into(), None));
    assert_eq!(parse_file_name("task1.plan.md"), ("task1".into(), Some("plan".into())));
    assert_eq!(parse_file_name("a.b.test.spec.md"), ("a.b.test".into(), Some("spec".into())));
    assert_eq!(parse_file_name("x.v2.MD"), ("x".into(), Some("v2".into())));
    assert_eq!(parse_file_name("a.unknown.md"), ("a.unknown".into(), None));
}

#[test]
fn sanitize_collapses_runs_and_trims_edges() {
    assert_eq!(sanitize_file_name("  --a  b/c--  "), "a-b-c");
    assert_eq!(sanitize_file_name("***"), "");
    assert_eq!(sanitize_file_name("ok_name.v1"), "ok_name.v1");
}

#[test]
fn clean_ai_response_strips_fences() {
    assert_eq!(clean_ai_response("```md\nhi\n```"), "hi");
    assert_eq!(clean_ai_response("  plain  "), "plain");
}

#[test]
fn deep_prefix_is_idempotent() {
    let once = apply_deep_mode_prefix("x");
    assert_eq!(apply_deep_mode_prefix(&once), once);
}

#[test]
fn discovery_parse_drops_bad_rows() {
    let out = parse_discovery_response(
        r#"[{"name":"a","path":"p","type":"file","category":"bogus","relevance":150,"reason":"r"},{"type":"file"},3]"#,
    );
    let v: serde_json::Value = serde_json::from_str(&out).unwrap();
    assert_eq!(v.as_array().unwrap().len(), 1);
    assert_eq!(v[0]["name"], "a");
    assert_eq!(parse_discovery_response("not json"), "[]");
}
