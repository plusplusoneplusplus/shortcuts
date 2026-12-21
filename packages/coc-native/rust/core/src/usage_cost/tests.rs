use crate::agent_contract::{AgentCostSource, PartialTokenUsage};

use super::*;

fn counts(input: f64, output: f64, read: f64, write: f64) -> UsageCounts {
    UsageCounts {
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: read,
        cache_write_tokens: write,
    }
}

#[test]
fn nan_input_stays_nan_like_math_max() {
    let cost = estimate_copilot_token_cost("gpt-5.5", counts(f64::NAN, 1.0, 0.0, 0.0)).unwrap();
    assert!(cost.input_usd.is_nan());
    assert!(cost.total_usd.is_nan());
}

#[test]
fn cache_reads_above_input_never_go_negative() {
    let cost = estimate_copilot_token_cost("gpt-5.5", counts(10.0, 0.0, 100.0, 0.0)).unwrap();
    assert_eq!(cost.input_usd, 0.0);
}

#[test]
fn non_finite_costs_are_not_displayed() {
    assert_eq!(resolve_displayed_usd_cost(Some(f64::INFINITY), Some(f64::NAN)), None);
    assert_eq!(
        resolve_displayed_usd_cost(Some(f64::NAN), Some(0.5)),
        Some(DisplayedUsdCost { usd: 0.5, source: AgentCostSource::Estimated })
    );
}

#[test]
fn usage_days_follow_the_zone() {
    let ms = 1_797_811_200_000.0; // 2026-12-21T00:00:00Z
    assert_eq!(usage_day(ms, None).unwrap(), "2026-12-21");
    assert_eq!(usage_day(ms, Some("America/Los_Angeles")).unwrap(), "2026-12-20");
    assert_eq!(usage_day(ms, Some("Not/AZone")).unwrap(), "2026-12-21");
    assert_eq!(usage_day(f64::NAN, None).unwrap_err(), "Invalid time value");
    assert_eq!(usage_day(8.7e15, Some("UTC")).unwrap_err(), "Invalid time value");
    assert!(is_valid_time_zone("Asia/Tokyo"));
    assert!(!is_valid_time_zone("Not/AZone"));
}

#[test]
fn an_invalid_start_time_fails_the_stats() {
    let record = UsageRecord {
        id: "a".into(),
        start_ms: f64::NAN,
        model_key: "gpt-5.5".into(),
        usage: PartialTokenUsage::default(),
    };
    assert_eq!(
        aggregate_token_usage_stats(&[record], None, None, 0.0).unwrap_err(),
        "Invalid time value"
    );
}

#[test]
fn missing_counts_sum_to_nan_like_undefined() {
    let total =
        sum_token_usage(&[PartialTokenUsage { input_tokens: Some(1.0), ..Default::default() }]);
    assert_eq!(total.input_tokens, 1.0);
    assert!(total.output_tokens.is_nan());
    assert!(total.turn_count.is_nan());
}

#[test]
fn model_keys_skip_blank_names() {
    assert_eq!(usage_model_key(Some(" gpt "), None), " gpt ");
    assert_eq!(usage_model_key(Some("  "), Some("codex")), "codex (default model)");
    assert_eq!(usage_model_key(None, Some(" ")), "unknown");
}
