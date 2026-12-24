//! Kusto canvas state (type `kusto`): the JSON a Kusto canvas keeps in its
//! content. Parsing tolerates partial or corrupt input by falling back to an
//! empty state and re-applies the row cap.

use super::js;
use crate::transcripts::json::Json;

/// Rows kept in a stored result (`MAX_KUSTO_ROWS`).
pub const MAX_KUSTO_ROWS: usize = 10_000;

const CHART_TYPES: [&str; 5] = ["line", "bar", "scatter", "pie", "stackedArea"];
const RUN_STATUSES: [&str; 4] = ["idle", "loading", "success", "error"];

fn s(value: &str) -> Json {
    Json::Str(value.to_owned())
}

pub fn is_chart_type(name: &str) -> bool {
    CHART_TYPES.contains(&name)
}

fn is_chart_config(value: Option<&Json>) -> bool {
    // Arrays are objects too, but have no `type`.
    value.is_some_and(|v| matches!(js::get(v, "type"), Some(Json::Str(t)) if is_chart_type(t)))
}

/// A blank state, optionally seeded (`seed` is the JSON object, or `Null`).
pub fn create_empty_kusto_state(seed: &Json) -> Json {
    let field = |key: &str| match js::get(seed, key) {
        None | Some(Json::Null) => s(""),
        Some(other) => other.clone(),
    };
    let mut state = Json::Obj(vec![
        ("query".into(), field("query")),
        ("clusterUrl".into(), field("clusterUrl")),
        ("database".into(), field("database")),
        ("columns".into(), Json::Arr(vec![])),
        ("rows".into(), Json::Arr(vec![])),
        ("truncated".into(), Json::Bool(false)),
    ]);
    if let Some(chart) = js::get(seed, "chartConfig").filter(|c| js::truthy(Some(c))) {
        js::set(&mut state, "chartConfig", chart.clone());
    }
    state
}

/// Parse stored content into a validated state. Never fails.
pub fn parse_kusto_state(content: Option<&str>) -> Json {
    let raw = content.filter(|c| !c.is_empty()).and_then(js::parse);
    let obj = match raw {
        Some(v @ (Json::Obj(_) | Json::Arr(_))) => v,
        _ => return create_empty_kusto_state(&Json::Null),
    };
    let text = |key: &str| match js::get(&obj, key) {
        Some(Json::Str(v)) => s(v),
        _ => s(""),
    };
    let columns: Vec<Json> = js::get(&obj, "columns")
        .and_then(Json::as_array)
        .unwrap_or(&[])
        .iter()
        .filter_map(|entry| match js::get(entry, "name") {
            Some(Json::Str(name)) => Some(Json::Obj(vec![
                ("name".into(), s(name)),
                (
                    "type".into(),
                    match js::get(entry, "type") {
                        Some(Json::Str(t)) => s(t),
                        _ => s("string"),
                    },
                ),
            ])),
            _ => None,
        })
        .collect();
    let mut rows: Vec<Json> = js::get(&obj, "rows")
        .and_then(Json::as_array)
        .unwrap_or(&[])
        .iter()
        .filter(|row| matches!(row, Json::Arr(_)))
        .cloned()
        .collect();
    let over_cap = rows.len() > MAX_KUSTO_ROWS;
    rows.truncate(MAX_KUSTO_ROWS);
    let truncated = matches!(js::get(&obj, "truncated"), Some(Json::Bool(true))) || over_cap;
    let mut state = Json::Obj(vec![
        ("query".into(), text("query")),
        ("clusterUrl".into(), text("clusterUrl")),
        ("database".into(), text("database")),
        ("columns".into(), Json::Arr(columns)),
        ("rows".into(), Json::Arr(rows)),
        ("truncated".into(), Json::Bool(truncated)),
    ]);
    if is_chart_config(js::get(&obj, "chartConfig")) {
        js::set(
            &mut state,
            "chartConfig",
            js::get(&obj, "chartConfig").cloned().unwrap_or(Json::Null),
        );
    }
    if let Some(last) = js::get(&obj, "lastRun") {
        if let Some(Json::Str(timestamp)) = js::get(last, "timestamp") {
            let status = match js::get(last, "status") {
                Some(Json::Str(st)) if RUN_STATUSES.contains(&st.as_str()) => s(st),
                _ => s("idle"),
            };
            let mut run =
                Json::Obj(vec![("timestamp".into(), s(timestamp)), ("status".into(), status)]);
            if let Some(Json::Str(error)) = js::get(last, "error") {
                js::set(&mut run, "error", s(error));
            }
            if let Some(Json::Num(count)) = js::get(last, "rowCount") {
                js::set(&mut run, "rowCount", Json::Num(*count));
            }
            js::set(&mut state, "lastRun", run);
        }
    }
    state
}
