//! The usage aggregates `server_service` answers, read from the chat database:
//! token usage per day and model over every stored chat (coc's
//! `server/admin/stats-ops.ts` `tokenUsage`, coc-native `aggregateTokenUsageStats`)
//! and turn performance from the `turn_performance` table (`turnPerformance`,
//! `aggregateTurnPerformance`), mapped as coc's `server/rpc/server-service.ts`
//! does (`toTokenUsageResponse`, `toTurnPerformanceResponse`).
//!
//! Both answers hold a `map` field. Node writes a map's entries in its
//! JavaScript object's order (integer-like keys first, ascending, then the rest
//! as they were added), and the generated Rust types keep no order, so these
//! answers are encoded here, piece by piece, in Node's order.
//!
//! A stored start time is read as `new Date(..)` reads what coc writes: an ISO
//! text, a number, or null (the epoch). Any other text is an invalid time,
//! which is an error here as it is in Node (coc never writes one; Node's `Date`
//! may read some such texts).

use std::collections::HashMap;

use bytes::Bytes;
use coc_api::json::{Kind, Value};
use coc_api::v1::{
    DailyTokenUsage, Distribution, ListTokenUsageResponse, ListTurnPerformanceResponse,
    TokenCostBreakdown, TokenUsage, TurnPerformanceGroup,
};
use coc_api::{Message, Name};
use coc_native_core::agent_contract::{
    AgentCostSource, PartialTokenUsage, TokenCostBreakdown as CostBreakdown, TokenUsage as Usage,
};
use coc_native_core::dreams::now_millis;
use coc_native_core::forge_ai::turn_performance::{
    aggregate_turn_performance, Distribution as Spread, GroupBy, KeyValue, PerfEvent,
};
use coc_native_core::repo_groups::values::date_parse;
use coc_native_core::schedules::js_trim;
use coc_native_core::sqlite::process_reads::{get_token_usage_turns, ProcessFilter};
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::get_all_processes_json;
use coc_native_core::store::turn_performance::{query_turns, TurnPerformanceFilter};
use coc_native_core::transcripts::json::{write_js_number, write_js_string};
use coc_native_core::usage_cost::{aggregate_token_usage_stats, usage_model_key, UsageRecord, UsageTurn};
use prost_types::Timestamp;
use serde_json::Value as Json;

use super::{failed, Answer, Code, ConnectError};
use crate::services::Codec;

const TOKEN_USAGE: &str = "reading the token usage";
const TURN_PERFORMANCE: &str = "reading the turn performance";
/// The longest time zone name Node passes on, in UTF-16 units.
const MAX_TIME_ZONE: usize = 64;

// ── Token usage ─────────────────────────────────────────────────────────────

