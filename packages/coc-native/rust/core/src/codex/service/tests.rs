use super::*;

fn json(text: &str) -> Json {
    Json::parse(text).expect("valid JSON")
}

#[test]
fn model_placeholders_and_other_providers_use_codex_default() {
    assert_eq!(normalize_model(None), None);
    assert_eq!(normalize_model(Some("")), None);
    assert_eq!(normalize_model(Some("Codex-Default")), None);
    assert_eq!(normalize_model(Some("provider-default")), None);
    assert_eq!(normalize_model(Some("claude-sonnet-4.6")), None);
    assert_eq!(normalize_model(Some("Gemini-3-pro")), None);
    assert_eq!(normalize_model(Some("gpt-5.2-codex")), Some("gpt-5.2-codex".into()));
}

#[test]
fn catalog_keeps_listed_models_with_sorted_known_efforts() {
    let out = catalog_models(
        r#"{"models":[
            {"slug":"gpt-5","display_name":"GPT-5","visibility":"list","default_reasoning_level":"high",
             "supported_reasoning_levels":[{"effort":"high"},{"effort":"bogus"},{"effort":"low"},{"effort":""},{}]},
            {"slug":"hidden","visibility":"hide"},
            {"slug":"","visibility":"list"},
            {"slug":"plain","display_name":"","visibility":"list","default_reasoning_level":"medium"}
        ]}"#,
    )
    .unwrap();
    assert_eq!(
        out.stringify(),
        concat!(
            r#"[{"id":"gpt-5","name":"GPT-5","capabilities":{"supports":{"vision":false,"reasoningEffort":true,"reasoning_effort":["low","high"]},"limits":{"max_context_window_tokens":0}},"supportedReasoningEfforts":["low","high"],"defaultReasoningEffort":"high"},"#,
            r#"{"id":"plain","name":"plain","capabilities":{"supports":{"vision":false,"reasoningEffort":false,"reasoning_effort":[]},"limits":{"max_context_window_tokens":0}},"supportedReasoningEfforts":[]}]"#
        )
    );
}

#[test]
fn catalog_edge_cases() {
    assert_eq!(catalog_models("not json"), None);
    assert_eq!(catalog_models("{}").unwrap().stringify(), "[]");
    assert_eq!(catalog_models("null").unwrap().stringify(), "[]");
    assert_eq!(
        catalog_models(r#"{"models":[{"slug":"x","visibility":"hide"}]}"#).unwrap().stringify(),
        r#"[{"id":"codex-default","name":"Codex Provider Default"}]"#
    );
}

#[test]
fn single_limit_maps_both_windows() {
    let quota = rate_limits_quota(&json(
        r#"{"rateLimits":{"limitId":"codex","primary":{"usedPercent":25,"windowDurationMins":300,"resetsAt":1700000000},
            "secondary":{"usedPercent":120,"resetsAt":0},"credits":{"hasCredits":true,"unlimited":false}}}"#,
    ));
    assert_eq!(
        quota.stringify(),
        concat!(
            r#"{"quotaSnapshots":{"five_hour":{"isUnlimitedEntitlement":false,"entitlementRequests":100,"usedRequests":25,"remainingPercentage":0.75,"usageAllowedWithExhaustedQuota":true,"overage":0,"resetDate":"2023-11-14T22:13:20.000Z"},"#,
            r#""seven_day":{"isUnlimitedEntitlement":false,"entitlementRequests":100,"usedRequests":120,"remainingPercentage":0,"usageAllowedWithExhaustedQuota":true,"overage":0}}}"#
        )
    );
}

#[test]
fn missing_or_bad_windows_are_skipped() {
    let quota = rate_limits_quota(&json(
        r#"{"rateLimits":{"limitId":"","primary":{"usedPercent":"10"},"secondary":null}}"#,
    ));
    assert_eq!(quota.stringify(), r#"{"quotaSnapshots":{}}"#);
    assert_eq!(rate_limits_quota(&json("{}")).stringify(), r#"{"quotaSnapshots":{}}"#);
}

#[test]
fn several_limits_are_prefixed_by_id() {
    let quota = rate_limits_quota(&json(
        r#"{"rateLimits":{"limitId":"a","primary":{"usedPercent":1}},
            "rateLimitsByLimitId":{"a":{"primary":{"usedPercent":10}},"b":{"primary":{"usedPercent":-5},"credits":{"unlimited":true}}}}"#,
    ));
    let text = quota.stringify();
    assert!(text.contains(r#""a_five_hour":{"isUnlimitedEntitlement":false,"entitlementRequests":100,"usedRequests":10,"remainingPercentage":0.9"#), "{text}");
    assert!(text.contains(r#""b_five_hour":{"isUnlimitedEntitlement":true,"entitlementRequests":100,"usedRequests":-5,"remainingPercentage":1,"usageAllowedWithExhaustedQuota":false"#), "{text}");
}

#[test]
fn one_entry_by_id_is_not_prefixed() {
    let quota = rate_limits_quota(&json(
        r#"{"rateLimits":{"limitId":"a"},"rateLimitsByLimitId":{"a":{"primary":{"usedPercent":50}}}}"#,
    ));
    assert!(quota.stringify().starts_with(r#"{"quotaSnapshots":{"five_hour":"#));
}
