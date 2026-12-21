use super::*;

fn parse(text: &str) -> Json {
    Json::parse(text).unwrap()
}

#[test]
fn quota_fractions_are_clamped_and_keep_key_order() {
    let raw = parse(
        r#"{"quotaSnapshots":{"chat":{"entitlement":300,"remainingPercentage":42.5,"resetDate":"x"},"premium":{"remainingPercentage":150},"low":{"remainingPercentage":-3}}}"#,
    );
    assert_eq!(
        normalize_account_quota(&raw).stringify(),
        r#"{"quotaSnapshots":{"chat":{"entitlement":300,"remainingPercentage":0.425,"resetDate":"x"},"premium":{"remainingPercentage":1},"low":{"remainingPercentage":0}}}"#
    );
}

#[test]
fn quota_reads_values_like_number() {
    let raw = parse(
        r#"{"quotaSnapshots":{"s":{"remainingPercentage":"50"},"n":{"remainingPercentage":null},"x":{"remainingPercentage":"abc"},"m":{}}}"#,
    );
    assert_eq!(
        normalize_account_quota(&raw).stringify(),
        r#"{"quotaSnapshots":{"s":{"remainingPercentage":0.5},"n":{"remainingPercentage":0},"x":{"remainingPercentage":null},"m":{"remainingPercentage":null}}}"#
    );
}

#[test]
fn quota_without_snapshots_is_empty() {
    assert_eq!(normalize_account_quota(&Json::Null).stringify(), r#"{"quotaSnapshots":{}}"#);
    assert_eq!(normalize_account_quota(&parse("{}")).stringify(), r#"{"quotaSnapshots":{}}"#);
}

#[test]
fn compact_context_keeps_usable_numbers_in_order() {
    let window = parse(
        r#"{"conversationTokens":5,"tokenLimit":100,"currentTokens":-1,"systemTokens":"7","toolDefinitionsTokens":3,"other":9}"#,
    );
    assert_eq!(
        compact_context_usage(Some(&window)).unwrap().stringify(),
        r#"{"tokenLimit":100,"toolDefinitionsTokens":3,"conversationTokens":5}"#
    );
    assert_eq!(compact_context_usage(Some(&parse(r#"{"x":1}"#))), None);
    assert_eq!(compact_context_usage(Some(&parse("[1]"))), None);
    assert_eq!(compact_context_usage(None), None);
}