/// `ListTokenUsage`: `days` 0 or less is all time; a zone name longer than 64
/// is UTC, as is an unknown one.
pub fn token_usage(database: &Database, days: i32, time_zone: &str) -> Result<Answered, Answer> {
    let days = (days > 0).then_some(f64::from(days));
    let time_zone = (!time_zone.is_empty() && time_zone.encode_utf16().count() <= MAX_TIME_ZONE)
        .then_some(time_zone);
    let filter = ProcessFilter { exclude_conversation: true, ..ProcessFilter::default() };
    let json = get_all_processes_json(database, &filter, false)
        .map_err(|error| failed(TOKEN_USAGE, error))?;
    let processes: Vec<Json> =
        serde_json::from_str(&json).map_err(|error| failed(TOKEN_USAGE, error))?;
    let process_ids: Vec<String> = processes
        .iter()
        .filter_map(|process| process.get("id").and_then(Json::as_str).map(str::to_owned))
        .collect();
    let turn_rows = get_token_usage_turns(database, Some(&process_ids))
        .map_err(|error| failed("reading stored turn usage", error))?;
    let mut turns_by_process = HashMap::<String, Vec<StoredUsageTurn>>::new();
    for row in turn_rows {
        let Some(process_id) = row.get("process_id").and_then(|value| match value {
            coc_native_core::sqlite::Value::Text(text) => Some(text.clone()),
            _ => None,
        }) else { continue };
        let Some(timestamp) = row.get("timestamp").and_then(|value| match value {
            coc_native_core::sqlite::Value::Text(text) => Some(text.clone()),
            _ => None,
        }) else { continue };
        let Some(usage_json) = row.get("token_usage").and_then(|value| match value {
            coc_native_core::sqlite::Value::Text(text) => Some(text),
            _ => None,
        }) else { continue };
        let usage_json: Json = serde_json::from_str(usage_json)
            .map_err(|error| failed("reading a turn's token usage", error))?;
        if !usage_json.is_object() {
            continue;
        }
        let usage: PartialTokenUsage = serde_json::from_value(usage_json)
            .map_err(|error| failed("reading a turn's token usage", error))?;
        let text = |key: &str| row.get(key).and_then(|value| match value {
            coc_native_core::sqlite::Value::Text(text) => Some(text.clone()),
            _ => None,
        });
        turns_by_process.entry(process_id).or_default().push(StoredUsageTurn {
            timestamp,
            model: text("model"),
            provider: text("provider"),
            usage,
        });
    }
    let mut records = Vec::new();
    for process in &processes {
        let id = process.get("id").and_then(Json::as_str).unwrap_or_default();
        if let Some(record) = record(process, turns_by_process.get(id).map(Vec::as_slice).unwrap_or_default())? {
            records.push(record);
        }
    }
    let stats = aggregate_token_usage_stats(&records, days, time_zone, now_millis() as f64)
        .map_err(|error| failed(TOKEN_USAGE, error))?;
    let mut days = Vec::with_capacity(stats.entries.len());
    for day in stats.entries {
        let mut by_model = Vec::with_capacity(day.by_model.len());
        for (model, usage) in &day.by_model {
            by_model.push((model.clone(), token_usage_message(usage)?));
        }
        days.push(Day { date: day.date, by_model, total: token_usage_message(&day.day_total)? });
    }
    let rest = ListTokenUsageResponse {
        days: Vec::new(),
        models: stats.models,
        generated_at: Some(now()),
        time_zone: stats.time_zone.unwrap_or_default(),
    };
    Ok(Answered::TokenUsage { days, rest })
}

/// A stored chat's usage record, as coc-native's `records` reads it; `None`
/// for a chat without usage.
struct StoredUsageTurn {
    timestamp: String,
    model: Option<String>,
    provider: Option<String>,
    usage: PartialTokenUsage,
}

fn record(process: &Json, stored_turns: &[StoredUsageTurn]) -> Result<Option<UsageRecord>, Answer> {
    let usage = match process.get("cumulativeTokenUsage") {
        Some(Json::Array(_)) => None,
        Some(usage @ Json::Object(_)) => Some(serde_json::from_value(usage.clone())
            .map_err(|error| failed("reading a chat's token usage", error))?),
        _ => None,
    };
    let text = |key: &str| process.get("metadata").and_then(|m| m.get(key)).and_then(Json::as_str);
    if usage.is_none() && stored_turns.is_empty() {
        return Ok(None);
    }
    let turns = stored_turns.iter().map(|turn| {
        let model = turn.model.as_deref().filter(|model| !model.trim().is_empty())
            .or_else(|| text("model"));
        let provider = turn.provider.as_deref().filter(|provider| !provider.trim().is_empty())
            .or_else(|| text("provider"));
        UsageTurn {
            timestamp_ms: date_parse(&turn.timestamp),
            model_key: usage_model_key(model, provider),
            usage: turn.usage.clone(),
        }
    }).collect();
    Ok(Some(UsageRecord {
        id: process.get("id").and_then(Json::as_str).unwrap_or_default().to_owned(),
        start_ms: start_ms(process.get("startTime")),
        model_key: usage_model_key(text("model"), text("provider")),
        usage,
        turns,
    }))
}

/// `new Date(startTime).getTime()` for what the store writes.
fn start_ms(value: Option<&Json>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Json::Null) => 0.0,
        Some(Json::Number(n)) => n.as_f64().map_or(f64::NAN, time_clip),
        Some(Json::String(text)) => date_parse(text),
        Some(_) => f64::NAN,
    }
}

/// ECMAScript `TimeClip`.
fn time_clip(ms: f64) -> f64 {
    if !ms.is_finite() || ms.abs() > 8.64e15 {
        f64::NAN
    } else {
        ms.trunc() + 0.0
    }
}

