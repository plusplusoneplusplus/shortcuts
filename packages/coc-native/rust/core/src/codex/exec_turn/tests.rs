use super::*;

fn json(text: &str) -> Json {
    Json::parse(text).expect("valid JSON")
}

fn push(turn: &mut ExecTurn, event: &str) -> Vec<ExecAction> {
    turn.push(&json(event), 1000.0)
}

fn tool_events(actions: &[ExecAction]) -> Vec<String> {
    actions
        .iter()
        .filter_map(|action| match action {
            ExecAction::Tool(event) => Some(event.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn session_id_then_inventory_once() {
    let mut turn = ExecTurn::new(None);
    assert_eq!(
        push(&mut turn, r#"{"type":"thread.started","thread_id":"t1"}"#),
        vec![ExecAction::SessionId("t1".into()), ExecAction::Inventory]
    );
    assert_eq!(push(&mut turn, r#"{"type":"turn.started"}"#), vec![]);
    assert_eq!(turn.finish(), vec![]);
}

#[test]
fn quiet_stream_reports_inventory_at_finish() {
    let mut turn = ExecTurn::new(None);
    assert_eq!(turn.finish(), vec![ExecAction::Inventory]);
    assert_eq!(turn.finish(), vec![]);
}

#[test]
fn failures_carry_the_message_or_a_default() {
    let mut turn = ExecTurn::new(None);
    let actions = push(&mut turn, r#"{"type":"turn.failed","error":{"message":"boom"}}"#);
    assert_eq!(actions, vec![ExecAction::Inventory, ExecAction::Fail("boom".into())]);
    assert_eq!(
        push(&mut turn, r#"{"type":"turn.failed"}"#),
        vec![ExecAction::Fail("Codex turn failed".into())]
    );
    assert_eq!(
        push(&mut turn, r#"{"type":"turn.failed","error":{"message":""}}"#),
        vec![ExecAction::Fail("".into())]
    );
    assert_eq!(
        push(&mut turn, r#"{"type":"error","message":null}"#),
        vec![ExecAction::Fail("Codex stream error".into())]
    );
    assert_eq!(
        push(&mut turn, r#"{"type":"error","message":"lost"}"#),
        vec![ExecAction::Fail("lost".into())]
    );
    assert_eq!(
        push(&mut turn, r#"{"type":"error","message":42}"#),
        vec![ExecAction::Fail("42".into())]
    );
}

#[test]
fn streamed_deltas_then_completion_emits_only_the_missed_tail() {
    let mut turn = ExecTurn::new(None);
    push(&mut turn, r#"{"type":"agent_message.delta","item_id":"m1","delta":"Hel"}"#);
    let tail = push(&mut turn, r#"{"type":"agent_message.delta","item_id":"m1","delta":"lo"}"#);
    assert_eq!(tail, vec![ExecAction::Chunk("lo".into())]);
    let done = push(
        &mut turn,
        r#"{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"Hello world"}}"#,
    );
    assert_eq!(done, vec![ExecAction::Chunk(" world".into())]);
    // A final text that does not extend the streamed one adds nothing.
    let same = push(
        &mut turn,
        r#"{"type":"item.completed","item":{"id":"m1","type":"agentMessage","text":"Other"}}"#,
    );
    assert_eq!(same, vec![]);
    assert_eq!(turn.response(), "Hello world");
}

#[test]
fn later_blocks_start_a_new_paragraph() {
    let mut turn = ExecTurn::new(None);
    push(
        &mut turn,
        r#"{"type":"item.completed","item":{"id":"a","type":"agent_message","text":"First."}}"#,
    );
    let second =
        push(&mut turn, r#"{"type":"agent_message.delta","item_id":"b","delta":"Second"}"#);
    assert_eq!(second, vec![ExecAction::Chunk("\n\nSecond".into())]);
    let third = push(
        &mut turn,
        r#"{"type":"item.completed","item":{"id":"c","type":"agent_message","text":"Third"}}"#,
    );
    assert_eq!(third, vec![ExecAction::Chunk("\n\nThird".into())]);
    assert_eq!(turn.response(), "First.\n\nSecond\n\nThird");
}

#[test]
fn empty_agent_message_is_not_reply_text() {
    let mut turn = ExecTurn::new(None);
    push(&mut turn, r#"{"type":"turn.started"}"#);
    let actions = push(
        &mut turn,
        r#"{"type":"item.completed","item":{"id":"a","type":"agent_message","text":""}}"#,
    );
    assert_eq!(actions, vec![]);
    assert_eq!(turn.response(), "");
}

#[test]
fn usage_sums_and_sets_the_context_meter_when_the_window_is_known() {
    let mut turn = ExecTurn::new(Some(200000.0));
    assert_eq!(turn.token_usage(), None);
    push(&mut turn, r#"{"type":"turn.completed"}"#);
    assert_eq!(turn.token_usage(), None);
    push(
        &mut turn,
        r#"{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":10}}"#,
    );
    push(&mut turn, r#"{"type":"turn.completed","usage":{"input_tokens":50,"output_tokens":"x"}}"#);
    assert_eq!(
        turn.token_usage().unwrap(),
        r#"{"inputTokens":150,"outputTokens":10,"cacheReadTokens":40,"cacheWriteTokens":0,"totalTokens":160,"turnCount":2,"tokenLimit":200000,"currentTokens":50}"#
    );
}

#[test]
fn usage_without_a_known_window_leaves_the_meter_unset() {
    let mut turn = ExecTurn::new(None);
    push(&mut turn, r#"{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":2}}"#);
    assert_eq!(
        turn.token_usage().unwrap(),
        r#"{"inputTokens":1,"outputTokens":2,"cacheReadTokens":0,"cacheWriteTokens":0,"totalTokens":3,"turnCount":1}"#
    );
}

const COMMAND_STARTED: &str = r#"{"type":"item.started","item":{"id":"c1","type":"command_execution","command":"ls","status":"in_progress"}}"#;
const COMMAND_DONE: &str = r#"{"type":"item.completed","item":{"id":"c1","type":"command_execution","command":"ls","aggregated_output":"a\n","exit_code":0,"status":"completed"}}"#;

#[test]
fn a_tool_starts_once_and_completes_once() {
    let mut turn = ExecTurn::new(None);
    let started = tool_events(&push(&mut turn, COMMAND_STARTED));
    assert_eq!(started.len(), 1);
    assert!(
        started[0].starts_with(r#"{"type":"tool-start","toolCallId":"c1","toolName":"#),
        "{}",
        started[0]
    );
    assert_eq!(turn.active_tool_count(), 1);
    // A repeated start only refreshes the recorded arguments.
    assert_eq!(tool_events(&push(&mut turn, COMMAND_STARTED)), Vec::<String>::new());
    let done = tool_events(&turn.push(&json(COMMAND_DONE), 2000.0));
    assert_eq!(done.len(), 1);
    assert!(done[0].starts_with(r#"{"type":"tool-complete","toolCallId":"c1""#), "{}", done[0]);
    assert_eq!(turn.active_tool_count(), 0);
    assert_eq!(tool_events(&push(&mut turn, COMMAND_DONE)), Vec::<String>::new());
    let calls = json(&turn.tool_calls());
    let call = &calls.as_array().unwrap()[0];
    assert_eq!(call.get("status"), Some(&Json::Str("completed".into())));
    assert_eq!(call.get("startTime"), Some(&Json::Num(1000.0)));
    assert_eq!(call.get("endTime"), Some(&Json::Num(2000.0)));
    assert!(call.get("result").is_some());
}

#[test]
fn completion_without_a_start_emits_both() {
    let mut turn = ExecTurn::new(None);
    let events = tool_events(&push(&mut turn, COMMAND_DONE));
    assert_eq!(events.len(), 2);
    assert!(events[0].contains(r#""type":"tool-start""#));
    assert!(events[1].contains(r#""type":"tool-complete""#));
}

#[test]
fn a_terminal_update_completes_the_tool() {
    let mut turn = ExecTurn::new(None);
    push(&mut turn, COMMAND_STARTED);
    let update = r#"{"type":"item.updated","item":{"id":"c1","type":"command_execution","command":"ls","aggregated_output":"no","exit_code":1,"status":"failed"}}"#;
    let events = tool_events(&push(&mut turn, update));
    assert_eq!(events.len(), 1);
    assert!(events[0].starts_with(r#"{"type":"tool-failed","toolCallId":"c1""#), "{}", events[0]);
    let calls = json(&turn.tool_calls());
    let call = &calls.as_array().unwrap()[0];
    assert_eq!(call.get("status"), Some(&Json::Str("failed".into())));
    assert!(call.get("error").is_some());
}

#[test]
fn a_finished_file_change_waits_for_its_diffs() {
    let mut turn = ExecTurn::new(None);
    let event = r#"{"type":"item.completed","item":{"id":"f1","type":"file_change","status":"completed","changes":[{"path":"a.txt","kind":"update"}]}}"#;
    let actions = push(&mut turn, event);
    let Some(ExecAction::Enrich(changes)) = actions.last() else {
        panic!("expected enrichment, got {actions:?}");
    };
    assert_eq!(changes, r#"[{"path":"a.txt","kind":"update"}]"#);
    assert!(turn.awaiting_enrichment());
    let enriched = json(r#"{"changes":[{"path":"a.txt","kind":"update","diff":"@@"}]}"#);
    let events = tool_events(&turn.enriched(enriched.clone(), 1500.0));
    assert_eq!(events.len(), 2);
    assert!(events[0]
        .contains(r#""parameters":{"changes":[{"path":"a.txt","kind":"update","diff":"@@"}]}"#));
    assert!(events[1].contains(r#""type":"tool-complete""#));
    assert!(!turn.awaiting_enrichment());
    assert_eq!(turn.enriched(enriched, 1500.0), vec![]);
}

#[test]
fn todo_lists_emit_each_change_once() {
    let mut turn = ExecTurn::new(None);
    let list = r#"{"type":"item.updated","item":{"id":"todo","type":"todo_list","items":[{"text":"a","completed":false}]}}"#;
    let events = tool_events(&push(&mut turn, list));
    assert_eq!(events.len(), 2);
    assert!(events[0].contains(r#""toolCallId":"todo:todo:"#));
    assert!(events[1].ends_with(r#""toolName":"todo_list","parameters":{"items":[{"text":"a","completed":false}]},"result":""}"#), "{}", events[1]);
    assert_eq!(tool_events(&push(&mut turn, list)), Vec::<String>::new());
    let changed = r#"{"type":"item.completed","item":{"id":"todo","type":"todo_list","items":[{"text":"a","completed":true}]}}"#;
    assert_eq!(tool_events(&push(&mut turn, changed)).len(), 2);
    assert_eq!(turn.active_tool_count(), 0);
    assert_eq!(json(&turn.tool_calls()).as_array().unwrap().len(), 2);
}

#[test]
fn items_that_are_not_tools_are_ignored() {
    let mut turn = ExecTurn::new(None);
    push(&mut turn, r#"{"type":"turn.started"}"#);
    assert_eq!(
        push(
            &mut turn,
            r#"{"type":"item.started","item":{"id":"r","type":"reasoning","text":"hm"}}"#
        ),
        vec![]
    );
    assert_eq!(push(&mut turn, r#"{"type":"item.completed"}"#), vec![]);
    assert_eq!(push(&mut turn, r#"{"type":"item.completed","item":null}"#), vec![]);
    assert_eq!(turn.tool_calls(), "[]");
}
