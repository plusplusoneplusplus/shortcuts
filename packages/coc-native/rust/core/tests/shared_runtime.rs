use coc_native_core::shared_runtime::call;
use serde_json::json;

#[test]
fn checklist_skips_empty_codex_steps_and_keeps_the_first_open_step_current() {
    let args = json!([{"name":"todo_list","status":"completed","args":{"items":[
        {"text":"Done","completed":true},{"text":""},{"text":"Build"},{"text":"Test"}
    ]}}]);
    let list = call("checklistFromCall", &args).unwrap();
    assert_eq!(list["steps"][1]["text"], "Build");
    assert_eq!(list["steps"][1]["status"], "in_progress");
    assert_eq!(list["steps"][2]["status"], "pending");
}

#[test]
fn failed_status_and_fired_marker_gate_restart_resume() {
    let state = json!({"restartResume":{"wakeupId":"wake","firesAt":"date","attempt":1}});
    assert!(call("readPendingRestartResume", &json!([state, "completed"])).unwrap().is_null());
    assert_eq!(
        call("readPendingRestartResume", &json!([state, "failed"])).unwrap()["wakeupId"],
        "wake"
    );
    assert!(call("readPendingRestartResume", &json!([{"restartResume":{"wakeupId":"wake","firesAt":"date","attempt":1,"fired":true}},"failed"])).unwrap().is_null());
}

#[test]
fn draft_limit_counts_utf8_bytes_and_folder_limit_counts_utf16_units() {
    assert!(call("textareaAnswerError", &json!(["x".repeat(32768)])).unwrap().is_null());
    assert!(call("textareaAnswerError", &json!(["\u{1f600}".repeat(8193)])).unwrap().is_string());
    assert_eq!(
        call("normalizeChatFolderName", &json!(["\u{1f600}".repeat(31)])).unwrap()["ok"],
        false
    );
    assert_eq!(
        call("normalizeChatFolderName", &json!([" first\r\nsecond "])).unwrap()["value"],
        "first second"
    );
}
