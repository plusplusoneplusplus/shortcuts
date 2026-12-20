use coc_native_core::shared_helpers;
use serde_json::{json, Value};

fn call(operation: &str, args: Value) -> Value {
    shared_helpers::call(operation, &json!({"marker":"test-wire","args":args})).unwrap()
}

#[test]
fn browser_limits_count_utf16_units() {
    for (count, valid) in [(1000, true), (1001, false)] {
        let raw = json!({"action":"request_human","text":"😀".repeat(count)});
        let result = call("browserValidate", json!([raw, ["action", "text"]]));
        assert_eq!(result.is_null(), valid);
    }
    assert!(
        call("browserValidate", json!([{"action":"wait","ms":60000},["action","ms"]])).is_null()
    );
    assert_eq!(
        call("browserValidate", json!([{"action":"wait","ms":60001},["action","ms"]])),
        "ms must be a nonnegative integer up to 60000"
    );
}

#[test]
fn admin_percent_limits_are_inclusive_and_tags_do_not_accept_objects() {
    let def = json!({"key":"percent","value":{"kind":"number","integer":true,"min":0,"max":100}});
    for value in [0, 100] {
        assert!(call("validateSetting", json!([def, value])).is_null());
    }
    assert_eq!(
        call("validateSetting", json!([def, 101])),
        "percent must be an integer between 0 and 100"
    );
    let def = json!({"key":"text","value":{"kind":"string"}});
    assert_eq!(call("validateSetting", json!([def,{"$utf16":[65]}])), "text must be a string");
    assert!(
        call("validateSetting", json!([def,{"test-wire":{"kind":"utf16","value":[65]}}])).is_null()
    );
}

#[test]
fn config_styles_reuse_reference_validation_and_normalization() {
    let def = json!({"key":"features.chatStylePrompts","value":{"kind":"custom"}});
    let value = json!({"human":" \u{feff}Custom \u{a0}","direct":null,"unknown":"invalid"});
    assert_eq!(
        call("validateSetting", json!([def, value, ["unknown", "human", "direct"]])),
        json!(coc_native_core::shared_reference::validate_chat_style_prompt_overrides(
            &json!({"unknown":"invalid"})
        ))
    );
    assert_eq!(
        call("normalizeCustomSetting", json!(["features.chatStylePrompts", value])),
        coc_native_core::shared_reference::normalize_chat_style_prompt_overrides(&value)
    );
    for length in [4000, 4001] {
        let value = json!({"terse":"x".repeat(length)});
        assert_eq!(
            call("validateSetting", json!([def, value, ["terse"]])),
            json!(coc_native_core::shared_reference::validate_chat_style_prompt_overrides(&value))
        );
    }
}

#[test]
fn navigation_approval_keeps_private_suffixes_and_excludes_loopback() {
    assert_eq!(
        call("browserApprovalSite", json!(["https://docs.github.io/page"])),
        "docs.github.io"
    );
    assert!(call("browserApprovalSite", json!(["http://[::ffff:127.0.0.2]"])).is_null());
    assert_eq!(call("browserApprovalSite", json!(["http://10.0.0.1:8080/"])), "10.0.0.1");
    assert_eq!(
        call("validateBrowserApprovalUrl", json!(["https://co.uk"])),
        json!({"error":"Enter a site, not a public suffix."})
    );
}

#[test]
fn wall_clock_authoring_preserves_folds_and_gaps() {
    assert_eq!(
        call("dateTimeCandidates", json!(["2026-11-01T01:30", "America/Los_Angeles"])),
        json!(["2026-11-01T08:30:00.000Z", "2026-11-01T09:30:00.000Z"])
    );
    assert_eq!(
        call("dateTimeCandidates", json!(["2026-03-08T02:30", "America/Los_Angeles"])),
        json!([])
    );
}
