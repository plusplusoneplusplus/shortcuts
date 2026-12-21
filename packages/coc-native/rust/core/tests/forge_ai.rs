//! Replays `fixtures/forge_ai/golden.json` (what forge's TypeScript turn
//! performance aggregation and steering cuts answered) against `forge_ai`.

use coc_native_core::forge_ai::steering_cuts::{defer_steering_cuts, CutItem, CutOut};
use coc_native_core::forge_ai::turn_performance::{
    aggregate_turn_performance, Distribution, GroupBy, KeyValue, PerfEvent,
};
use coc_native_core::transcripts::json::Json;
use serde_json::{json, Map, Value};

fn golden() -> Value {
    serde_json::from_str(include_str!("fixtures/forge_ai/golden.json")).unwrap()
}

/// Numbers as `f64`, so `2` and `2.0` compare equal.
fn norm(v: &Value) -> Value {
    match v {
        Value::Number(n) => json!(n.as_f64().unwrap()),
        Value::Array(a) => Value::Array(a.iter().map(norm).collect()),
        Value::Object(o) => Value::Object(o.iter().map(|(k, v)| (k.clone(), norm(v))).collect()),
        other => other.clone(),
    }
}

fn text(v: &Value) -> Option<String> {
    v.as_str().map(str::to_string)
}

fn event(v: &Value) -> PerfEvent {
    PerfEvent {
        turn_index: v["turnIndex"].as_f64().unwrap(),
        workspace_id: text(&v["workspaceId"]),
        provider: text(&v["provider"]),
        model: text(&v["model"]),
        kind: text(&v["kind"]),
        started_at: v["startedAt"].as_str().unwrap().to_string(),
        ttft_ms: v["ttftMs"].as_f64(),
        output_tokens: v["outputTokens"].as_f64(),
        tps_generation: v["tpsGeneration"].as_f64(),
        tps_wall: v["tpsWall"].as_f64(),
        status: v["status"].as_str().unwrap().to_string(),
    }
}

fn dist(d: &Distribution) -> Value {
    json!({ "p50": d.p50, "p90": d.p90, "p99": d.p99, "mean": d.mean, "min": d.min, "max": d.max, "n": d.n })
}

#[test]
fn group_by_values_match() {
    let g = golden();
    let names: Vec<&str> = GroupBy::ALL.iter().map(|d| d.name()).collect();
    assert_eq!(json!(names), g["groupByValues"]);
}

#[test]
fn aggregation_matches_typescript() {
    let g = golden();
    let ordered = Json::parse(include_str!("fixtures/forge_ai/golden.json")).unwrap();
    let Some(Json::Arr(ordered_cases)) = ordered.get("perf") else { panic!("perf") };
    let events: Vec<PerfEvent> = g["events"].as_array().unwrap().iter().map(event).collect();
    for (case, ordered_case) in g["perf"].as_array().unwrap().iter().zip(ordered_cases) {
        let count = case["count"].as_u64().unwrap() as usize;
        let subset: Vec<PerfEvent> = if count == 1 {
            events[..1].to_vec()
        } else if count == 0 {
            vec![]
        } else if count == events.len() {
            events.clone()
        } else {
            events.iter().filter(|e| e.status != "completed").cloned().collect()
        };
        assert_eq!(subset.len(), count);
        let group_by: Vec<GroupBy> = case["groupBy"]
            .as_array()
            .map(|dims| dims.iter().map(|d| GroupBy::parse(d.as_str().unwrap()).unwrap()).collect())
            .unwrap_or_default();
        let stats = aggregate_turn_performance(&subset, &group_by);
        let groups: Vec<Value> = stats
            .groups
            .iter()
            .map(|group| {
                let mut key = Map::new();
                for (dim, value) in &group.key {
                    key.insert(
                        dim.name().into(),
                        match value {
                            KeyValue::Text(t) => json!(t),
                            KeyValue::Number(n) => json!(n),
                        },
                    );
                }
                json!({
                    "key": key,
                    "turnCount": group.turn_count,
                    "ttftMs": dist(&group.ttft_ms),
                    "tpsGeneration": dist(&group.tps_generation),
                    "tpsWall": dist(&group.tps_wall),
                    "outputTokens": group.output_tokens,
                })
            })
            .collect();
        let actual = json!({
            "groups": groups,
            "groupBy": stats.group_by.iter().map(|d| d.name()).collect::<Vec<_>>(),
            "days": 7,
            "totalEvents": stats.total_events,
            "excludedEvents": {
                "nonCompleted": stats.non_completed,
                "noFirstToken": stats.no_first_token,
                "noTokenUsage": stats.no_token_usage,
            },
        });
        assert_eq!(
            norm(&actual),
            norm(&case["result"]),
            "groupBy {} count {count}",
            case["groupBy"]
        );

        // Key order within each group's key record.
        let Some(Json::Obj(result)) = ordered_case.get("result") else { panic!("result") };
        let Some((_, Json::Arr(ordered_groups))) = result.iter().find(|(k, _)| k == "groups")
        else {
            panic!("groups")
        };
        for (group, ordered_group) in stats.groups.iter().zip(ordered_groups) {
            let Some(Json::Obj(key)) = ordered_group.get("key") else { panic!("key") };
            let expected: Vec<&str> = key.iter().map(|(k, _)| k.as_str()).collect();
            let actual: Vec<&str> = group.key.iter().map(|(d, _)| d.name()).collect();
            assert_eq!(actual, expected);
        }
    }
}

fn slice16(text: &str, start: usize, end: usize) -> String {
    let units: Vec<u16> = text.encode_utf16().collect();
    String::from_utf16(&units[start..end]).unwrap()
}

#[test]
fn steering_cuts_match_typescript() {
    let g = golden();
    for case in g["cuts"].as_array().unwrap() {
        let timeline = case["timeline"].as_array().unwrap();
        let items: Vec<CutItem<'_>> = timeline
            .iter()
            .map(|item| match item["type"].as_str().unwrap() {
                "steering" => CutItem::Steering,
                "content" => CutItem::Content(item["content"].as_str().unwrap_or("")),
                _ => CutItem::Other,
            })
            .collect();
        let actual: Vec<Value> = defer_steering_cuts(&items)
            .into_iter()
            .map(|out| match out {
                CutOut::Item(i) => json!({ "from": i, "content": null }),
                CutOut::Slice { index, start, end } => {
                    let content = timeline[index]["content"].as_str().unwrap_or("");
                    json!({ "from": index, "content": slice16(content, start, end) })
                }
            })
            .collect();
        assert_eq!(norm(&json!(actual)), norm(&case["out"]), "timeline {}", json!(timeline));
    }
}
