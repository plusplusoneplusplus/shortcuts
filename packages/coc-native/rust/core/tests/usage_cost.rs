//! Replays `fixtures/usage_cost/golden.json` (what forge's TypeScript usage
//! cost code answered) against `usage_cost`.

use coc_native_core::agent_contract::{PartialTokenUsage, TokenUsage};
use coc_native_core::transcripts::json::Json;
use coc_native_core::usage_cost::{
    aggregate_chat_usage, aggregate_token_usage_stats, conversation_cost_estimate,
    copilot_model_pricing, copilot_pricing_source, copilot_pricing_table,
    estimate_copilot_token_cost, normalize_copilot_model_id, resolve_displayed_usd_cost,
    sum_token_usage, usage_model_key, CostTurn, UsageCounts, UsageRecord,
};
use serde_json::{json, Map, Value};

/// Key order of `golden.json` objects (`serde_json::Value` sorts keys).
fn ordered() -> Json {
    Json::parse(include_str!("fixtures/usage_cost/golden.json")).unwrap()
}

fn keys(v: Option<&Json>) -> Vec<String> {
    match v {
        Some(Json::Obj(entries)) => entries.iter().map(|(k, _)| k.clone()).collect(),
        _ => panic!("not an object"),
    }
}

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/usage_cost/golden.json")).unwrap()
}

/// Numbers as `f64`, so `2` and `2.0` compare equal (JSON has one number type).
fn norm(v: &Value) -> Value {
    match v {
        Value::Number(n) => json!(n.as_f64().unwrap()),
        Value::Array(a) => Value::Array(a.iter().map(norm).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, v)| (k.clone(), norm(v))).collect()),
        other => other.clone(),
    }
}

macro_rules! same {
    ($a:expr, $b:expr $(, $($msg:tt)+)?) => {
        assert_eq!(norm(&$a), norm(&$b) $(, $($msg)+)?)
    };
}

fn num(v: &Value, key: &str) -> f64 {
    v[key].as_f64().unwrap_or(0.0)
}

fn usage_json(usage: &TokenUsage) -> Value {
    serde_json::to_value(usage).unwrap()
}

fn by_model_json(rows: &[(String, TokenUsage)]) -> Value {
    let mut map = Map::new();
    for (model, usage) in rows {
        map.insert(model.clone(), usage_json(usage));
    }
    Value::Object(map)
}

fn partial(v: &Value) -> PartialTokenUsage {
    serde_json::from_value(v.clone()).unwrap()
}

#[test]
fn pricing_table_matches() {
    let g = golden();
    assert_eq!(copilot_pricing_source(), g["pricingSource"].as_str().unwrap());
    same!(serde_json::to_value(copilot_pricing_table()).unwrap(), g["table"]);
    let mut ids: Vec<&str> = copilot_pricing_table().iter().map(|p| p.model_id.as_str()).collect();
    ids.sort_unstable();
    ids.dedup();
    assert_eq!(ids.len(), copilot_pricing_table().len(), "model ids are unique");
}

#[test]
fn model_ids_match() {
    for case in golden()["modelIds"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        assert_eq!(
            normalize_copilot_model_id(name),
            case["normalized"].as_str().unwrap(),
            "{name}"
        );
        let priced = copilot_model_pricing(name).map(|p| p.model_id.as_str());
        assert_eq!(priced, case["priced"].as_str(), "{name}");
    }
}

#[test]
fn costs_match() {
    for case in golden()["costs"].as_array().unwrap() {
        let model = case["model"].as_str().unwrap();
        let u = &case["usage"];
        let cost = estimate_copilot_token_cost(
            model,
            UsageCounts {
                input_tokens: num(u, "inputTokens"),
                output_tokens: num(u, "outputTokens"),
                cache_read_tokens: num(u, "cacheReadTokens"),
                cache_write_tokens: num(u, "cacheWriteTokens"),
            },
        );
        let actual = cost.map(|c| {
            json!({
                "inputUsd": c.input_usd, "cachedInputUsd": c.cached_input_usd,
                "cacheWriteUsd": c.cache_write_usd, "outputUsd": c.output_usd,
                "totalUsd": c.total_usd, "pricingSource": c.pricing_source,
            })
        });
        same!(actual.unwrap_or(Value::Null), case["cost"], "{model} {u}");
    }
}

#[test]
fn displayed_costs_match() {
    for case in golden()["displayed"].as_array().unwrap() {
        let input = &case["input"];
        let displayed = resolve_displayed_usd_cost(
            input["actualUsdCost"].as_f64(),
            input["estimatedUsdCost"].as_f64(),
        );
        let actual = displayed.map(|d| json!({ "usd": d.usd, "source": d.source }));
        same!(actual.unwrap_or(Value::Null), case["displayed"], "{input}");
    }
}

