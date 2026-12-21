//! TTFT / TPS distributions over raw turn performance events, grouped by one
//! or more dimensions (was forge `ai/turn-performance-stats.ts`).
//!
//! Errored and cancelled turns are left out of every group; a completed turn
//! without a first output adds no TTFT value, one without token usage no
//! output tokens. Every exclusion is counted.

use std::cmp::Ordering;
use std::collections::HashMap;

/// A dimension of the composite group key.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GroupBy {
    Provider,
    Model,
    Workspace,
    Kind,
    TurnIndex,
    Day,
}

impl GroupBy {
    /// Every dimension, in the order the API lists them.
    pub const ALL: [GroupBy; 6] = [
        GroupBy::Provider,
        GroupBy::Model,
        GroupBy::Workspace,
        GroupBy::Kind,
        GroupBy::TurnIndex,
        GroupBy::Day,
    ];

    pub fn name(self) -> &'static str {
        match self {
            GroupBy::Provider => "provider",
            GroupBy::Model => "model",
            GroupBy::Workspace => "workspace",
            GroupBy::Kind => "kind",
            GroupBy::TurnIndex => "turnIndex",
            GroupBy::Day => "day",
        }
    }

    pub fn parse(name: &str) -> Option<GroupBy> {
        GroupBy::ALL.into_iter().find(|dim| dim.name() == name)
    }
}

/// The fields of a turn performance event the aggregation reads.
#[derive(Clone, Debug, Default)]
pub struct PerfEvent {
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
    /// `completed`, `errored` or `cancelled`.
    pub status: String,
}

/// One value of a group key.
#[derive(Clone, Debug, PartialEq)]
pub enum KeyValue {
    Text(String),
    Number(f64),
}

impl KeyValue {
    /// `String(value)`.
    fn js_string(&self) -> String {
        match self {
            KeyValue::Text(text) => text.clone(),
            KeyValue::Number(n) => js_number(*n),
        }
    }
}

