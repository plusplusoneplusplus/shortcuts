use super::*;

fn j(text: &str) -> Json {
    Json::parse(text).expect("valid JSON")
}

/// Runs both halves of a frame.
fn feed(turn: &mut ClaudeTurn, frame: &str) -> Vec<ClaudeTurnAction> {
    let mut actions = turn.push(j(frame));
    actions.extend(turn.process());
    actions
}

fn chunks(actions: &[ClaudeTurnAction]) -> Vec<String> {
    actions
        .iter()
        .filter_map(|a| match a {
            ClaudeTurnAction::Chunk(text) => Some(text.clone()),
            _ => None,
        })
        .collect()
}

fn tools(actions: &[ClaudeTurnAction]) -> Vec<Json> {
    actions
        .iter()
        .filter_map(|a| match a {
            ClaudeTurnAction::Tool { event, .. } => Some(j(event)),
            _ => None,
        })
        .collect()
}

fn summaries(actions: &[ClaudeTurnAction]) -> Vec<Json> {
    actions
        .iter()
        .filter_map(|a| match a {
            ClaudeTurnAction::BackgroundTasks(json) => Some(j(json)),
            _ => None,
        })
        .collect()
}

fn turn() -> ClaudeTurn {
    ClaudeTurn::new("prompt-1".into(), "sess-0".into(), false)
}

const SUCCESS: &str = r#"{"type":"result","subtype":"success","result":"done","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":3,"cache_creation_input_tokens":2},"num_turns":2,"total_cost_usd":0.5,"duration_ms":1200}"#;

#[test]
fn init_publishes_session_and_inventory_once() {
    let mut t = turn();
    let actions =
        t.push(j(r#"{"type":"system","subtype":"init","session_id":"sess-1","tools":["Bash"]}"#));
    assert_eq!(actions[0], ClaudeTurnAction::SessionId("sess-1".into()));
    assert!(
        matches!(&actions[1], ClaudeTurnAction::Inventory(Some(json)) if json.contains("\"tools\""))
    );
    assert_eq!(t.session_id(), "sess-1");
    t.process();
    // Same id, later frames: nothing new.
    let actions = feed(&mut t, r#"{"type":"system","subtype":"init","session_id":"sess-1"}"#);
    assert!(actions.is_empty());
}

#[test]
fn inventory_is_unavailable_when_the_reply_starts_without_init() {
    let mut t = turn();
    let actions =
        feed(&mut t, r#"{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}"#);
    assert_eq!(actions[0], ClaudeTurnAction::Inventory(None));
    assert_eq!(chunks(&actions), vec!["hi"]);
    let actions = feed(&mut t, r#"{"type":"system","subtype":"init"}"#);
    assert!(!actions.iter().any(|a| matches!(a, ClaudeTurnAction::Inventory(_))));
}

#[test]
fn blank_session_id_is_ignored() {
    let mut t = turn();
    let actions = t.push(j(r#"{"type":"user","session_id":"  "}"#));
    assert!(actions.is_empty());
    assert_eq!(t.session_id(), "sess-0");
}

#[test]
fn streamed_text_is_not_repeated_by_the_finished_message() {
    let mut t = turn();
    feed(
        &mut t,
        r#"{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1"}}}"#,
    );
    let a = feed(
        &mut t,
        r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}}"#,
    );
    let b = feed(
        &mut t,
        r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}}"#,
    );
    assert_eq!(chunks(&a), vec!["Hel"]);
    assert_eq!(chunks(&b), vec!["lo"]);
    // The finished message repeats the streamed text and adds a tail.
    let c = feed(
        &mut t,
        r#"{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"Hello world"}]}}"#,
    );
    assert_eq!(chunks(&c), vec![" world"]);
    assert_eq!(t.response(), "Hello world");
}

#[test]
fn finished_text_equal_to_the_stream_adds_nothing() {
    let mut t = turn();
    feed(
        &mut t,
        r#"{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1"}}}"#,
    );
    feed(
        &mut t,
        r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Same"}}}"#,
    );
    let c = feed(
        &mut t,
        r#"{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"Same"}]}}"#,
    );
    assert!(chunks(&c).is_empty());
    assert_eq!(t.response(), "Same");
}

#[test]
fn subagent_text_streams_are_ignored() {
    let mut t = turn();
    feed(
        &mut t,
        r#"{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1"}}}"#,
    );
    let a = feed(
        &mut t,
        r#"{"type":"stream_event","parent_tool_use_id":"tool-1","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"sub"}}}"#,
    );
    assert!(chunks(&a).is_empty());
}

#[test]
fn second_text_block_is_separated() {
    let mut t = turn();
    feed(
        &mut t,
        r#"{"type":"assistant","message":{"id":"a","content":[{"type":"text","text":"First."}]}}"#,
    );
    let b = feed(
        &mut t,
        r#"{"type":"assistant","message":{"id":"b","content":[{"type":"text","text":"Second."}]}}"#,
    );
    let text = chunks(&b).concat();
    assert!(text.ends_with("Second.") && text.len() > "Second.".len(), "got {text:?}");
}

#[test]
fn tool_use_and_result_emit_start_and_complete() {
    let mut t = turn();
    let a = feed(
        &mut t,
        r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"mcp__coc_llm_tools__ask_user","input":{"question":"ok?"}}]}}"#,
    );
    let start = &tools(&a)[0];
    assert_eq!(start.get("type").and_then(Json::as_str), Some("tool-start"));
    assert_eq!(start.get("toolName").and_then(Json::as_str), Some("ask_user"));
    assert_eq!(t.started_tool_count(), 1);
    assert_eq!(t.active_tool_count(), 1);
    // A repeated tool_use for the same id starts nothing.
    let again = feed(
        &mut t,
        r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"mcp__coc_llm_tools__ask_user","input":{}}]}}"#,
    );
    assert!(tools(&again).is_empty());
    let r = feed(
        &mut t,
        r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"yes"}]}}"#,
    );
    let done = &tools(&r)[0];
    assert_eq!(done.get("type").and_then(Json::as_str), Some("tool-complete"));
    assert_eq!(done.get("result").and_then(Json::as_str), Some("yes"));
    assert_eq!(done.get("toolName").and_then(Json::as_str), Some("ask_user"));
    assert_eq!(t.active_tool_count(), 0);
}