#[test]
fn conversations_match() {
    for case in golden()["conversations"].as_array().unwrap() {
        let turns: Vec<CostTurn> = case["turns"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| CostTurn {
                role: t["role"].as_str().unwrap().to_owned(),
                model: t["model"].as_str().map(str::to_owned),
                token_usage: t
                    .get("tokenUsage")
                    .map(|u| serde_json::from_value(u.clone()).unwrap()),
            })
            .collect();
        let estimate = conversation_cost_estimate(&turns, case["defaultModel"].as_str());
        let actual = estimate.map(|e| {
            let mut v = json!({
                "estimatedUsdCost": e.estimated_usd_cost,
                "costBreakdown": e.cost_breakdown,
                "unpricedTurnCount": e.unpriced_turn_count,
                "pricingUnavailable": e.pricing_unavailable,
            });
            let o = v.as_object_mut().unwrap();
            if let Some(x) = e.actual_usd_cost {
                o.insert("actualUsdCost".into(), json!(x));
            }
            if let Some(x) = e.displayed_usd_cost {
                o.insert("displayedUsdCost".into(), json!(x));
            }
            if let Some(x) = e.displayed_usd_cost_source {
                o.insert("displayedUsdCostSource".into(), json!(x));
            }
            if let Some(x) = e.pricing_source {
                o.insert("pricingSource".into(), json!(x));
            }
            v
        });
        same!(actual.unwrap_or(Value::Null), case["estimate"], "{}", case["turns"]);
    }
}

fn records(stats: &Value) -> Vec<UsageRecord> {
    stats["processes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| UsageRecord {
            id: p["id"].as_str().unwrap().to_owned(),
            start_ms: jiff::Timestamp::strptime(
                "%Y-%m-%dT%H:%M:%S%.fZ",
                p["startTime"].as_str().unwrap(),
            )
            .map(|t| t.as_millisecond() as f64)
            .unwrap_or_else(|_| {
                p["startTime"]
                    .as_str()
                    .unwrap()
                    .parse::<jiff::Timestamp>()
                    .unwrap()
                    .as_millisecond() as f64
            }),
            model_key: usage_model_key(
                p["metadata"]["model"].as_str(),
                p["metadata"]["provider"].as_str(),
            ),
            usage: Some(partial(&p["cumulativeTokenUsage"])),
            turns: Vec::new(),
        })
        .collect()
}

#[test]
fn usage_stats_match() {
    let g = golden();
    let stats = &g["stats"];
    let records = records(stats);
    let now = stats["now"].as_f64().unwrap();
    let ordered = ordered();
    let ordered_stats = ordered.get("stats").unwrap();
    let ordered_cases = ordered_stats.get("cases").and_then(Json::as_array).unwrap();
    for (case_index, case) in stats["cases"].as_array().unwrap().iter().enumerate() {
        let options = &case["options"];
        let result = aggregate_token_usage_stats(
            &records,
            options["days"].as_f64(),
            options["timeZone"].as_str(),
            now,
        )
        .unwrap();
        let entries: Vec<Value> = result
            .entries
            .iter()
            .map(|e| json!({ "date": e.date, "byModel": by_model_json(&e.by_model), "dayTotal": usage_json(&e.day_total) }))
            .collect();
        let mut actual = json!({ "entries": entries, "models": result.models, "totalDays": result.entries.len() });
        if let Some(tz) = result.time_zone {
            actual["timeZone"] = json!(tz);
        }
        same!(actual, case["result"], "{options}");
        // Key order inside each day follows first sight, like the Map.
        let ordered_case = &ordered_cases[case_index];
        let ordered_entries = ordered_case
            .get("result")
            .and_then(|r| r.get("entries"))
            .and_then(Json::as_array)
            .unwrap();
        for (entry, golden_entry) in result.entries.iter().zip(ordered_entries) {
            let got: Vec<String> = entry.by_model.iter().map(|(m, _)| m.clone()).collect();
            assert_eq!(got, keys(golden_entry.get("byModel")));
        }
    }

    let chats = aggregate_chat_usage(&records);
    let actual = json!({
        "total": usage_json(&chats.total),
        "byModel": by_model_json(&chats.by_model),
        "chats": chats.chats.iter().map(|c| json!({ "id": c.id, "model": c.model, "usage": usage_json(&c.usage) })).collect::<Vec<_>>(),
    });
    same!(actual, stats["chats"]);
    let got: Vec<String> = chats.by_model.iter().map(|(m, _)| m.clone()).collect();
    assert_eq!(got, keys(ordered_stats.get("chats").and_then(|c| c.get("byModel"))));

    let all: Vec<PartialTokenUsage> = records.iter().filter_map(|r| r.usage.clone()).collect();
    same!(usage_json(&sum_token_usage(&all)), stats["sum"]);
    same!(usage_json(&sum_token_usage(&[])), stats["sumEmpty"]);
}