/// `Math.round`: halves go up.
fn js_round(value: f64) -> f64 {
    let floor = value.floor();
    if value - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// `BigInt(Math.round(value))` as an `int64`; Node throws for anything else.
fn int64(value: f64, what: &str) -> Result<i64, Answer> {
    let rounded = js_round(value);
    // 2^63, the first value out of range.
    let limit = i64::MAX as f64;
    if (-limit..limit).contains(&rounded) {
        Ok(rounded as i64)
    } else {
        Err(failed(what, format!("{value} is not a 64-bit integer")))
    }
}

/// A number written to an `int32` field; protobuf-es refuses any other.
fn int32(value: f64, what: &str) -> Result<i32, Answer> {
    if value.fract() == 0.0 && value >= f64::from(i32::MIN) && value <= f64::from(i32::MAX) {
        Ok(value as i32)
    } else {
        Err(failed(what, format!("{value} is not a 32-bit integer")))
    }
}

/// `toTokenUsageMessage`.
pub(super) fn token_usage_message(usage: &Usage) -> Result<TokenUsage, Answer> {
    let whole = |value: f64| int64(value, TOKEN_USAGE);
    Ok(TokenUsage {
        input_tokens: whole(usage.input_tokens)?,
        output_tokens: whole(usage.output_tokens)?,
        cache_read_tokens: whole(usage.cache_read_tokens)?,
        cache_write_tokens: whole(usage.cache_write_tokens)?,
        total_tokens: whole(usage.total_tokens)?,
        turn_count: int32(usage.turn_count, TOKEN_USAGE)?,
        cost: usage.cost,
        actual_usd_cost: usage.actual_usd_cost,
        estimated_usd_cost: usage.estimated_usd_cost,
        displayed_usd_cost: usage.displayed_usd_cost,
        displayed_usd_cost_source: match usage.displayed_usd_cost_source {
            None => String::new(),
            Some(AgentCostSource::Native) => "native".to_owned(),
            Some(AgentCostSource::Estimated) => "estimated".to_owned(),
            Some(AgentCostSource::Mixed) => "mixed".to_owned(),
        },
        cost_breakdown: usage.cost_breakdown.as_ref().map(|b| TokenCostBreakdown {
            input_usd: b.input_usd,
            cached_input_usd: b.cached_input_usd,
            cache_write_usd: b.cache_write_usd,
            output_usd: b.output_usd,
        }),
        pricing_source: usage.pricing_source.clone().unwrap_or_default(),
        pricing_unavailable: usage.pricing_unavailable == Some(true),
        duration_ms: usage.duration.map(whole).transpose()?,
    })
}

/// The usage in a message of another server (coc's `fromTokenUsageMessage`).
pub(super) fn token_usage_of(message: &TokenUsage) -> Usage {
    Usage {
        input_tokens: message.input_tokens as f64,
        output_tokens: message.output_tokens as f64,
        cache_read_tokens: message.cache_read_tokens as f64,
        cache_write_tokens: message.cache_write_tokens as f64,
        total_tokens: message.total_tokens as f64,
        turn_count: message.turn_count.into(),
        cost: message.cost,
        actual_usd_cost: message.actual_usd_cost,
        estimated_usd_cost: message.estimated_usd_cost,
        displayed_usd_cost: message.displayed_usd_cost,
        displayed_usd_cost_source: match message.displayed_usd_cost_source.as_str() {
            "native" => Some(AgentCostSource::Native),
            "estimated" => Some(AgentCostSource::Estimated),
            "mixed" => Some(AgentCostSource::Mixed),
            _ => None,
        },
        cost_breakdown: message.cost_breakdown.as_ref().map(|b| CostBreakdown {
            input_usd: b.input_usd,
            cached_input_usd: b.cached_input_usd,
            cache_write_usd: b.cache_write_usd,
            output_usd: b.output_usd,
        }),
        pricing_source: Some(message.pricing_source.clone()).filter(|source| !source.is_empty()),
        pricing_unavailable: message.pricing_unavailable.then_some(true),
        duration: None,
        token_limit: None,
        current_tokens: None,
        system_tokens: None,
        tool_definitions_tokens: None,
        conversation_tokens: None,
    }
}

// ── Turn performance ────────────────────────────────────────────────────────

/// What `ListTurnPerformance` asks.
pub struct TurnQuery<'a> {
    pub days: i32,
    pub first_turn_only: bool,
    pub chat_id: &'a str,
}

