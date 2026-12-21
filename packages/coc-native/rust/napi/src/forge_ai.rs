//! N-API binding for forge's pure AI helpers (`core::forge_ai`): turn
//! performance aggregation and steering cut placement. `src/forge-ai.ts`
//! wraps it.

use coc_native_core::forge_ai::steering_cuts::{self, CutItem, CutOut};
use coc_native_core::forge_ai::turn_performance::{
    self, Distribution, GroupBy, KeyValue, PerfEvent,
};
use napi_derive::napi;

/// The fields of a turn performance event the aggregation reads.
#[napi(object)]
pub struct TurnPerformanceEventInput {
    pub turn_index: f64,
    pub workspace_id: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub kind: Option<String>,
    pub started_at: String,
    pub ttft_ms: Option<f64>,
    pub output_tokens: Option<f64>,
    pub tps_generation: Option<f64>,
    pub tps_wall: Option<f64>,
    pub status: String,
}

/// One metric's distribution; values absent when `n` is 0.
#[napi(object)]
pub struct TurnPerformanceDistributionOutput {
    pub p50: Option<f64>,
    pub p90: Option<f64>,
    pub p99: Option<f64>,
    pub mean: Option<f64>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub n: u32,
}

/// One entry of a group key: `text` or `number`.
#[napi(object)]
pub struct TurnPerformanceKeyEntry {
    pub dimension: String,
    pub text: Option<String>,
    pub number: Option<f64>,
}

#[napi(object)]
pub struct TurnPerformanceGroupOutput {
    pub key: Vec<TurnPerformanceKeyEntry>,
    pub turn_count: u32,
    pub ttft_ms: TurnPerformanceDistributionOutput,
    pub tps_generation: TurnPerformanceDistributionOutput,
    pub tps_wall: TurnPerformanceDistributionOutput,
    pub output_tokens: f64,
}

#[napi(object)]
pub struct TurnPerformanceTotals {
    pub groups: Vec<TurnPerformanceGroupOutput>,
    pub group_by: Vec<String>,
    pub total_events: u32,
    pub non_completed: u32,
    pub no_first_token: u32,
    pub no_token_usage: u32,
}

fn distribution(d: Distribution) -> TurnPerformanceDistributionOutput {
    TurnPerformanceDistributionOutput {
        p50: d.p50,
        p90: d.p90,
        p99: d.p99,
        mean: d.mean,
        min: d.min,
        max: d.max,
        n: d.n,
    }
}

/// Every turn performance group-by dimension, in API order.
#[napi]
pub fn turn_performance_group_by_values() -> Vec<String> {
    GroupBy::ALL.iter().map(|d| d.name().to_string()).collect()
}

/// Completed events grouped by `groupBy` (`provider` when empty) with TTFT
/// and TPS distributions per group. Throws for an unknown dimension.
#[napi]
pub fn aggregate_turn_performance(
    events: Vec<TurnPerformanceEventInput>,
    group_by: Vec<String>,
) -> napi::Result<TurnPerformanceTotals> {
    let dims = group_by
        .iter()
        .map(|name| {
            GroupBy::parse(name)
                .ok_or_else(|| napi::Error::from_reason(format!("Invalid groupBy \"{name}\"")))
        })
        .collect::<napi::Result<Vec<_>>>()?;
    let events: Vec<PerfEvent> = events
        .into_iter()
        .map(|e| PerfEvent {
            turn_index: e.turn_index,
            workspace_id: e.workspace_id,
            provider: e.provider,
            model: e.model,
            kind: e.kind,
            started_at: e.started_at,
            ttft_ms: e.ttft_ms,
            output_tokens: e.output_tokens,
            tps_generation: e.tps_generation,
            tps_wall: e.tps_wall,
            status: e.status,
        })
        .collect();
    let stats = turn_performance::aggregate_turn_performance(&events, &dims);
    Ok(TurnPerformanceTotals {
        groups: stats
            .groups
            .into_iter()
            .map(|g| TurnPerformanceGroupOutput {
                key: g
                    .key
                    .into_iter()
                    .map(|(dim, value)| match value {
                        KeyValue::Text(text) => TurnPerformanceKeyEntry {
                            dimension: dim.name().into(),
                            text: Some(text),
                            number: None,
                        },
                        KeyValue::Number(n) => TurnPerformanceKeyEntry {
                            dimension: dim.name().into(),
                            text: None,
                            number: Some(n),
                        },
                    })
                    .collect(),
                turn_count: g.turn_count,
                ttft_ms: distribution(g.ttft_ms),
                tps_generation: distribution(g.tps_generation),
                tps_wall: distribution(g.tps_wall),
                output_tokens: g.output_tokens,
            })
            .collect(),
        group_by: stats.group_by.iter().map(|d| d.name().to_string()).collect(),
        total_events: stats.total_events,
        non_completed: stats.non_completed,
        no_first_token: stats.no_first_token,
        no_token_usage: stats.no_token_usage,
    })
}

/// A timeline item as cutting sees it: `kind` is `steering`, `content` or
/// `other`; `content` is a content item's text.
#[napi(object)]
pub struct SteeringCutInput {
    pub kind: String,
    pub content: Option<String>,
}

/// One result item: input item `index`, or a copy of that content item
/// holding `content.slice(start, end)` when `start` is set.
#[napi(object)]
pub struct SteeringCutOutput {
    pub index: u32,
    pub start: Option<u32>,
    pub end: Option<u32>,
}

/// Where each item of a reply's timeline goes once mid-text steering markers
/// move to the end of the text they interrupted.
#[napi]
pub fn plan_steering_cuts(items: Vec<SteeringCutInput>) -> Vec<SteeringCutOutput> {
    let cut_items: Vec<CutItem<'_>> = items
        .iter()
        .map(|item| match item.kind.as_str() {
            "steering" => CutItem::Steering,
            "content" => CutItem::Content(item.content.as_deref().unwrap_or("")),
            _ => CutItem::Other,
        })
        .collect();
    steering_cuts::defer_steering_cuts(&cut_items)
        .into_iter()
        .map(|out| match out {
            CutOut::Item(index) => {
                SteeringCutOutput { index: index as u32, start: None, end: None }
            }
            CutOut::Slice { index, start, end } => SteeringCutOutput {
                index: index as u32,
                start: Some(start as u32),
                end: Some(end as u32),
            },
        })
        .collect()
}
