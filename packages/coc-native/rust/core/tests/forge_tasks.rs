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
fn deep_prefix_is_idempotent() {
    let once = apply_deep_mode_prefix("x");
    assert_eq!(apply_deep_mode_prefix(&once), once);
}
