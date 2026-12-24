//! The Kusto tools: `execute_kusto_query` and `execute_kusto_command` answer
//! with the result, `kusto_query` also keeps it as an interactive canvas.
//!
//! Host operations, besides `canvas.get`, `canvas.create` and `canvas.updated`
//! (see `artifacts`):
//! - `kusto.query({ query, clusterUrl, database })`,
//!   `kusto.command({ command, clusterUrl, database })`: the bounded result;
//! - `kusto.runCanvas(id, { query, clusterUrl, database })`: runs the query
//!   and stores its result or error in the canvas: `{ ok: true, canvas,
//!   state }` or `{ ok: false, reason, error? }`. `state.rows` may be cut to
//!   the first [`ROW_SAMPLE`] when `state.lastRun.rowCount` is set.

use super::{artifacts, failure, first_set, is, items, some, trimmed, when, Host, ToolResult};
use crate::canvas::kusto::is_chart_type;
use crate::ralph::json::Js;

/// Result rows echoed back to the model.
pub const ROW_SAMPLE: usize = 50;

/// The three required text arguments, or what is missing.
fn request(args: &Js, statement: &str) -> Result<Js, Js> {
    let mut fields = Vec::new();
    for key in [statement, "clusterUrl", "database"] {
        let value = args.prop(key);
        if trimmed(&value).is_empty() {
            return Err(failure(format!("{key} is required")));
        }
        fields.push((key, value));
    }
    Ok(Js::obj(fields))
}

pub(super) async fn execute(args: &Js, statement: &str, op: &str, host: &impl Host) -> ToolResult {
    let request = match request(args, statement) {
        Ok(request) => request,
        Err(refused) => return Ok(refused),
    };
    Ok(match host.call(op, vec![request]).await {
        Ok(result) => {
            let mut answer = Js::obj(vec![("success", Js::Bool(true))]);
            for (key, value) in result.spread_entries() {
                answer.set(&key, value);
            }
            answer
        }
        Err(err) => failure(err.message),
    })
}

/// A usable chart config from the model's, without anything it made up.
fn chart_config(raw: &Js) -> Js {
    let kind = raw.prop("type");
    if !matches!(&kind, Js::Str(name) if is_chart_type(name)) {
        return Js::Undef;
    }
    let text = |key: &str| match raw.prop(key) {
        value @ Js::Str(_) => value,
        _ => Js::Undef,
    };
    let y = match raw.prop("y") {
        Js::Arr(names) => {
            Js::Arr(names.into_iter().filter(|name| matches!(name, Js::Str(_))).collect())
        }
        _ => Js::Undef,
    };
    Js::obj(vec![("type", kind), ("x", text("x")), ("y", y), ("series", text("series"))])
}

pub(super) async fn query_canvas(args: &Js, host: &impl Host) -> ToolResult {
    let request = match request(args, "query") {
        Ok(request) => request,
        Err(refused) => return Ok(refused),
    };
    let chart = chart_config(&args.prop("chartConfig"));
    let mut id = args.prop("canvasId");
    let created = !id.truthy();
    if created {
        let seed = request.spread(vec![
            ("columns", Js::Arr(vec![])),
            ("rows", Js::Arr(vec![])),
            ("truncated", Js::Bool(false)),
            ("chartConfig", chart.clone()),
        ]);
        let title = args.prop("title");
        let title = match trimmed(&title) {
            "" => "Kusto Query",
            title => title,
        };
        let input = Js::obj(vec![
            ("title", Js::str(title)),
            ("content", Js::Str(seed.to_pretty_json().unwrap_or_default())),
            ("type", Js::str("kusto")),
        ]);
        id = match host.call("canvas.create", vec![input]).await {
            Ok(canvas) => canvas.prop("id"),
            Err(err) => return Ok(failure(err.message)),
        };
    } else {
        let existing = host.call("canvas.get", vec![id.clone()]).await?;
        if !existing.truthy() {
            return Ok(failure(format!("Canvas not found: {}", id.js_string())));
        }
        let kind = existing.prop("type");
        if !is(&kind, "kusto") {
            return Ok(failure(format!(
                "Canvas {} is not a Kusto canvas (type: {})",
                id.js_string(),
                kind.js_string()
            )));
        }
    }

    let outcome = host.call("kusto.runCanvas", vec![id.clone(), request]).await?;
    if !outcome.prop("ok").truthy() {
        let reason = outcome.prop("reason");
        return Ok(if is(&reason, "not-found") {
            failure(format!("Canvas not found: {}", id.js_string()))
        } else if is(&reason, "wrong-type") {
            failure(format!("Canvas {} is not a Kusto canvas", id.js_string()))
        } else {
            Js::obj(vec![("success", Js::Bool(false)), ("error", outcome.prop("error"))])
        });
    }
    let (canvas, state) = (outcome.prop("canvas"), outcome.prop("state"));
    artifacts::announce(&canvas, host).await?;
    let link = Js::Str(format!("canvas://{}", canvas.prop("id").js_string()));
    let last_run = state.prop("lastRun");
    // A failed query is stored too: the canvas is there and shows the error.
    if is(&last_run.prop("status"), "error") {
        return Ok(Js::obj(vec![
            ("success", Js::Bool(false)),
            ("error", first_set(vec![last_run.prop("error"), Js::str("Query failed")])),
            ("canvasId", canvas.prop("id")),
            ("embed", link),
            ("revision", canvas.prop("revision")),
        ]));
    }
    let rows = state.prop("rows");
    let rows = items(&rows);
    let sample: Vec<Js> = rows.iter().take(ROW_SAMPLE).cloned().collect();
    let total = first_set(vec![last_run.prop("rowCount"), Js::Num(rows.len() as f64)]);
    Ok(Js::obj(vec![
        ("success", Js::Bool(true)),
        ("canvasId", canvas.prop("id")),
        ("revision", canvas.prop("revision")),
        ("embed", link),
        ("columns", state.prop("columns")),
        ("rowCount", total),
        ("truncated", state.prop("truncated")),
        ("rowSampleCount", Js::Num(sample.len() as f64)),
        ("rows", Js::Arr(sample)),
        ("chartConfig", when(chart.truthy(), some(chart))),
        ("created", Js::Bool(created)),
    ]))
}
