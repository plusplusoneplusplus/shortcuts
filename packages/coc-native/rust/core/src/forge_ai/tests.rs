use super::steering_cuts::{defer_steering_cuts, CutItem, CutOut};
use super::turn_performance::{aggregate_turn_performance, GroupBy, KeyValue, PerfEvent};

fn event(
    provider: Option<&str>,
    status: &str,
    ttft: Option<f64>,
    tokens: Option<f64>,
) -> PerfEvent {
    PerfEvent {
        provider: provider.map(str::to_string),
        started_at: "2026-12-21T10:00:00.000Z".into(),
        status: status.into(),
        ttft_ms: ttft,
        output_tokens: tokens,
        tps_generation: tokens.map(|t| t / 2.0),
        ..PerfEvent::default()
    }
}

#[test]
fn groups_by_provider_by_default_and_counts_exclusions() {
    let events = [
        event(Some("copilot"), "completed", Some(100.0), Some(10.0)),
        event(None, "completed", None, None),
        event(Some("copilot"), "errored", Some(5.0), Some(1.0)),
        event(Some("copilot"), "completed", Some(300.0), Some(20.0)),
    ];
    let stats = aggregate_turn_performance(&events, &[]);
    assert_eq!(stats.group_by, vec![GroupBy::Provider]);
    assert_eq!(
        (stats.total_events, stats.non_completed, stats.no_first_token, stats.no_token_usage),
        (3, 1, 1, 1)
    );
    assert_eq!(stats.groups.len(), 2);
    assert_eq!(stats.groups[0].key, vec![(GroupBy::Provider, KeyValue::Text("copilot".into()))]);
    assert_eq!(stats.groups[0].ttft_ms.p50, Some(100.0));
    assert_eq!(stats.groups[0].ttft_ms.p99, Some(300.0));
    assert_eq!(stats.groups[0].ttft_ms.mean, Some(200.0));
    assert_eq!(stats.groups[0].output_tokens, 30.0);
    assert_eq!(stats.groups[1].key, vec![(GroupBy::Provider, KeyValue::Text("unknown".into()))]);
    assert_eq!(stats.groups[1].ttft_ms.n, 0);
    assert_eq!(stats.groups[1].ttft_ms.mean, None);
}

#[test]
fn repeated_dimension_keeps_one_key_entry() {
    let stats = aggregate_turn_performance(
        &[event(Some("a"), "completed", None, None)],
        &[GroupBy::Day, GroupBy::Day],
    );
    assert_eq!(stats.groups[0].key, vec![(GroupBy::Day, KeyValue::Text("2026-12-21".into()))]);
}

#[test]
fn steering_mid_text_moves_to_paragraph_break() {
    let timeline =
        [CutItem::Content("Hello wor"), CutItem::Steering, CutItem::Content("ld.\n\nNext para")];
    assert_eq!(
        defer_steering_cuts(&timeline),
        vec![
            CutOut::Item(0),
            CutOut::Slice { index: 2, start: 0, end: 5 },
            CutOut::Item(1),
            CutOut::Slice { index: 2, start: 5, end: 14 },
        ]
    );
}

#[test]
fn steering_inside_code_fence_waits_for_its_end() {
    let timeline = [
        CutItem::Content("```\ncode"),
        CutItem::Steering,
        CutItem::Content("\n\nmore"),
        CutItem::Other,
    ];
    assert_eq!(
        defer_steering_cuts(&timeline),
        vec![CutOut::Item(0), CutOut::Item(2), CutOut::Item(1), CutOut::Item(3)]
    );
}

#[test]
fn steering_at_a_boundary_stays() {
    let timeline = [CutItem::Content("Done.\n\n"), CutItem::Steering, CutItem::Content("x")];
    assert_eq!(
        defer_steering_cuts(&timeline),
        vec![CutOut::Item(0), CutOut::Item(1), CutOut::Item(2)]
    );
}
