use super::*;
use CopilotTurnAction as A;

fn ev(text: &str) -> Json {
    Json::parse(text).expect("json")
}

fn push(turn: &mut CopilotTurn, text: &str) -> Vec<CopilotTurnAction> {
    turn.push(&ev(text), 1000.0)
}

fn settled(actions: &[CopilotTurnAction]) -> Option<&CopilotTurnResult> {
    actions.iter().find_map(|a| match a {
        A::Settle(result) => Some(result),
        _ => None,
    })
}

#[test]
fn streams_deltas_and_settles_on_idle() {
    let mut turn = CopilotTurn::new(true);
    assert!(push(&mut turn, r#"{"type":"user.message","id":"u1"}"#).is_empty());
    assert_eq!(
        push(&mut turn, r#"{"type":"assistant.message_delta","data":{"deltaContent":"Hel"}}"#),
        vec![A::Activity, A::Chunk("Hel".into())]
    );
    push(&mut turn, r#"{"type":"assistant.message_delta","data":{"deltaContent":"lo"}}"#);
    push(&mut turn, r#"{"type":"assistant.message","data":{"content":"Hello"}}"#);
    push(
        &mut turn,
        r#"{"type":"assistant.usage","data":{"inputTokens":10,"outputTokens":2,"cost":1}}"#,
    );
    assert_eq!(push(&mut turn, r#"{"type":"assistant.turn_end"}"#), vec![A::StartGrace]);
    let actions = push(&mut turn, r#"{"type":"session.idle"}"#);
    let result = settled(&actions).expect("settled");
    assert_eq!(result.response, "Hello");
    assert_eq!(result.turn_count, 1);
    assert_eq!(result.user_message_event_id.as_deref(), Some("u1"));
    assert_eq!(
        result.token_usage.as_deref(),
        Some(
            r#"{"inputTokens":10,"outputTokens":2,"cacheReadTokens":0,"cacheWriteTokens":0,"totalTokens":12,"cost":1,"turnCount":1}"#
        )
    );
    assert_eq!(turn.state(), TurnState::Settled);
    // The first settle wins.
    assert!(push(&mut turn, r#"{"type":"session.idle"}"#).is_empty());
    assert!(turn.fail("late").is_empty());
}

#[test]
fn a_new_message_after_a_tool_starts_a_paragraph() {
    let mut turn = CopilotTurn::new(true);
    push(&mut turn, r#"{"type":"assistant.message_delta","data":{"deltaContent":"Looking."}}"#);
    push(&mut turn, r#"{"type":"assistant.message","data":{"content":"Looking."}}"#);
    let actions =
        push(&mut turn, r#"{"type":"assistant.message_delta","data":{"deltaContent":"Done"}}"#);
    assert_eq!(actions, vec![A::Activity, A::Chunk("\n\nDone".into())]);
    push(&mut turn, r#"{"type":"assistant.message","data":{"content":"Done"}}"#);
    let actions = push(&mut turn, r#"{"type":"session.idle"}"#);
    assert_eq!(settled(&actions).unwrap().response, "Looking.\n\nDone");
}

#[test]
fn a_message_without_deltas_is_streamed_whole_only_when_streaming() {
    let mut turn = CopilotTurn::new(true);
    let actions = push(&mut turn, r#"{"type":"assistant.message","data":{"content":"Hi"}}"#);
    assert_eq!(actions, vec![A::Activity, A::Chunk("Hi".into())]);
    let mut quiet = CopilotTurn::new(false);
    assert!(push(&mut quiet, r#"{"type":"assistant.message","data":{"content":"Hi"}}"#).is_empty());
}

#[test]
fn grace_settles_only_with_a_reply_and_nothing_outstanding() {
    let mut turn = CopilotTurn::new(true);
    assert!(turn.grace_fired().is_empty());
    push(&mut turn, r#"{"type":"assistant.message","data":{"content":"Hi"}}"#);
    push(&mut turn, r#"{"type":"session.background_tasks_changed"}"#);
    assert!(turn.grace_fired().is_empty());
    let actions = push(&mut turn, r#"{"type":"session.idle"}"#);
    assert!(settled(&actions).is_some());
}

#[test]
fn background_tasks_cancel_grace_once() {
    let mut turn = CopilotTurn::new(true);
    assert_eq!(
        push(&mut turn, r#"{"type":"session.background_tasks_changed"}"#),
        vec![A::CancelGrace, A::BackgroundTasks]
    );
    assert!(push(&mut turn, r#"{"type":"session.background_tasks_changed"}"#).is_empty());
}

#[test]
fn idle_waits_for_an_outstanding_steer() {
    let mut turn = CopilotTurn::new(true);
    push(&mut turn, r#"{"type":"user.message","id":"u1"}"#);
    push(&mut turn, r#"{"type":"assistant.message","data":{"content":"First"}}"#);
    assert!(turn.steer_started());
    assert_eq!(push(&mut turn, r#"{"type":"session.idle"}"#), vec![A::StartGrace]);
    assert_eq!(push(&mut turn, r#"{"type":"user.message","id":"u2"}"#), vec![A::CancelGrace]);
    push(&mut turn, r#"{"type":"assistant.message","data":{"content":"Second"}}"#);
    let actions = push(&mut turn, r#"{"type":"session.idle"}"#);
    let result = settled(&actions).unwrap();
    assert_eq!(result.response, "First\n\nSecond");
    assert_eq!(result.user_message_event_id.as_deref(), Some("u1"));
    assert!(!turn.steer_started());
}

#[test]
fn a_steer_that_never_arrives_settles_on_grace_or_failure() {
    let mut turn = CopilotTurn::new(true);
    push(&mut turn, r#"{"type":"user.message","id":"u1"}"#);
    turn.steer_started();
    push(&mut turn, r#"{"type":"session.idle"}"#);
    assert!(settled(&turn.grace_fired()).is_some());

    let mut failed = CopilotTurn::new(true);
    push(&mut failed, r#"{"type":"user.message","id":"u1"}"#);
    failed.steer_started();
    push(&mut failed, r#"{"type":"session.idle"}"#);
    assert!(settled(&failed.steer_failed()).is_some());
}

#[test]
fn session_errors_fail() {
    let mut turn = CopilotTurn::new(true);
    let actions = push(&mut turn, r#"{"type":"session.error","data":{"message":"boom"}}"#);
    assert_eq!(actions, vec![A::Fail("Copilot session error: boom".into())]);
    assert_eq!(turn.state(), TurnState::Cancelled);

    let mut unknown = CopilotTurn::new(true);
    assert_eq!(
        push(&mut unknown, r#"{"type":"session.error","data":{}}"#),
        vec![A::Fail("Copilot session error: Unknown session error".into())]
    );

    let mut other = CopilotTurn::new(true);
    push(&mut other, r#"{"type":"assistant.message","data":{"content":""}}"#);
    let actions = push(
        &mut other,
        r#"{"type":"session.error","data":{"errorType":"query","message":"No response was returnedX"}}"#,
    );
    assert!(matches!(actions.as_slice(), [A::Fail(_)]));
}

const RESULT: &str =
    r#"{"type":"user.message","data":{"content":"<coc-thread-result>\nIt ended."}}"#;
const PERSON: &str = r#"{"type":"user.message","data":{"content":"Run it"}}"#;
const STEERED: &str = r#"{"type":"user.message","data":{"content":"","transformedContent":"Say KEA","delivery":"steering"}}"#;
const NUDGE: &str =
    r#"{"type":"user.message","data":{"content":"Go on","isAutopilotContinuation":true}}"#;
const TEXT: &str = r#"{"type":"assistant.message","data":{"content":"Hi"}}"#;
const BASH: &str =
    r#"{"type":"assistant.message","data":{"content":"Running","toolRequests":[{"name":"bash"}]}}"#;
const ASKS: &str = r#"{"type":"assistant.message","data":{"content":"","toolRequests":[{"name":"coc_llm_tools-ask_user","mcpServerName":"coc_llm_tools","mcpToolName":"ask_user"}]}}"#;
const FOLLOW_UPS: &str = r#"{"type":"assistant.message","data":{"content":"","toolRequests":[{"name":"suggest_follow_ups"}]}}"#;

/// The turn's end when Copilot reports an empty last answer after `events`.
fn after_an_empty_answer(events: &[&str]) -> Vec<A> {
    let mut turn = CopilotTurn::new(true);
    for event in events {
        push(&mut turn, event);
    }
    push(&mut turn, r#"{"type":"assistant.message","data":{"content":""}}"#);
    push(
        &mut turn,
        r#"{"type":"session.error","data":{"errorType":"query","message":"No response was returned. Send your message again to retry."}}"#,
    )
}

#[test]
fn an_empty_answer_fails_when_somebody_waits_for_one() {
    for events in [
        &[][..],
        &[PERSON],
        // What came before the command isn't what it was run for.
        &[PERSON, BASH],
        &[PERSON, BASH, STEERED],
        &[PERSON, TEXT, STEERED],
        &[RESULT, STEERED],
        &[PERSON, RESULT],
        &[PERSON, FOLLOW_UPS],
        &[PERSON, NUDGE],
    ] {
        assert_eq!(
            after_an_empty_answer(events),
            vec![A::Fail(
                "Copilot session error: No response was returned. Send your message again to retry."
                    .into()
            )],
            "{events:?}"
        );
    }
}

#[test]
fn an_empty_answer_is_silence_when_nobody_waits_for_one() {
    for (events, response) in [
        (&[RESULT][..], ""),
        (&[RESULT, RESULT], ""),
        (&[RESULT, BASH], "Running"),
        (&[PERSON, TEXT], "Hi"),
        (&[PERSON, TEXT, FOLLOW_UPS], "Hi"),
        (&[PERSON, TEXT, RESULT], "Hi"),
        (&[PERSON, TEXT, NUDGE], "Hi"),
        (&[PERSON, ASKS], ""),
        (&[PERSON, BASH, ASKS], "Running"),
    ] {
        let actions = after_an_empty_answer(events);
        assert_eq!(settled(&actions).expect("settles").response, response, "{events:?}");
    }
}

#[test]
fn tool_events_pass_their_fields() {
    let mut turn = CopilotTurn::new(true);
    let actions = push(
        &mut turn,
        r#"{"type":"tool.execution_start","data":{"toolCallId":"t1","toolName":"coc_llm_tools-ask_user","mcpServerName":"coc_llm_tools","mcpToolName":"ask_user","arguments":{"b":1,"a":2}}}"#,
    );
    assert_eq!(
        actions,
        vec![
            A::Activity,
            A::ToolStart {
                id: Some("t1".into()),
                name: Some("ask_user".into()),
                parent_id: None,
                arguments: Some(r#"{"b":1,"a":2}"#.into()),
            }
        ]
    );
    let actions = push(
        &mut turn,
        r#"{"type":"tool.execution_complete","data":{"toolCallId":"t1","success":false,"error":{"message":"nope"},"parentToolCallId":"p"}}"#,
    );
    assert_eq!(
        actions[1],
        A::ToolComplete {
            id: Some("t1".into()),
            success: false,
            result: None,
            error: Some("nope".into()),
            parent_id: Some("p".into()),
        }
    );
    assert_eq!(
        push(&mut turn, r#"{"type":"tool.execution_progress","data":{"progressMessage":"x"}}"#),
        vec![A::ToolProgress { id: "(unknown)".into(), message: Some("x".into()) }]
    );
}

#[test]
fn sub_agent_text_does_not_clear_the_answer_fallback() {
    let mut turn = CopilotTurn::new(true);
    push(
        &mut turn,
        r#"{"type":"assistant.message","data":{"content":"","reasoningText":"The answer is 4.","toolRequests":[{"toolCallId":"f","name":"suggest_follow_ups"}]}}"#,
    );
    push(
        &mut turn,
        r#"{"type":"assistant.message_delta","agentId":"sub","data":{"deltaContent":"sub text"}}"#,
    );
    let actions = push(&mut turn, r#"{"type":"session.idle"}"#);
    assert!(actions.contains(&A::Chunk("The answer is 4.".into())));
    assert_eq!(settled(&actions).unwrap().response, "The answer is 4.");
}

#[test]
fn context_usage_snapshots_keep_the_latest_figures() {
    let mut turn = CopilotTurn::new(true);
    assert_eq!(
        push(
            &mut turn,
            r#"{"type":"session.usage_info","data":{"tokenLimit":100,"currentTokens":40,"systemTokens":5}}"#
        ),
        vec![A::ContextUsage(r#"{"tokenLimit":100,"currentTokens":40,"systemTokens":5}"#.into())]
    );
    assert_eq!(
        push(&mut turn, r#"{"type":"session.usage_info","data":{"currentTokens":50}}"#),
        vec![A::ContextUsage(r#"{"tokenLimit":100,"currentTokens":50,"systemTokens":5}"#.into())]
    );
}

#[test]
fn settling_waits_for_a_running_compaction() {
    let mut turn = CopilotTurn::new(true);
    let actions = push(
        &mut turn,
        r#"{"type":"session.compaction_start","id":"e1","data":{"compactionAttemptId":"c1","trigger":"threshold","currentTokens":900}}"#,
    );
    assert_eq!(
        actions,
        vec![
            A::Activity,
            A::Compaction(r#"{"id":"c1","phase":"started","trigger":"threshold","execution":"background","tokensBefore":900}"#.into())
        ]
    );
    assert!(turn.compaction_pending());
    push(&mut turn, r#"{"type":"assistant.message","data":{"content":"Hi"}}"#);
    assert_eq!(push(&mut turn, r#"{"type":"session.idle"}"#), vec![A::CancelGrace]);
    let actions = push(
        &mut turn,
        r#"{"type":"session.compaction_complete","data":{"compactionAttemptId":"c1","trigger":"threshold","success":true,"preCompactionTokens":900,"postCompactionTokens":300,"tokenLimit":1000}}"#,
    );
    assert_eq!(actions[0], A::Activity);
    assert_eq!(actions[1], A::ContextUsage(r#"{"tokenLimit":1000,"currentTokens":300}"#.into()));
    assert_eq!(
        actions[2],
        A::Compaction(r#"{"id":"c1","phase":"completed","trigger":"threshold","execution":"background","tokensBefore":900,"tokensAfter":300}"#.into())
    );
    assert_eq!(settled(&actions).unwrap().response, "Hi");
}

#[test]
fn compaction_failures_and_ids() {
    let mut turn = CopilotTurn::new(true);
    assert!(push(&mut turn, r#"{"type":"session.compaction_start","data":{"trigger":"manual"}}"#)
        .is_empty());
    assert!(push(&mut turn, r#"{"type":"session.compaction_start","agentId":"a","data":{}}"#)
        .is_empty());
    let actions = push(
        &mut turn,
        r#"{"type":"session.compaction_start","data":{"trigger":"context_limit_retry"}}"#,
    );
    assert_eq!(
        actions[1],
        A::Compaction(r#"{"id":"copilot-compaction-1000","phase":"started","trigger":"overflow","execution":"blocking"}"#.into())
    );
    let actions = push(
        &mut turn,
        r#"{"type":"session.compaction_complete","data":{"success":false,"outcomeReason":"too small"}}"#,
    );
    assert_eq!(
        actions[1],
        A::Compaction(r#"{"id":"copilot-compaction-1000","phase":"failed","trigger":"other","error":"too small"}"#.into())
    );
    assert!(!turn.compaction_pending());

    // A failure outside the stream fails the pending compaction with it.
    push(&mut turn, r#"{"type":"session.compaction_start","data":{"compactionAttemptId":"c2"}}"#);
    assert_eq!(
        turn.fail("Request timed out after 5ms"),
        vec![
            A::Compaction(r#"{"id":"c2","phase":"failed","trigger":"other","error":"Request timed out after 5ms"}"#.into()),
            A::Fail("Request timed out after 5ms".into())
        ]
    );
}

#[test]
fn abort_settles_with_the_partial_reply_once() {
    let mut turn = CopilotTurn::new(true);
    push(&mut turn, r#"{"type":"session.compaction_start","data":{"compactionAttemptId":"c"}}"#);
    push(&mut turn, r#"{"type":"assistant.message_delta","data":{"deltaContent":"part"}}"#);
    let actions = push(&mut turn, r#"{"type":"abort","data":{"reason":"user_initiated"}}"#);
    assert!(matches!(actions[0], A::Compaction(ref c) if c.contains(COMPACTION_INTERRUPTED)));
    assert_eq!(settled(&actions).unwrap().response, "part");
    // Copilot sends `abort` twice for one abort.
    assert!(push(&mut turn, r#"{"type":"abort","data":{"reason":"user_initiated"}}"#).is_empty());
}

#[test]
fn todos_changed_asks_for_a_read() {
    let mut turn = CopilotTurn::new(true);
    assert_eq!(push(&mut turn, r#"{"type":"session.todos_changed"}"#), vec![A::ReadTodos]);
    assert!(push(&mut turn, r#"{"type":"session.info","data":{}}"#).is_empty());
}

#[test]
fn usage_sums_requests_and_keeps_the_latest_context_figures() {
    let mut none = CopilotTurn::new(false);
    let actions = push(&mut none, r#"{"type":"session.idle"}"#);
    assert_eq!(settled(&actions).unwrap().token_usage, None);

    let mut turn = CopilotTurn::new(false);
    push(
        &mut turn,
        r#"{"type":"session.usage_info","data":{"tokenLimit":1000,"currentTokens":10,"conversationTokens":3}}"#,
    );
    push(
        &mut turn,
        r#"{"type":"assistant.usage","data":{"inputTokens":5,"outputTokens":1,"cacheReadTokens":2,"duration":7}}"#,
    );
    push(
        &mut turn,
        r#"{"type":"assistant.usage","data":{"inputTokens":4,"outputTokens":2,"cacheWriteTokens":1,"cost":0.5,"duration":3}}"#,
    );
    push(&mut turn, r#"{"type":"session.usage_info","data":{"currentTokens":20}}"#);
    let actions = push(&mut turn, r#"{"type":"session.idle"}"#);
    assert_eq!(
        settled(&actions).unwrap().token_usage.as_deref(),
        Some(
            r#"{"inputTokens":9,"outputTokens":3,"cacheReadTokens":2,"cacheWriteTokens":1,"totalTokens":12,"cost":0.5,"duration":10,"turnCount":2,"tokenLimit":1000,"currentTokens":20,"conversationTokens":3}"#
        )
    );
}
