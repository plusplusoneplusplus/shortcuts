use super::*;

fn js(value: serde_json::Value) -> Js {
    Js::parse(&value.to_string()).unwrap()
}

#[test]
fn a_message_steered_into_a_turn_is_found_by_its_turn_or_its_timeline() {
    let message = js(json!({ "id": "m1" }));
    let flagged = js(json!([{ "role": "user", "steered": true, "optimisticId": "m1" }]));
    let in_timeline =
        js(json!([{ "role": "user", "timeline": [{ "type": "steering", "steeringId": "m1" }] }]));
    assert!(was_steered_already(&flagged, &message));
    assert!(was_steered_already(&in_timeline, &message));
    let other = js(json!([{ "role": "user", "steered": true, "optimisticId": "m2" }]));
    let assistant = js(
        json!([{ "role": "assistant", "timeline": [{ "type": "steering", "steeringId": "m1" }] }]),
    );
    let not_steered = js(json!([{ "role": "user", "steered": false, "optimisticId": "m1" }]));
    assert!(!was_steered_already(&other, &message));
    assert!(!was_steered_already(&assistant, &message));
    assert!(!was_steered_already(&not_steered, &message));
    assert!(!was_steered_already(&Js::Undef, &message));
}

#[test]
fn a_drained_message_is_named_by_its_trimmed_text_cut_at_57_units() {
    assert_eq!(display_name("  Short  "), "Short");
    let exact = "x".repeat(57);
    assert_eq!(display_name(&exact), exact);
    let long = "y".repeat(58);
    assert_eq!(display_name(&long), format!("{}...", "y".repeat(57)));
    // UTF-16 units, as JavaScript counts them.
    let emoji = "😀".repeat(30);
    assert!(display_name(&emoji).ends_with("..."));
}

#[test]
fn a_message_time_is_written_as_javascript_dates_are() {
    assert_eq!(js_date(&Js::str("2026-12-24T10:00:00Z")), Js::str("2026-12-24T10:00:00.000Z"));
    assert_eq!(js_date(&Js::Num(0.0)), Js::str("1970-01-01T00:00:00.000Z"));
    assert_eq!(js_date(&Js::str("not a time")), Js::Null);
    assert_eq!(js_date(&Js::Undef), Js::Null);
}

#[test]
fn chat_modes_are_normalized_as_node_does() {
    for (mode, normal) in [
        ("ask", Some("ask")),
        ("plan", Some("ask")),
        ("sentinel", Some("ask")),
        ("autopilot", Some("autopilot")),
        ("ralph", Some("ralph")),
        ("other", None),
    ] {
        assert_eq!(normalize_chat_mode(&Js::str(mode)), normal, "{mode}");
    }
    assert_eq!(normalize_chat_mode(&Js::Num(1.0)), None);
}

#[test]
fn only_a_ralph_final_check_repair_turn_is_one() {
    let repair = |mode: &str, flag: serde_json::Value| {
        js(json!({ "kind": "chat", "mode": mode,
            "context": { "ralph": { "finalCheck": { "repairTurn": flag } } } }))
    };
    assert!(is_ralph_repair(&repair("ralph", json!(true))));
    assert!(!is_ralph_repair(&repair("ralph", json!("true"))));
    assert!(!is_ralph_repair(&repair("autopilot", json!(true))));
    assert!(!is_ralph_repair(&js(json!({ "kind": "chat", "mode": "ralph" }))));
}

#[test]
fn a_waiting_message_task_leaves_the_repo_to_the_queue() {
    let chat = js(json!({ "id": "queue_a", "workingDirectory": "/repo",
        "metadata": { "type": "chat", "workspaceId": "w1", "provider": "codex" } }));
    let message =
        js(json!({ "id": "m1", "content": "Next", "createdAt": "2026-12-24T10:00:00.000Z" }));
    let task = pending_message_task(&chat, &message);
    assert_eq!(task.prop("id"), Js::str("pending-queue_a-m1"));
    assert_eq!(task.prop("repoId"), Js::Undef);
    assert_eq!(task.prop("payload").prop("deferredMessage").prop("id"), Js::str("m1"));
}

#[test]
fn a_queued_task_is_a_message_receipt_only_for_its_own_chat_and_workspace() {
    let task = js(json!({ "processId": "queue_a",
        "payload": { "relayRequestId": "r1", "workspaceId": "w1" } }));
    assert!(admits(&task, "queue_a", "r1", &Js::str("w1")));
    assert!(!admits(&task, "queue_b", "r1", &Js::str("w1")));
    assert!(!admits(&task, "queue_a", "r2", &Js::str("w1")));
    assert!(!admits(&task, "queue_a", "r1", &Js::str("w2")));
}

#[test]
fn the_planned_compaction_state_replaces_only_auto_compact() {
    let metadata = js(json!({ "type": "chat", "mode": "ask", "autoCompact": { "enabled": true } }));
    let write =
        Json::parse(r#"{"autoCompact":{"enabled":true,"lastEvaluatedTurnIndex":3}}"#).unwrap();
    let next = planned(&metadata, &write);
    assert_eq!(next.prop("mode"), Js::str("ask"));
    assert_eq!(next.prop("autoCompact").prop("lastEvaluatedTurnIndex"), Js::Num(3.0));
    let bare = planned(&Js::Undef, &write);
    assert_eq!(bare.prop("type"), Js::str("chat"));
}

#[test]
fn a_turn_is_read_for_the_compaction_check_by_its_flags() {
    let turns = js(json!([
        { "role": "user", "turnIndex": 0 },
        { "role": "assistant", "turnIndex": 1, "streaming": true, "displayOnly": 1 },
    ]));
    let read = check_turns(&turns);
    assert_eq!(read.len(), 2);
    assert_eq!(read[0].role, "user");
    assert!(!read[0].streaming && !read[0].display_only);
    assert!(read[1].streaming && read[1].display_only);
    assert_eq!(read[1].turn_index, 1.0);
}

#[test]
fn waiting_messages_are_taken_up_only_from_a_chat_that_does_nothing_else() {
    let chat = |more: serde_json::Value| {
        let mut chat = json!({ "status": "completed", "pendingMessages": [{ "id": "m" }] });
        for (key, value) in more.as_object().unwrap() {
            chat[key] = value.clone();
        }
        super::takes_up(&js(chat))
    };
    assert!(chat(json!({})));
    assert!(chat(json!({ "status": "failed", "pendingAskUser": [{ "detached": true }] })));
    for busy in [
        json!({ "pendingMessages": [] }),
        json!({ "status": "cancelled" }),
        json!({ "status": "running" }),
        json!({ "pendingAskUser": [{ "questionId": "q" }] }),
        json!({ "pendingAskUserAnswer": { "answers": [] } }),
    ] {
        assert!(!chat(busy.clone()), "{busy}");
    }
}

#[test]
fn a_waiting_message_keeps_a_model_its_agent_cannot_run_to_fail_when_it_runs() {
    let chat = js(serde_json::json!({ "id": "c", "metadata": { "provider": "claude" } }));
    let message = |model: &str| js(serde_json::json!({ "model": model }));
    assert_eq!(
        waiting_model(&chat, &message("no-such-model-xyz")).unwrap(),
        Js::str("no-such-model-xyz")
    );
    assert_eq!(
        waiting_model(&chat, &message("claude-something-new")).unwrap(),
        Js::str("claude-something-new")
    );
    assert_eq!(waiting_model(&chat, &message("default")).unwrap(), Js::Undef);
}
