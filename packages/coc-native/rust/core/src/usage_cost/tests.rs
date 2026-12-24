use crate::agent_contract::{AgentCostSource, PartialTokenUsage};
use crate::repo_groups::values::date_parse;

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
fn usage_is_attributed_to_turn_days_and_models_with_a_start_day_residual() {
    let usage = |input, output| PartialTokenUsage {
        input_tokens: Some(input),
        output_tokens: Some(output),
        cache_read_tokens: Some(0.0),
        cache_write_tokens: Some(0.0),
        total_tokens: Some(input + output),
        turn_count: Some(1.0),
        ..Default::default()
    };
    let record = UsageRecord {
        id: "chat".into(),
        start_ms: date_parse("2026-12-11T07:30:00Z"),
        model_key: "gpt-5.5".into(),
        usage: Some(PartialTokenUsage {
            input_tokens: Some(50.0),
            output_tokens: Some(5.0),
            cache_read_tokens: Some(0.0),
            cache_write_tokens: Some(0.0),
            total_tokens: Some(55.0),
            turn_count: Some(4.0),
            ..Default::default()
        }),
        turns: vec![
            UsageTurn {
                timestamp_ms: date_parse("2026-12-11T07:30:00Z"),
                model_key: "gpt-5.5".into(),
                usage: usage(10.0, 1.0),
            },
            UsageTurn {
                timestamp_ms: date_parse("2026-12-11T08:30:00Z"),
                model_key: "claude-sonnet-4.6".into(),
                usage: usage(20.0, 2.0),
            },
            UsageTurn {
                timestamp_ms: date_parse("2026-12-13T07:30:00Z"),
                model_key: "gpt-5.5".into(),
                usage: usage(10.0, 1.0),
            },
        ],
    };

    let stats = aggregate_token_usage_stats(
        std::slice::from_ref(&record),
        None,
        Some("America/Los_Angeles"),
        date_parse("2026-12-24T12:00:00Z"),
    )
    .unwrap();
    assert_eq!(
        stats.entries.iter().map(|day| day.date.as_str()).collect::<Vec<_>>(),
        ["2026-12-12", "2026-12-11", "2026-12-10"]
    );
    assert_eq!(stats.entries[0].by_model[0].0, "gpt-5.5");
    assert_eq!(stats.entries[0].day_total.input_tokens, 10.0);
    assert_eq!(stats.entries[1].by_model[0].0, "claude-sonnet-4.6");
    assert_eq!(stats.entries[1].day_total.input_tokens, 20.0);
    assert_eq!(stats.entries[2].day_total.input_tokens, 20.0);
    assert_eq!(stats.entries.iter().map(|day| day.day_total.input_tokens).sum::<f64>(), 50.0);
    assert_eq!(stats.entries.iter().map(|day| day.day_total.total_tokens).sum::<f64>(), 55.0);
    assert_eq!(stats.entries.iter().map(|day| day.day_total.turn_count).sum::<f64>(), 4.0);

    let project = aggregate_chat_usage(&[record]);
    assert_eq!(
        project
            .by_model
            .iter()
            .map(|(model, usage)| (model.as_str(), usage.input_tokens))
            .collect::<Vec<_>>(),
        [("gpt-5.5", 30.0), ("claude-sonnet-4.6", 20.0)]
    );
    assert_eq!(project.total.input_tokens, 50.0);
    assert_eq!(project.total.turn_count, 4.0);
    assert!(project.by_model.iter().all(|(_, usage)| usage.estimated_usd_cost.unwrap() > 0.0));
    assert_eq!(
        project.total.estimated_usd_cost,
        Some(project.by_model.iter().map(|(_, usage)| usage.estimated_usd_cost.unwrap()).sum())
    );
}

#[test]
fn an_invalid_start_time_fails_the_stats() {
    let record = UsageRecord {
        id: "a".into(),
        start_ms: f64::NAN,
        model_key: "gpt-5.5".into(),
        usage: Some(PartialTokenUsage::default()),
        turns: Vec::new(),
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