/// The dimensions asked for, split at commas and trimmed, without repeats;
/// Node's `InvalidArgument` for an unknown one. Checked before any read.
pub fn group_by(asked: &[String]) -> Result<Vec<GroupBy>, Answer> {
    let mut dims: Vec<GroupBy> = Vec::new();
    let names = asked.iter().flat_map(|value| value.split(',')).map(js_trim);
    for name in names.filter(|name| !name.is_empty()) {
        let Some(dim) = GroupBy::parse(name) else {
            let valid: Vec<&str> = GroupBy::ALL.iter().map(|dim| dim.name()).collect();
            let message =
                format!("Invalid groupBy \"{name}\". Valid dimensions: {}", valid.join(", "));
            return Err(ConnectError::new(Code::InvalidArgument, message).into());
        };
        if !dims.contains(&dim) {
            dims.push(dim);
        }
    }
    Ok(dims)
}

pub fn turn_performance(
    database: &Database,
    query: &TurnQuery<'_>,
    dims: &[GroupBy],
) -> Result<Answered, Answer> {
    let days = (query.days > 0).then_some(f64::from(query.days));
    let filter = TurnPerformanceFilter {
        days: days.map(|days| (days, now_millis() as f64)),
        process_id: Some(query.chat_id.to_owned()).filter(|id| !id.is_empty()),
        first_turn_only: query.first_turn_only,
        statuses: Vec::new(),
    };
    let rows =
        query_turns(database, &filter).map_err(|error| failed(TURN_PERFORMANCE, error))?;
    let events: Vec<PerfEvent> = rows
        .into_iter()
        .map(|row| PerfEvent {
            turn_index: row.turn_index,
            workspace_id: row.workspace_id,
            provider: row.provider,
            model: row.model,
            kind: row.kind,
            started_at: row.started_at,
            ttft_ms: row.ttft_ms,
            output_tokens: row.output_tokens,
            tps_generation: row.tps_generation,
            tps_wall: row.tps_wall,
            status: row.status,
        })
        .collect();
    let stats = aggregate_turn_performance(&events, dims);
    let count = |n: u32| int32(f64::from(n), TURN_PERFORMANCE);
    let mut groups = Vec::with_capacity(stats.groups.len());
    for group in stats.groups {
        let mut key = Vec::with_capacity(group.key.len());
        for (dim, value) in group.key {
            let value = match value {
                KeyValue::Text(text) => Kind::Text(text),
                KeyValue::Number(n) if n.is_finite() => Kind::Number(n),
                KeyValue::Number(n) => {
                    return Err(failed(TURN_PERFORMANCE, format!("a turn index of {n}")))
                }
            };
            key.push((dim.name().to_owned(), Value { kind: Some(value) }));
        }
        let rest = TurnPerformanceGroup {
            key: Default::default(),
            turn_count: count(group.turn_count)?,
            ttft_ms: Some(distribution(&group.ttft_ms)?),
            tps_generation: Some(distribution(&group.tps_generation)?),
            tps_wall: Some(distribution(&group.tps_wall)?),
            output_tokens: int64(group.output_tokens, TURN_PERFORMANCE)?,
        };
        groups.push(Group { key, rest });
    }
    let rest = ListTurnPerformanceResponse {
        groups: Vec::new(),
        group_by: stats.group_by.iter().map(|dim| dim.name().to_owned()).collect(),
        days: days.map(|days| days as i32),
        total_events: count(stats.total_events)?,
        excluded_non_completed: count(stats.non_completed)?,
        excluded_no_first_token: count(stats.no_first_token)?,
        excluded_no_token_usage: count(stats.no_token_usage)?,
        generated_at: Some(now()),
    };
    Ok(Answered::TurnPerformance { groups, rest })
}

fn distribution(spread: &Spread) -> Result<Distribution, Answer> {
    Ok(Distribution {
        p50: spread.p50,
        p90: spread.p90,
        p99: spread.p99,
        mean: spread.mean,
        min: spread.min,
        max: spread.max,
        n: int32(f64::from(spread.n), TURN_PERFORMANCE)?,
    })
}

/// `new Date()` as a `Timestamp`: whole milliseconds.
fn now() -> Timestamp {
    let ms = now_millis();
    Timestamp { seconds: ms.div_euclid(1000), nanos: (ms.rem_euclid(1000) * 1_000_000) as i32 }
}

// ── Encoding in Node's order ────────────────────────────────────────────────

pub struct Day {
    date: String,
    by_model: Vec<(String, TokenUsage)>,
    total: TokenUsage,
}

