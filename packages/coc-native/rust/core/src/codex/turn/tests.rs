use super::*;

/// Replays `tests/fixtures/codex_turn/golden.json`, recorded from the
/// TypeScript turn loop this module replaced.
#[test]
fn replays_the_typescript_goldens() {
    let text = include_str!("../../../tests/fixtures/codex_turn/golden.json");
    let golden: serde_json::Value = serde_json::from_str(text).unwrap();
    let scenarios = golden.as_object().unwrap();
    assert!(scenarios.len() >= 13);
    for (name, case) in scenarios {
        let mut turn = CodexTurn::new("thread-1", "turn-1");
        let mut events = Vec::new();
        let mut end = None;
        for pair in case["notifications"].as_array().unwrap() {
            let method = pair[0].as_str().unwrap();
            let step = turn.push(method, pair[1].as_str());
            if end.is_some() {
                assert_eq!(step, TurnStep::default(), "{name}: output after the end");
                continue;
            }
            events.extend(step.events);
            end = step.end;
        }
        // How the TypeScript loop ended the stream.
        let outcome = match end {
            Some(TurnEnd::Completed { event }) | Some(TurnEnd::Failed { event }) => {
                events.push(event);
                serde_json::json!({ "returned": true })
            }
            Some(TurnEnd::Interrupted) => serde_json::json!({ "threw": "Request aborted" }),
            None => serde_json::json!({ "threw": "process gone" }),
        };
        let expected: Vec<String> = case["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e.as_str().unwrap().to_owned())
            .collect();
        assert_eq!(events, expected, "{name}: events");
        assert_eq!(outcome, case["end"], "{name}: end");
        assert_eq!(
            turn.ended(),
            outcome != serde_json::json!({ "threw": "process gone" }),
            "{name}: ended"
        );
    }
}

#[test]
fn app_server_input_items() {
    let input = |text: &str| app_server_input(&Json::parse(text).unwrap());
    assert_eq!(input(r#""hi""#).unwrap(), r#"[{"type":"text","text":"hi","text_elements":[]}]"#);
    assert_eq!(
        input(r#"[{"type":"text","text":"a"},{"type":"local_image","path":"/x.png"},{"type":"local_image"}]"#)
            .unwrap(),
        r#"[{"type":"text","text":"a","text_elements":[]},{"type":"localImage","path":"/x.png"},{"type":"localImage"}]"#
    );
    assert_eq!(input("[]").unwrap(), "[]");
    assert_eq!(input("3"), None);
    assert_eq!(input("null"), None);
}

#[test]
fn bad_params_produce_nothing() {
    let mut turn = CodexTurn::new("t", "u");
    assert_eq!(turn.push("item/started", None), TurnStep::default());
    assert_eq!(turn.push("item/started", Some("{not json")), TurnStep::default());
    assert!(!turn.ended());
}
