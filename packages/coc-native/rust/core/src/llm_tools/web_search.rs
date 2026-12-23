//! `tavily_web_search`: a question answered from the live web.
//!
//! Host operations:
//! - `tavily.apiKey()`: the configured key, or nothing;
//! - `tavily.search(body)`: posts the request: `{ ok, status, payload? }`,
//!   where a refusal's `payload` is absent if it was not JSON. Raises an
//!   `AbortError` after `ctx.timeoutMs`.

use super::{error_result, first_set, is, items, trimmed, when, Host, ToolResult};
use crate::ralph::json::Js;

const DEFAULT_MAX_RESULTS: f64 = 5.0;
const MAX_RESULTS: f64 = 20.0;

pub(super) async fn search(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    if trimmed(&args.prop("query")).is_empty() {
        return Ok(error_result("query must be a non-empty string"));
    }
    let key = host.call("tavily.apiKey", vec![]).await?;
    if !key.truthy() {
        return Ok(error_result(
            "Tavily API key not configured. Set it in Admin → Accounts (Tavily Web Search).",
        ));
    }
    Ok(match host.call("tavily.search", vec![request(args, key)]).await {
        Ok(response) if response.prop("ok").truthy() => found(args, &response.prop("payload")),
        Ok(response) => refused(&response),
        Err(err) if err.name.as_deref() == Some("AbortError") => error_result(format!(
            "Tavily request timed out after {}ms",
            ctx.prop("timeoutMs").js_string()
        )),
        Err(err) if err.message.is_empty() => error_result("Tavily request error"),
        Err(err) => error_result(format!("Tavily request error: {}", err.message)),
    })
}

fn request(args: &Js, key: Js) -> Js {
    let given = |name: &str, default: Js| first_set(vec![args.prop(name), default]);
    let topic = given("topic", Js::str("general"));
    let max_results = match args.prop("maxResults") {
        Js::Num(count) if count.is_finite() => count.floor().clamp(1.0, MAX_RESULTS),
        _ => DEFAULT_MAX_RESULTS,
    };
    let domains = |name: &str| {
        let list = args.prop(name);
        when(!items(&list).is_empty(), list)
    };
    let days = args.prop("days");
    Js::obj(vec![
        ("api_key", key),
        ("query", args.prop("query")),
        ("search_depth", given("searchDepth", Js::str("basic"))),
        ("days", when(is(&topic, "news") && matches!(days, Js::Num(_)), days)),
        ("topic", topic),
        ("max_results", Js::Num(max_results)),
        ("include_answer", given("includeAnswer", Js::Bool(true))),
        ("include_raw_content", given("includeRawContent", Js::Bool(false))),
        ("include_domains", domains("includeDomains")),
        ("exclude_domains", domains("excludeDomains")),
    ])
}

fn text(value: Js) -> Js {
    when(matches!(value, Js::Str(_)), value)
}

fn found(args: &Js, payload: &Js) -> Js {
    let raw = args.prop("includeRawContent").truthy();
    let results: Vec<Js> = items(&payload.prop("results"))
        .iter()
        .map(|result| {
            let text_or_empty = |key: &str| first_set(vec![text(result.prop(key)), Js::str("")]);
            let score = match result.prop("score") {
                score @ Js::Num(_) => score,
                _ => Js::Num(0.0),
            };
            Js::obj(vec![
                ("title", text_or_empty("title")),
                ("url", text_or_empty("url")),
                ("snippet", text_or_empty("content")),
                ("score", score),
                ("publishedDate", text(result.prop("published_date"))),
                ("rawContent", when(raw, text(result.prop("raw_content")))),
            ])
        })
        .collect();
    Js::obj(vec![
        ("query", args.prop("query")),
        ("answer", text(payload.prop("answer"))),
        ("totalResults", Js::Num(results.len() as f64)),
        ("results", Js::Arr(results)),
    ])
}

fn refused(response: &Js) -> Js {
    let (status, payload) = (response.prop("status"), response.prop("payload"));
    let detail =
        first_set(["error", "detail", "message"].iter().map(|key| payload.prop(key)).collect());
    let message = match detail {
        detail @ Js::Str(_) => detail,
        _ => Js::Str(format!("Tavily request failed with status {}", status.js_string())),
    };
    Js::obj(vec![("error", message), ("status", status)])
}