#[test]
fn failed_tool_result_carries_the_error() {
    let mut t = turn();
    feed(
        &mut t,
        r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"x"}}]}}"#,
    );
    let r = feed(
        &mut t,
        r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":"boom"}]}}"#,
    );
    let failed = &tools(&r)[0];
    assert_eq!(failed.get("type").and_then(Json::as_str), Some("tool-failed"));
    assert_eq!(failed.get("error").and_then(Json::as_str), Some("boom"));
    assert!(failed.get("result").is_none());
    // An empty error gets the generic text.
    feed(
        &mut t,
        r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t2","name":"Bash","input":{}}]}}"#,
    );
    let r = feed(
        &mut t,
        r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t2","is_error":true,"content":""}]}}"#,
    );
    assert_eq!(tools(&r)[0].get("error").and_then(Json::as_str), Some("Claude tool failed"));
}

#[test]
fn unknown_tool_result_is_recorded_as_unknown_tool() {
    let mut t = turn();
    let r = feed(
        &mut t,
        r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"x","content":"r"}]}}"#,
    );
    assert_eq!(tools(&r)[0].get("toolName").and_then(Json::as_str), Some("unknown_tool"));
}

#[test]
fn subagent_tool_result_falls_back_to_tool_use_result() {
    let mut t = turn();
    feed(
        &mut t,
        r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"agent-1","name":"Task","input":{"subagent_type":"explore","prompt":"p"}}]}}"#,
    );
    let r = feed(
        &mut t,
        r#"{"type":"user","parent_tool_use_id":"agent-1","tool_use_result":"sub done","message":{"content":[]}}"#,
    );
    let done = &tools(&r)[0];
    assert_eq!(done.get("toolName").and_then(Json::as_str), Some("task"));
    assert_eq!(done.get("result").and_then(Json::as_str), Some("sub done"));
}

