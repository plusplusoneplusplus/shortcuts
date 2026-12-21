use super::*;

/// The golden's shape of a normalized call: `{ id, toolName, parameters,
/// result? | error? }`, with the stub tracker's enrichment applied.
fn as_golden(item: &ToolItem) -> Json {
    let parameters = if item.enrich_changes {
        let changes = item.parameters.get("changes").cloned().unwrap_or(Json::Arr(Vec::new()));
        obj(vec![("enriched", Json::Bool(true)), ("changes", changes)])
    } else {
        item.parameters.clone()
    };
    let mut entries = vec![
        ("id".to_owned(), Json::Str(item.id.clone())),
        ("toolName".to_owned(), Json::Str(item.tool_name.clone())),
        ("parameters".to_owned(), parameters),
    ];
    match &item.outcome {
        Outcome::Result(Some(result)) => entries.push(("result".into(), Json::Str(result.clone()))),
        Outcome::Result(None) => {}
        Outcome::Error(error) => entries.push(("error".into(), Json::Str(error.clone()))),
    }
    Json::Obj(entries)
}

/// Replays `tests/fixtures/codex_items/golden.json`, recorded from the
/// TypeScript this module replaced.
#[test]
fn replays_the_typescript_goldens() {
    let golden =
        Json::parse(include_str!("../../../tests/fixtures/codex_items/golden.json")).unwrap();
    let items = golden.get("items").and_then(Json::as_array).unwrap();
    assert!(items.len() >= 60);
    for case in items {
        let item = case.get("item").unwrap();
        let label = item.stringify();
        for (phase, completed) in [("started", false), ("completed", true)] {
            let actual = normalize(item, completed).map(|n| as_golden(&n)).unwrap_or(Json::Null);
            assert_eq!(&actual, case.get(phase).unwrap(), "{phase} {label}");
        }
        assert_eq!(
            Json::Bool(is_terminal(item)),
            *case.get("terminal").unwrap(),
            "terminal {label}"
        );
        assert_eq!(
            Json::Bool(is_todo_list(item)),
            *case.get("todoList").unwrap(),
            "todoList {label}"
        );
        assert_eq!(
            todo_items(item).unwrap_or(Json::Null),
            *case.get("todo").unwrap(),
            "todo {label}"
        );
    }
    let results = golden.get("results").and_then(Json::as_array).unwrap();
    assert!(results.len() >= 25);
    for case in results {
        let value = case.get("value").unwrap();
        let expected = case.get("serialized").unwrap().as_str().map(str::to_owned);
        assert_eq!(serialize_with_images(value), expected, "{}", value.stringify());
    }
}

#[test]
fn rejects_items_typescript_would_throw_on() {
    let numeric_type = Json::parse(r#"{"type":3,"id":"a"}"#).unwrap();
    assert_eq!(normalize(&numeric_type, true), None);
    assert!(!is_todo_list(&numeric_type));
    let numeric_id = Json::parse(r#"{"type":"webSearch","id":7}"#).unwrap();
    assert_eq!(normalize(&numeric_id, true), None);
    let null_change = Json::parse(r#"{"type":"fileChange","id":"f","changes":[null]}"#).unwrap();
    let normalized = normalize(&null_change, false).unwrap();
    assert_eq!(normalized.outcome, Outcome::Result(Some("update: (unknown)".into())));
}

#[test]
fn snake_cases_like_the_regexes() {
    assert_eq!(to_snake_case("sendInput"), "send_input");
    assert_eq!(to_snake_case("aBCdE1F"), "a_bcd_e1_f");
    assert_eq!(to_snake_case("list  agents-now"), "list_agents_now");
    assert_eq!(to_snake_case("a\u{3000}-\u{FEFF}b"), "a_b");
    assert_eq!(to_snake_case("a\u{85}b"), "a\u{85}b");
}
