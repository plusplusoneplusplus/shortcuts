use super::*;

fn json(text: &str) -> Json {
    Json::parse(text).unwrap()
}

fn run(turn: &mut AcpTurn, update: &str) -> Vec<TurnEvent> {
    turn.on_update(&json(update))
}

fn text(text: &str, new_block: bool) -> TurnEvent {
    TurnEvent::Text { text: text.into(), new_block }
}

#[test]
fn text_after_a_tool_call_starts_a_new_block() {
    let mut turn = AcpTurn::new();
    let chunk = |t: &str| {
        format!(
            r#"{{"sessionUpdate":"agent_message_chunk","content":{{"type":"text","text":"{t}"}}}}"#
        )
    };
    assert_eq!(run(&mut turn, &chunk("a")), vec![text("a", false)]);
    run(
        &mut turn,
        r#"{"sessionUpdate":"tool_call","toolCallId":"t1","title":"ls","status":"pending"}"#,
    );
    assert_eq!(run(&mut turn, &chunk("b")), vec![text("b", true)]);
    assert_eq!(run(&mut turn, &chunk("c")), vec![text("c", false)]);
}

#[test]
fn empty_and_non_text_chunks_say_nothing() {
    let mut turn = AcpTurn::new();
    assert!(run(
        &mut turn,
        r#"{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":""}}"#
    )
    .is_empty());
    assert!(run(
        &mut turn,
        r#"{"sessionUpdate":"agent_message_chunk","content":{"type":"image","data":"x"}}"#
    )
    .is_empty());
    assert!(run(
        &mut turn,
        r#"{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"hm"}}"#
    )
    .is_empty());
    assert!(run(&mut turn, r#"{"sessionUpdate":"plan","entries":[]}"#).is_empty());
}

#[test]
fn a_tool_call_starts_once_streams_and_completes() {
    let mut turn = AcpTurn::new();
    assert_eq!(
        run(
            &mut turn,
            r#"{"sessionUpdate":"tool_call","toolCallId":"t1","title":"Run ls","kind":"execute","status":"pending","rawInput":{"command":"ls","n":1}}"#
        ),
        vec![TurnEvent::ToolStart {
            id: "t1".into(),
            name: "Run ls".into(),
            parameters: Some(r#"{"command":"ls","n":1}"#.into())
        }]
    );
    assert_eq!(turn.running_tools(), 1);
    assert_eq!(
        run(
            &mut turn,
            r#"{"sessionUpdate":"tool_call_update","toolCallId":"t1","status":"in_progress","content":[{"type":"content","content":{"type":"text","text":"a\nlast line  \n"}}]}"#
        ),
        vec![TurnEvent::ToolProgress {
            id: "t1".into(),
            name: "Run ls".into(),
            message: "last line".into()
        }]
    );
    assert_eq!(
        run(
            &mut turn,
            r#"{"sessionUpdate":"tool_call_update","toolCallId":"t1","status":"completed","rawInput":{"command":"ls -a"},"content":[{"type":"content","content":{"type":"text","text":"x"}},{"type":"diff","path":"a.txt"},{"type":"terminal"}]}"#
        ),
        vec![
            TurnEvent::ToolInput { id: "t1".into(), parameters: r#"{"command":"ls -a"}"#.into() },
            TurnEvent::ToolCompleted {
                id: "t1".into(),
                name: "Run ls".into(),
                result: "x\nEdited a.txt".into()
            },
        ]
    );
    assert_eq!(turn.running_tools(), 0);
}

#[test]
fn raw_output_stands_in_for_content() {
    let mut turn = AcpTurn::new();
    run(&mut turn, r#"{"sessionUpdate":"tool_call","toolCallId":"t","kind":"read"}"#);
    assert_eq!(
        run(
            &mut turn,
            r#"{"sessionUpdate":"tool_call_update","toolCallId":"t","status":"completed","rawOutput":{"b":1.50,"a":[null]}}"#
        ),
        vec![TurnEvent::ToolCompleted {
            id: "t".into(),
            name: "read".into(),
            result: r#"{"b":1.5,"a":[null]}"#.into()
        }]
    );
    run(&mut turn, r#"{"sessionUpdate":"tool_call","toolCallId":"u"}"#);
    assert_eq!(
        run(
            &mut turn,
            r#"{"sessionUpdate":"tool_call_update","toolCallId":"u","status":"completed","rawOutput":"plain"}"#
        ),
        vec![TurnEvent::ToolCompleted {
            id: "u".into(),
            name: "tool".into(),
            result: "plain".into()
        }]
    );
    run(&mut turn, r#"{"sessionUpdate":"tool_call","toolCallId":"v"}"#);
    assert_eq!(
        run(
            &mut turn,
            r#"{"sessionUpdate":"tool_call_update","toolCallId":"v","status":"completed"}"#
        ),
        vec![TurnEvent::ToolCompleted {
            id: "v".into(),
            name: "tool".into(),
            result: String::new()
        }]
    );
}

#[test]
fn failures_without_output_get_a_default_message() {
    let mut turn = AcpTurn::new();
    let events = run(
        &mut turn,
        r#"{"sessionUpdate":"tool_call","toolCallId":"t","title":"x","status":"failed","content":[]}"#,
    );
    assert_eq!(
        events[1],
        TurnEvent::ToolFailed { id: "t".into(), name: "x".into(), error: TOOL_FAILED.into() }
    );
    let events = run(
        &mut turn,
        r#"{"sessionUpdate":"tool_call","toolCallId":"u","title":"y","status":"failed","rawOutput":"boom"}"#,
    );
    assert_eq!(
        events[1],
        TurnEvent::ToolFailed { id: "u".into(), name: "y".into(), error: "boom".into() }
    );
}

#[test]
fn tool_calls_without_an_id_are_ignored_but_still_end_the_text_block() {
    let mut turn = AcpTurn::new();
    assert!(
        run(&mut turn, r#"{"sessionUpdate":"tool_call","toolCallId":"","title":"x"}"#).is_empty()
    );
    assert!(run(&mut turn, r#"{"sessionUpdate":"tool_call","toolCallId":3}"#).is_empty());
    assert_eq!(
        run(
            &mut turn,
            r#"{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"t"}}"#
        ),
        vec![text("t", true)]
    );
}

#[test]
fn bridge_tools_lose_their_server_prefix() {
    for (title, name) in [
        ("coc_llm_tools__ask_user", "ask_user"),
        ("coc_llm_tools_ask_user", "ask_user"),
        ("mcp__coc_llm_tools__write_artifact", "write_artifact"),
        ("other__x", "other__x"),
    ] {
        let mut turn = AcpTurn::new();
        let events = run(
            &mut turn,
            &format!(r#"{{"sessionUpdate":"tool_call","toolCallId":"t","title":"{title}"}}"#),
        );
        assert_eq!(
            events,
            vec![TurnEvent::ToolStart { id: "t".into(), name: name.into(), parameters: None }]
        );
    }
    let mut turn = AcpTurn::new();
    let events =
        run(&mut turn, r#"{"sessionUpdate":"tool_call","toolCallId":"t","title":"","kind":""}"#);
    assert_eq!(
        events,
        vec![TurnEvent::ToolStart { id: "t".into(), name: String::new(), parameters: None }]
    );
}

#[test]
fn progress_keeps_the_last_200_units_of_the_last_line() {
    let mut turn = AcpTurn::new();
    run(&mut turn, r#"{"sessionUpdate":"tool_call","toolCallId":"t"}"#);
    let long = format!("{}{}", "a".repeat(10), "é".repeat(250));
    let events = run(
        &mut turn,
        &format!(
            r#"{{"sessionUpdate":"tool_call_update","toolCallId":"t","rawOutput":"first\n{long}\u3000"}}"#
        ),
    );
    assert_eq!(
        events,
        vec![TurnEvent::ToolProgress {
            id: "t".into(),
            name: "tool".into(),
            message: "é".repeat(200)
        }]
    );
}

#[test]
fn usage_updates_carry_only_their_own_fields() {
    let mut turn = AcpTurn::new();
    assert_eq!(
        run(
            &mut turn,
            r#"{"sessionUpdate":"usage_update","used":1200,"size":200000,"cost":{"amount":0.25,"currency":"USD"}}"#
        ),
        vec![TurnEvent::Usage { used: Some(1200.0), size: Some(200000.0), cost: Some(0.25) }]
    );
    assert_eq!(
        run(&mut turn, r#"{"sessionUpdate":"usage_update","used":"x","cost":5}"#),
        vec![TurnEvent::Usage { used: None, size: None, cost: None }]
    );
}