pub struct Group {
    key: Vec<(String, Value)>,
    /// The group without its key.
    rest: TurnPerformanceGroup,
}

/// An answer whose maps keep Node's order.
pub enum Answered {
    /// `rest` is the answer without its days.
    TokenUsage { days: Vec<Day>, rest: ListTokenUsageResponse },
    /// `rest` is the answer without its groups.
    TurnPerformance { groups: Vec<Group>, rest: ListTurnPerformanceResponse },
}

impl Answered {
    pub fn encode(&self, codec: Codec) -> Bytes {
        match codec {
            Codec::Proto => Bytes::from(self.proto()),
            Codec::Json => Bytes::from(self.json()),
        }
    }

    /// The first field of both answers is the list; the rest follow it.
    fn proto(&self) -> Vec<u8> {
        let mut out = Vec::new();
        let (items, rest) = match self {
            Answered::TokenUsage { days, rest } => {
                (days.iter().map(Day::proto).collect::<Vec<_>>(), rest.encode_to_vec())
            }
            Answered::TurnPerformance { groups, rest } => {
                (groups.iter().map(Group::proto).collect(), rest.encode_to_vec())
            }
        };
        for item in items {
            length_delimited(&mut out, 1, &item);
        }
        out.extend(rest);
        out
    }

    fn json(&self) -> String {
        match self {
            Answered::TokenUsage { days, rest } => {
                object(&[list_json("days", days.iter().map(Day::json)), members(&json(rest))])
            }
            Answered::TurnPerformance { groups, rest } => {
                object(&[list_json("groups", groups.iter().map(Group::json)), members(&json(rest))])
            }
        }
    }
}

impl Day {
    /// The fields before and after `by_model`.
    fn parts(&self) -> (DailyTokenUsage, DailyTokenUsage) {
        let date = DailyTokenUsage { date: self.date.clone(), ..Default::default() };
        let total = DailyTokenUsage { total: Some(self.total.clone()), ..Default::default() };
        (date, total)
    }

    fn proto(&self) -> Vec<u8> {
        let (date, total) = self.parts();
        let mut out = date.encode_to_vec();
        for (model, usage) in in_js_order(&self.by_model) {
            map_entry(&mut out, 2, model, &usage.encode_to_vec());
        }
        out.extend(total.encode_to_vec());
        out
    }

    fn json(&self) -> String {
        let (date, total) = self.parts();
        let entries = in_js_order(&self.by_model).map(|(model, usage)| (model, json(usage)));
        object(&[members(&json(&date)), map_json("byModel", entries), members(&json(&total))])
    }
}

impl Group {
    fn proto(&self) -> Vec<u8> {
        let mut out = Vec::new();
        for (dim, value) in in_js_order(&self.key) {
            map_entry(&mut out, 1, dim, &value.encode_to_vec());
        }
        out.extend(self.rest.encode_to_vec());
        out
    }

    fn json(&self) -> String {
        let entries = in_js_order(&self.key).map(|(dim, value)| (dim, value_json(value)));
        object(&[map_json("key", entries), members(&json(&self.rest))])
    }
}

fn json<M: Message + Name>(message: &M) -> String {
    crate::json::encode(message)
}

/// The members of a JSON object's text.
fn members(object: &str) -> String {
    object[1..object.len() - 1].to_owned()
}

/// An object of the non-empty member lists.
fn object(parts: &[String]) -> String {
    let parts: Vec<&str> = parts.iter().map(String::as_str).filter(|p| !p.is_empty()).collect();
    format!("{{{}}}", parts.join(","))
}

/// `"name":[..]`, or nothing for an empty list, as protobuf-es leaves it out.
fn list_json(name: &str, items: impl Iterator<Item = String>) -> String {
    let items: Vec<String> = items.collect();
    if items.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    write_js_string(&mut out, name);
    out.push_str(&format!(":[{}]", items.join(",")));
    out
}

/// `"name":{..}` of the entries, or nothing for an empty map.
fn map_json<'a>(name: &str, entries: impl Iterator<Item = (&'a str, String)>) -> String {
    let mut body = Vec::new();
    for (key, value) in entries {
        let mut entry = String::new();
        write_js_string(&mut entry, key);
        entry.push(':');
        entry.push_str(&value);
        body.push(entry);
    }
    if body.is_empty() {
        return String::new();
    }
    let mut out = String::new();
    write_js_string(&mut out, name);
    out.push_str(&format!(":{{{}}}", body.join(",")));
    out
}