#[test]
fn subagent_tool_use_names_its_parent() {
    let mut t = turn();
    let a = feed(
        &mut t,
        r#"{"type":"assistant","parent_tool_use_id":"agent-1","message":{"content":[{"type":"tool_use","id":"t9","name":"Read","input":{}}]}}"#,
    );
    assert_eq!(tools(&a)[0].get("parentToolCallId").and_then(Json::as_str), Some("agent-1"));
}

#[test]
fn normalize_tool_names() {
    assert_eq!(normalize_tool_name("mcp__coc_llm_tools__canvas"), "canvas");
    assert_eq!(normalize_tool_name("Agent"), "task");
    assert_eq!(normalize_tool_name("Task"), "task");
    assert_eq!(normalize_tool_name("TaskOutput"), "read_agent");
    assert_eq!(normalize_tool_name("Bash"), "Bash");
}

#[test]
fn success_result_settles_and_sums_usage() {
    let mut t = turn();
    let actions = feed(&mut t, SUCCESS);
    // No text yet: the result text becomes the reply.
    assert_eq!(chunks(&actions), vec!["done"]);
    assert_eq!(actions.last(), Some(&ClaudeTurnAction::Settle));
    let usage = t.token_usage().unwrap();
    assert_eq!(
        usage.stringify(),
        r#"{"inputTokens":15,"outputTokens":5,"cacheReadTokens":3,"cacheWriteTokens":2,"totalTokens":20,"turnCount":2,"actualUsdCost":0.5,"duration":1200}"#
    );
    assert!(!t.steer_allowed());
}