/// Distribution stats over one metric; every value `None` when `n` is 0.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Distribution {
    pub p50: Option<f64>,
    pub p90: Option<f64>,
    pub p99: Option<f64>,
    pub mean: Option<f64>,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub n: u32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Group {
    /// One entry per requested dimension, in request order.
    pub key: Vec<(GroupBy, KeyValue)>,
    pub turn_count: u32,
    pub ttft_ms: Distribution,
    pub tps_generation: Distribution,
    pub tps_wall: Distribution,
    pub output_tokens: f64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct TurnPerformanceStats {
    pub groups: Vec<Group>,
    pub group_by: Vec<GroupBy>,
    pub total_events: u32,
    pub non_completed: u32,
    pub no_first_token: u32,
    pub no_token_usage: u32,
}

fn js_number(n: f64) -> String {
    if n.is_nan() {
        "NaN".into()
    } else if n.is_infinite() {
        if n > 0.0 { "Infinity" } else { "-Infinity" }.into()
    } else if n.fract() == 0.0 && n.abs() < 1e21 {
        format!("{}", n as i128)
    } else {
        format!("{n}")
    }
}

/// `Math.round`: halves go toward positive infinity.
fn js_round(value: f64) -> f64 {
    let floor = value.floor();
    if value - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// `Array.prototype.sort((a, b) => a - b)`: a `NaN` difference counts as
/// equal, so a stable sort leaves it where it falls.
fn js_numeric_cmp(a: &f64, b: &f64) -> Ordering {
    let d = a - b;
    if d < 0.0 {
        Ordering::Less
    } else if d > 0.0 {
        Ordering::Greater
    } else {
        Ordering::Equal
    }
}

/// `str.slice(0, n)` in UTF-16 code units.
fn utf16_prefix(text: &str, n: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().take(n).collect();
    String::from_utf16_lossy(&units)
}

/// Nearest-rank percentile over ascending values.
fn percentile(sorted: &[f64], p: f64) -> f64 {
    let rank = (p / 100.0 * sorted.len() as f64).ceil() - 1.0;
    sorted[rank.max(0.0) as usize]
}

fn distribution(values: &[f64]) -> Distribution {
    if values.is_empty() {
        return Distribution::default();
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(js_numeric_cmp);
    let sum = sorted.iter().fold(0.0, |acc, v| acc + v);
    Distribution {
        p50: Some(percentile(&sorted, 50.0)),
        p90: Some(percentile(&sorted, 90.0)),
        p99: Some(percentile(&sorted, 99.0)),
        mean: Some(js_round(sum / sorted.len() as f64 * 1000.0) / 1000.0),
        min: Some(sorted[0]),
        max: Some(sorted[sorted.len() - 1]),
        n: sorted.len() as u32,
    }
}

fn dimension_value(event: &PerfEvent, dim: GroupBy) -> KeyValue {
    let or_unknown =
        |value: &Option<String>| KeyValue::Text(value.clone().unwrap_or_else(|| "unknown".into()));
    match dim {
        GroupBy::Provider => or_unknown(&event.provider),
        GroupBy::Model => or_unknown(&event.model),
        GroupBy::Workspace => or_unknown(&event.workspace_id),
        GroupBy::Kind => or_unknown(&event.kind),
        GroupBy::TurnIndex => KeyValue::Number(event.turn_index),
        GroupBy::Day => KeyValue::Text(utf16_prefix(&event.started_at, 10)),
    }
}

#[derive(Default)]
struct Bucket {
    key: Vec<(GroupBy, KeyValue)>,
    turn_count: u32,
    ttft: Vec<f64>,
    tps_gen: Vec<f64>,
    tps_wall: Vec<f64>,
    output_tokens: f64,
}

/// Groups completed events by `group_by` (`provider` when empty) and
/// summarizes each group. Groups sort by their composite key (values joined
/// with NUL, compared by UTF-16 code units).
pub fn aggregate_turn_performance(
    events: &[PerfEvent],
    group_by: &[GroupBy],
) -> TurnPerformanceStats {
    let group_by: Vec<GroupBy> =
        if group_by.is_empty() { vec![GroupBy::Provider] } else { group_by.to_vec() };
    let mut non_completed = 0;
    let mut no_first_token = 0;
    let mut no_token_usage = 0;
    let mut buckets: Vec<(String, Bucket)> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();

    for event in events {
        if event.status != "completed" {
            non_completed += 1;
            continue;
        }
        // A record's keys are unique: a repeated dimension keeps its first
        // position and its (equal) value.
        let mut key: Vec<(GroupBy, KeyValue)> = Vec::new();
        for &dim in &group_by {
            if !key.iter().any(|(d, _)| *d == dim) {
                key.push((dim, dimension_value(event, dim)));
            }
        }
        let map_key = group_by
            .iter()
            .map(|dim| {
                key.iter().find(|(d, _)| d == dim).map(|(_, v)| v.js_string()).unwrap_or_default()
            })
            .collect::<Vec<_>>()
            .join("\u{0}");

        let slot = *index.entry(map_key.clone()).or_insert_with(|| {
            buckets.push((map_key, Bucket { key, ..Bucket::default() }));
            buckets.len() - 1
        });
        let bucket = &mut buckets[slot].1;
        bucket.turn_count += 1;
        match event.ttft_ms {
            Some(ttft) => bucket.ttft.push(ttft),
            None => no_first_token += 1,
        }
        match event.output_tokens {
            Some(tokens) => bucket.output_tokens += tokens,
            None => no_token_usage += 1,
        }
        if let Some(tps) = event.tps_generation {
            bucket.tps_gen.push(tps);
        }
        if let Some(tps) = event.tps_wall {
            bucket.tps_wall.push(tps);
        }
    }

    buckets.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
    let groups = buckets
        .into_iter()
        .map(|(_, bucket)| Group {
            key: bucket.key,
            turn_count: bucket.turn_count,
            ttft_ms: distribution(&bucket.ttft),
            tps_generation: distribution(&bucket.tps_gen),
            tps_wall: distribution(&bucket.tps_wall),
            output_tokens: bucket.output_tokens,
        })
        .collect();

    TurnPerformanceStats {
        groups,
        group_by,
        total_events: events.len() as u32 - non_completed,
        non_completed,
        no_first_token,
        no_token_usage,
    }
}
