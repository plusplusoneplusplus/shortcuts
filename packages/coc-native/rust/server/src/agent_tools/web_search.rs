//! What `tavily_web_search` needs of the server: the key of `providers.json`
//! and the request itself. The key stays in this process.

use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

use coc_native_core::llm_tools::{ToolError, ToolResult};
use coc_native_core::ralph::json::Js;
use reqwest::header::CONTENT_TYPE;

/// The key as it is saved now; nothing without a readable file.
pub(super) async fn api_key(data_dir: &Path) -> Js {
    let file = tokio::fs::read_to_string(data_dir.join("providers.json")).await.ok();
    let file = file.and_then(|text| Js::parse(&text)).unwrap_or(Js::Undef);
    file.prop("providers").prop("tavily").prop("apiKey")
}

/// Posts `body` as the tool's `context` says (`baseUrl`, `timeoutMs`).
pub(super) async fn search(context: &Js, body: &Js) -> ToolResult {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    let client = CLIENT
        .get_or_init(|| reqwest::Client::builder().build().map_err(|error| error.to_string()));
    let client = client.as_ref().map_err(ToolError::new)?;
    let base = context.prop("baseUrl").js_string();
    let limit = Duration::from_millis(context.prop("timeoutMs").to_number() as u64);
    let request = client
        .post(format!("{}/search", base.trim_end_matches('/')))
        .header(CONTENT_TYPE, "application/json")
        .timeout(limit)
        .body(body.to_json());
    let failed = |error: reqwest::Error| match error.is_timeout() {
        true => ToolError { name: Some("AbortError".to_owned()), ..ToolError::new("timed out") },
        false => ToolError::new("fetch failed"),
    };
    let response = request.send().await.map_err(failed)?;
    let status = response.status();
    let payload = Js::parse(&response.text().await.map_err(failed)?);
    if status.is_success() && payload.is_none() {
        return Err(ToolError::new("the answer is not JSON"));
    }
    Ok(Js::obj(vec![
        ("ok", Js::Bool(status.is_success())),
        ("status", Js::Num(status.as_u16().into())),
        ("payload", payload.unwrap_or(Js::Undef)),
    ]))
}