/// A group key's value: a text or a finite number.
fn value_json(value: &Value) -> String {
    let mut out = String::new();
    match &value.kind {
        Some(Kind::Text(text)) => write_js_string(&mut out, text),
        Some(Kind::Number(n)) => write_js_number(&mut out, *n),
        _ => out.push_str("null"),
    }
    out
}

/// The entries in the order a JavaScript object built from them lists its
/// keys: array indexes first, ascending, then the others as they came.
fn in_js_order<V>(entries: &[(String, V)]) -> impl Iterator<Item = (&str, &V)> {
    let mut indexes: Vec<(u32, &str, &V)> = Vec::new();
    let mut others: Vec<(&str, &V)> = Vec::new();
    for (key, value) in entries {
        match array_index(key) {
            Some(index) => indexes.push((index, key, value)),
            None => others.push((key, value)),
        }
    }
    indexes.sort_by_key(|(index, _, _)| *index);
    indexes.into_iter().map(|(_, key, value)| (key, value)).chain(others)
}

/// A canonical array index: `0` to `2^32 - 2`, without leading zeros.
fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    if !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    key.parse::<u32>().ok().filter(|index| *index != u32::MAX)
}

fn varint(out: &mut Vec<u8>, mut value: u64) {
    while value >= 0x80 {
        out.push((value as u8) | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

fn length_delimited(out: &mut Vec<u8>, field: u32, bytes: &[u8]) {
    varint(out, u64::from(field) << 3 | 2);
    varint(out, bytes.len() as u64);
    out.extend_from_slice(bytes);
}

/// A map entry as protobuf-es writes it: the key and the value, even when
/// either is empty.
fn map_entry(out: &mut Vec<u8>, field: u32, key: &str, value: &[u8]) {
    let mut entry = Vec::with_capacity(key.len() + value.len() + 4);
    length_delimited(&mut entry, 1, key.as_bytes());
    length_delimited(&mut entry, 2, value);
    length_delimited(out, field, &entry);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_keys_as_a_javascript_object_does() {
        let entries: Vec<(String, ())> =
            ["b", "10", "a", "2", "01", "4294967295", "4294967294", "-1"]
                .iter()
                .map(|key| ((*key).to_owned(), ()))
                .collect();
        let keys: Vec<&str> = in_js_order(&entries).map(|(key, _)| key).collect();
        assert_eq!(keys, ["2", "10", "4294967294", "b", "a", "01", "4294967295", "-1"]);
    }

    #[test]
    fn reads_start_times_as_new_date_does() {
        assert_eq!(start_ms(Some(&Json::Null)), 0.0);
        assert_eq!(start_ms(Some(&serde_json::json!(1.9))), 1.0);
        let iso = serde_json::json!("2026-01-02T03:04:05.067Z");
        assert_eq!(start_ms(Some(&iso)), 1_767_323_045_067.0);
        assert!(start_ms(Some(&serde_json::json!("soon"))).is_nan());
        assert!(start_ms(Some(&serde_json::json!(9e15))).is_nan());
        assert!(start_ms(Some(&serde_json::json!(true))).is_nan());
    }

    #[test]
    fn rounds_counts_as_node_does() {
        assert_eq!(int64(2.5, "x").unwrap(), 3);
        assert_eq!(int64(-2.5, "x").unwrap(), -2);
        assert!(int64(f64::NAN, "x").is_err());
        assert!(int32(2.5, "x").is_err());
        assert_eq!(int32(7.0, "x").unwrap(), 7);
    }

    #[test]
    fn checks_group_by_before_reading() {
        let asked = |list: &[&str]| {
            let list: Vec<String> = list.iter().map(|s| (*s).to_owned()).collect();
            group_by(&list)
        };
        assert_eq!(asked(&[" model , day", "model", ""]).unwrap(), [GroupBy::Model, GroupBy::Day]);
        assert!(asked(&[]).unwrap().is_empty());
        let Err(Answer::Error(error)) = asked(&["model,nope"]) else { panic!() };
        assert_eq!(error.code, Code::InvalidArgument);
        assert_eq!(
            error.message,
            "Invalid groupBy \"nope\". \
             Valid dimensions: provider, model, workspace, kind, turnIndex, day"
        );
    }
}