#[test]
fn result_text_is_not_repeated_after_streamed_text() {
    let mut t = turn();
    feed(&mut t, r#"{"type":"assistant","message":{"content":[{"type":"text","text":"answer"}]}}"#);
    let actions = feed(&mut t, SUCCESS);
    assert!(chunks(&actions).is_empty());
    assert_eq!(t.response(), "answer");
}

#[test]
fn failed_result_fails_the_turn_and_stops_processing() {
    let mut t = turn();
    let a = feed(&mut t, r#"{"type":"result","subtype":"error_max_turns","is_error":true}"#);
    assert_eq!(a.last(), Some(&ClaudeTurnAction::Fail("Claude returned error_max_turns".into())));
    let b = feed(
        &mut t,
        r#"{"type":"assistant","message":{"content":[{"type":"text","text":"late"}]}}"#,
    );
    assert!(chunks(&b).is_empty());
    assert!(!t.steer_allowed());

    let mut t = turn();
    let a = feed(
        &mut t,
        r#"{"type":"result","subtype":"success","is_error":true,"result":"API Error: 500"}"#,
    );
    assert_eq!(a.last(), Some(&ClaudeTurnAction::Fail("API Error: 500".into())));

    let mut t = turn();
    let a = feed(&mut t, r#"{"type":"result"}"#);
    assert_eq!(
        a.last(),
        Some(&ClaudeTurnAction::Fail("Claude returned an unsuccessful result".into()))
    );
}

#[test]
fn end_turn_assistant_settles_without_background_work() {
    let mut t = turn();
    let a = feed(
        &mut t,
        r#"{"type":"assistant","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"ok"}]}}"#,
    );
    assert_eq!(a.last(), Some(&ClaudeTurnAction::Settle));
}

#[test]
fn live_turn_does_not_settle_on_end_turn_or_idle() {
    let mut t = ClaudeTurn::new("p".into(), "s".into(), true);
    let a = feed(
        &mut t,
        r#"{"type":"assistant","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"ok"}]}}"#,
    );
    assert!(!a.contains(&ClaudeTurnAction::Settle));
    let b = feed(&mut t, r#"{"type":"system","subtype":"session_state_changed","state":"idle"}"#);
    assert!(b.is_empty());
    // The result still settles a live turn.
    let c = feed(&mut t, SUCCESS);
    assert_eq!(c.last(), Some(&ClaudeTurnAction::Settle));
}

#[test]
fn session_idle_settles_a_classic_turn_once() {
    let mut t = turn();
    let a = feed(&mut t, r#"{"type":"system","subtype":"session_state_changed","state":"idle"}"#);
    assert_eq!(a, vec![ClaudeTurnAction::Settle]);
    let b = feed(&mut t, r#"{"type":"system","subtype":"session_state_changed","state":"idle"}"#);
    assert!(b.is_empty());
}

#[test]
fn background_task_waits_for_drain_then_post_drain_settles() {
    let mut t = turn();
    let a = feed(
        &mut t,
        r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"b1","name":"Bash","input":{"command":"sleep 9","run_in_background":true}}]}}"#,
    );
    let summary = summaries(&a).pop().unwrap();
    assert_eq!(summary.get("backgroundTotalActive"), Some(&Json::Num(1.0)));
    assert_eq!(summary.get("backgroundShells").and_then(Json::as_array).map(|s| s.len()), Some(1));
    assert_eq!(t.background_task_count(), 1);

    // The result waits for the shell: cap armed, agent idle.
    let r = feed(&mut t, SUCCESS);
    assert!(r.contains(&ClaudeTurnAction::ArmDrainCap));
    assert!(!r.contains(&ClaudeTurnAction::Settle));
    assert_eq!(summaries(&r).pop().unwrap().get("agentIdle"), Some(&Json::Bool(true)));
    assert!(t.steer_allowed());

    // The shell finishes: drained, quiet window armed.
    let n = feed(
        &mut t,
        r#"{"type":"system","subtype":"task_notification","tool_use_id":"b1","status":"completed"}"#,
    );
    assert_eq!(summaries(&n).pop().unwrap().get("backgroundTotalActive"), Some(&Json::Num(0.0)));
    assert!(n.contains(&ClaudeTurnAction::ArmPostDrain));
    assert!(!t.steer_allowed());
    assert_eq!(t.post_drain_fired(), vec![ClaudeTurnAction::Settle]);
    assert!(t.post_drain_fired().is_empty());
}

#[test]
fn background_agent_end_turn_after_drain_settles_at_once() {
    let mut t = turn();
    feed(
        &mut t,
        r#"{"type":"system","subtype":"task_started","task_id":"a1","subagent_type":"explore","description":"look","tool_use_id":"tu1"}"#,
    );
    let r = feed(&mut t, SUCCESS);
    assert!(r.contains(&ClaudeTurnAction::ArmDrainCap));
    let done = feed(
        &mut t,
        r#"{"type":"system","subtype":"task_updated","task_id":"a1","patch":{"status":"completed"}}"#,
    );
    assert!(done.contains(&ClaudeTurnAction::ArmPostDrain));
    // The agent's wrap-up message ends the turn before the quiet window.
    let end = feed(
        &mut t,
        r#"{"type":"assistant","message":{"stop_reason":"end_turn","content":[{"type":"text","text":"all done"}]}}"#,
    );
    assert_eq!(end.last(), Some(&ClaudeTurnAction::Settle));
}

#[test]
fn task_started_merges_with_the_background_tool_use() {
    let mut t = turn();
    feed(
        &mut t,
        r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu1","name":"Agent","input":{"subagent_type":"explore","run_in_background":true}}]}}"#,
    );
    let a = feed(
        &mut t,
        r#"{"type":"system","subtype":"task_started","task_id":"task-9","subagent_type":"explore","description":"Find it","tool_use_id":"tu1"}"#,
    );
    assert_eq!(t.background_task_count(), 1);
    let agents = summaries(&a).pop().unwrap();
    let agent = &agents.get("backgroundAgents").and_then(Json::as_array).unwrap()[0];
    assert_eq!(agent.get("id").and_then(Json::as_str), Some("task-9"));
    assert_eq!(agent.get("description").and_then(Json::as_str), Some("Find it"));
    // Settling by either name drains it.
    feed(&mut t, r#"{"type":"system","subtype":"task_notification","task_id":"task-9"}"#);
    assert_eq!(t.background_task_count(), 0);
}

#[test]
fn backgrounded_patch_registers_a_shell() {
    let mut t = turn();
    let a = feed(
        &mut t,
        r#"{"type":"system","subtype":"task_updated","task_id":"sh1","patch":{"is_backgrounded":true}}"#,
    );
    assert_eq!(t.background_task_count(), 1);
    assert_eq!(summaries(&a).len(), 1);
    // A non-terminal status change does nothing.
    let b = feed(
        &mut t,
        r#"{"type":"system","subtype":"task_updated","task_id":"sh1","patch":{"status":"running"}}"#,
    );
    assert!(b.is_empty());
}

#[test]
fn background_work_retires_a_live_session() {
    let mut t = ClaudeTurn::new("p".into(), "s".into(), true);
    let a = feed(
        &mut t,
        r#"{"type":"system","subtype":"task_started","task_id":"a1","subagent_type":"x"}"#,
    );
    assert_eq!(a[0], ClaudeTurnAction::RetireLive);
    // Now a classic turn: idle settles it once drained.
    feed(&mut t, r#"{"type":"system","subtype":"task_notification","task_id":"a1"}"#);
    let idle =
        feed(&mut t, r#"{"type":"system","subtype":"session_state_changed","state":"idle"}"#);
    assert_eq!(idle, vec![ClaudeTurnAction::Settle]);
}

#[test]
fn steer_reopens_a_turn_waiting_on_background_work() {
    let mut t = turn();
    feed(
        &mut t,
        r#"{"type":"system","subtype":"task_started","task_id":"a1","subagent_type":"x"}"#,
    );
    feed(&mut t, SUCCESS);
    assert!(t.steer_allowed());
    let s = t.steer_pushed();
    assert_eq!(summaries(&s).pop().unwrap().get("agentIdle"), Some(&Json::Bool(false)));
    // Drained, but the steer reopened the turn: no terminal signal yet.
    let n = feed(&mut t, r#"{"type":"system","subtype":"task_notification","task_id":"a1"}"#);
    assert!(!n.contains(&ClaudeTurnAction::ArmPostDrain));
    assert!(!n.contains(&ClaudeTurnAction::Settle));
}

#[test]
fn stop_background_tasks_only_after_the_reply() {
    let mut t = turn();
    assert!(t.stop_background_tasks().is_none());
    feed(
        &mut t,
        r#"{"type":"system","subtype":"task_started","task_id":"a1","subagent_type":"x"}"#,
    );
    assert!(t.stop_background_tasks().is_none(), "agent still working");
    feed(&mut t, SUCCESS);
    let stopped = t.stop_background_tasks().unwrap();
    assert_eq!(stopped.last(), Some(&ClaudeTurnAction::Settle));
    assert_eq!(t.background_task_count(), 0);
}

#[test]
fn teardown_clears_background_tasks() {
    let mut t = turn();
    assert!(t.teardown().is_empty());
    feed(
        &mut t,
        r#"{"type":"system","subtype":"task_started","task_id":"a1","subagent_type":"x"}"#,
    );
    let a = t.teardown();
    assert_eq!(summaries(&a).pop().unwrap().get("backgroundTotalActive"), Some(&Json::Num(0.0)));
}

#[test]
fn compaction_events_share_one_id_per_attempt() {
    let mut t = turn();
    let started = feed(&mut t, r#"{"type":"system","subtype":"status","status":"compacting"}"#);
    let again = feed(&mut t, r#"{"type":"system","subtype":"status","status":"compacting"}"#);
    assert!(again.is_empty());
    let boundary = feed(
        &mut t,
        r#"{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger":"auto","pre_tokens":900,"post_tokens":100}}"#,
    );
    // The success status after the boundary is a duplicate.
    let dup = feed(&mut t, r#"{"type":"system","subtype":"status","compact_result":"success"}"#);
    assert!(dup.is_empty());
    let ClaudeTurnAction::Compaction(a) = &started[0] else { panic!() };
    let ClaudeTurnAction::Compaction(b) = &boundary[0] else { panic!() };
    assert_eq!(a, r#"{"id":"claude-compaction-1","phase":"started","trigger":"threshold"}"#);
    assert_eq!(
        b,
        r#"{"id":"claude-compaction-1","phase":"completed","trigger":"threshold","tokensBefore":900,"tokensAfter":100}"#
    );
    // A failed second attempt gets a new id.
    let failed = feed(
        &mut t,
        r#"{"type":"system","subtype":"status","compact_result":"failed","compact_error":"too big"}"#,
    );
    let ClaudeTurnAction::Compaction(c) = &failed[0] else { panic!() };
    assert_eq!(
        c,
        r#"{"id":"claude-compaction-2","phase":"failed","trigger":"threshold","error":"too big"}"#
    );
    // Manual compaction boundaries are CoC's own: no event.
    assert!(feed(
        &mut t,
        r#"{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger":"manual"}}"#
    )
    .is_empty());
}

#[test]
fn rate_limit_and_permission_denied_pass_through() {
    let mut t = turn();
    let a = feed(&mut t, r#"{"type":"rate_limit_event","rate_limit_info":{"status":"allowed"}}"#);
    assert_eq!(a, vec![ClaudeTurnAction::RateLimit(r#"{"status":"allowed"}"#.into())]);
    assert!(feed(&mut t, r#"{"type":"rate_limit_event"}"#).is_empty());
    let d = feed(&mut t, r#"{"type":"system","subtype":"permission_denied","tool_name":"Bash"}"#);
    assert!(matches!(&d[0], ClaudeTurnAction::PermissionDenied(f) if f.contains("Bash")));
}

#[test]
fn prompt_delivery_by_lifecycle_sets_the_anchor() {
    let mut t = turn();
    feed(&mut t, r#"{"type":"command_lifecycle","command_uuid":"other","state":"started"}"#);
    assert!(!t.accepted());
    feed(&mut t, r#"{"type":"command_lifecycle","command_uuid":"prompt-1","state":"completed"}"#);
    assert!(t.accepted());
    assert_eq!(t.user_message_event_id(), Some("prompt-1"));
}

#[test]
fn prompt_delivery_by_uuid_stamps() {
    let mut t = turn();
    feed(&mut t, r#"{"type":"user","user_message_uuids":["x","prompt-1"]}"#);
    assert!(t.accepted());
    assert_eq!(t.user_message_event_id(), Some("prompt-1"));
}

#[test]
fn unstamped_cli_takes_the_prompt_on_reply_and_anchors_on_the_user_echo() {
    let mut t = turn();
    // A replayed or tool-result user frame is not the anchor.
    feed(&mut t, r#"{"type":"user","uuid":"old","isReplay":true,"message":{"content":"x"}}"#);
    feed(
        &mut t,
        r#"{"type":"user","uuid":"tr","message":{"content":[{"type":"tool_result","tool_use_id":"q","content":"r"}]}}"#,
    );
    assert_eq!(t.user_message_event_id(), None);
    feed(&mut t, r#"{"type":"user","uuid":"u-1","message":{"content":"hello"}}"#);
    assert_eq!(t.user_message_event_id(), Some("u-1"));
    assert!(!t.accepted());
    // A synthetic assistant message is not reply content.
    feed(
        &mut t,
        r#"{"type":"assistant","message":{"model":"<synthetic>","content":[{"type":"text","text":"x"}]}}"#,
    );
    assert!(!t.accepted());
    feed(&mut t, r#"{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}"#);
    assert!(t.accepted());
}

#[test]
fn thinking_only_answer_is_recovered_before_suggest_follow_ups() {
    let mut t = turn();
    let a = feed(
        &mut t,
        r#"{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"The answer is 42."},{"type":"tool_use","id":"f1","name":"mcp__coc_llm_tools__suggest_follow_ups","input":{}}]}}"#,
    );
    assert_eq!(chunks(&a), vec!["The answer is 42."]);
    // With text before the tool, nothing is recovered.
    let mut t = turn();
    let a = feed(
        &mut t,
        r#"{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"hmm"},{"type":"text","text":"Answer"},{"type":"tool_use","id":"f1","name":"mcp__coc_llm_tools__suggest_follow_ups","input":{}}]}}"#,
    );
    assert_eq!(chunks(&a), vec!["Answer"]);
}

#[test]
fn context_usage_fills_snapshot_and_usage() {
    let mut t = turn();
    t.add_context_usage(&j(r#"{"apiUsage":{"input_tokens":7,"output_tokens":1}}"#));
    let usage = t.token_usage().unwrap();
    assert_eq!(usage.get("inputTokens"), Some(&Json::Num(7.0)));
    assert_eq!(usage.get("turnCount"), Some(&Json::Num(1.0)));
    // A result frame's usage is kept when present.
    let mut t = turn();
    feed(&mut t, SUCCESS);
    t.add_context_usage(&j(r#"{"apiUsage":{"input_tokens":999}}"#));
    assert_eq!(t.token_usage().unwrap().get("inputTokens"), Some(&Json::Num(15.0)));
    // Not an object: ignored.
    let mut t = turn();
    t.add_context_usage(&Json::Null);
    assert!(t.token_usage().is_none());
}

#[test]
fn stringify_tool_result_shapes() {
    assert_eq!(stringify_tool_result(None), "");
    assert_eq!(stringify_tool_result(Some(&j(r#""plain""#))), "plain");
    let blocks = j(r#"[{"type":"text","text":"a"},{"type":"text","text":"b"}]"#);
    let text = stringify_tool_result(Some(&blocks));
    assert!(text.contains('a') && text.contains('b'), "got {text:?}");
}

#[test]
fn agent_id_is_found_in_results() {
    assert_eq!(agent_id_in("Started. agentId: ab-12 (use read_agent)").as_deref(), Some("ab-12"));
    assert_eq!(agent_id_in("agent_id: x.y").as_deref(), Some("x.y"));
    assert_eq!(agent_id_in("nothing here"), None);
}

#[test]
fn process_without_push_does_nothing() {
    let mut t = turn();
    assert!(t.process().is_empty());
}

#[test]
fn answer_fallback_resets_at_every_tool_boundary() {
    let mut t = turn();
    // Text, then a tool: the thinking before the next tool is the candidate.
    feed(
        &mut t,
        r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Looking."},{"type":"thinking","thinking":"Before inspection."},{"type":"tool_use","id":"v1","name":"view","input":{}}]}}"#,
    );
    let a = feed(
        &mut t,
        r#"{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"After inspection."},{"type":"tool_use","id":"f1","name":"mcp__coc_llm_tools__suggest_follow_ups","input":{}}]}}"#,
    );
    let text = chunks(&a).concat();
    assert!(text.ends_with("After inspection."), "got {text:?}");
    assert!(!t.response().contains("Before inspection."));
}

#[test]
fn answer_fallback_needs_the_exact_follow_up_tool() {
    let mut t = turn();
    let a = feed(
        &mut t,
        r#"{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"Private."},{"type":"tool_use","id":"x1","name":"other_suggest_follow_ups","input":{}}]}}"#,
    );
    assert!(chunks(&a).is_empty());
    // Blank thinking recovers nothing; subagent thinking is not the answer.
    let b = feed(
        &mut t,
        r#"{"type":"assistant","parent_tool_use_id":"agent","message":{"content":[{"type":"thinking","thinking":"Sub."},{"type":"tool_use","id":"f2","name":"mcp__coc_llm_tools__suggest_follow_ups","input":{}}]}}"#,
    );
    assert!(chunks(&b).is_empty());
}

#[test]
fn task_tool_results_carry_agent_metadata() {
    let mut t = turn();
    feed(
        &mut t,
        r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"a1","name":"Agent","input":{"subagent_type":"explore","prompt":"p"}}]}}"#,
    );
    let r = feed(
        &mut t,
        r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"a1","content":"Started. agentId: ag-7"}]}}"#,
    );
    let done = &tools(&r)[0];
    let params = done.get("parameters").unwrap();
    assert_eq!(params.get("agent_type").and_then(Json::as_str), Some("explore"));
    assert_eq!(params.get("agent_id").and_then(Json::as_str), Some("ag-7"));
    assert_eq!(params.get("agent_ids").and_then(Json::as_array).map(|a| a.len()), Some(1));
}

#[test]
fn read_agent_input_is_normalized() {
    let mut t = turn();
    let a = feed(
        &mut t,
        r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"r1","name":"TaskOutput","input":{"task_id":"ag-7","block":true,"timeout":1500}}]}}"#,
    );
    let start = &tools(&a)[0];
    assert_eq!(start.get("toolName").and_then(Json::as_str), Some("read_agent"));
    let p = start.get("parameters").unwrap();
    assert_eq!(p.get("agent_id").and_then(Json::as_str), Some("ag-7"));
    assert_eq!(p.get("wait"), Some(&Json::Bool(true)));
    assert_eq!(p.get("timeout_ms"), Some(&Json::Num(1500.0)));
    assert_eq!(p.get("timeout"), Some(&Json::Num(2.0)));
}
