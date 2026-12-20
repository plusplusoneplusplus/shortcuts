use coc_native_core::shared_git::pull_requests as core;
use napi::{Error, Result, Status};
use napi_derive::napi;
use serde_json::Value;

#[napi(object)]
// Input schema for generated contracts; runtime values use the tagged transport.
#[allow(dead_code)]
pub struct ToolCallLike {
    pub id: String,
    pub tool_name: Option<String>,
    pub name: Option<String>,
    #[napi(ts_type = "unknown")]
    pub args: Option<Value>,
    #[napi(ts_type = "unknown")]
    pub result: Option<Value>,
    pub status: Option<String>,
}

#[napi(object)]
pub struct PullRequestDetectionOptions {
    pub remote_url: Option<napi::bindgen_prelude::Either<String, napi::bindgen_prelude::Null>>,
}

/// Browser/server PR objects accepted by created-time ordering. JavaScript
/// Date/Number primitives project these into the native ordering facts.
#[napi(object)]
#[allow(dead_code)]
pub struct PullRequestSortable {
    #[napi(ts_type = "string | Date | null")]
    pub created_at: Option<Value>,
    pub number: Option<f64>,
    #[napi(ts_type = "number | string")]
    pub id: Option<Value>,
}

#[napi]
pub fn compare_pull_requests_by_created_desc(
    a: core::PullRequestSortFacts,
    b: core::PullRequestSortFacts,
) -> f64 {
    core::compare_created_desc(&a, &b)
}

#[napi]
pub fn sort_pull_requests_by_created_desc(prs: Vec<core::PullRequestSortFacts>) -> Vec<u32> {
    core::sort_created_desc(&prs)
}

/// Parse a supported PR web URL. Invalid identities return null.
#[napi]
pub fn parse_pull_request_url(input: String) -> Option<core::PrIdentity> {
    core::parse_url(&input)
}

/// Positive creation evidence only; at most one PR per tool call.
#[napi]
pub fn detect_pull_requests_in_tool_group(
    calls_json: String,
    options: Option<PullRequestDetectionOptions>,
) -> Result<Vec<core::DetectedPullRequest>> {
    let remote = options.and_then(|options| match options.remote_url {
        Some(napi::bindgen_prelude::Either::A(remote)) => Some(remote),
        _ => None,
    });
    let mut calls: Vec<Value> = serde_json::from_str(&calls_json)
        .map_err(|error| Error::new(Status::InvalidArg, format!("Invalid tool calls: {error}")))?;
    for call in &mut calls {
        core::decode_tool_call(call).map_err(|message| Error::new(Status::InvalidArg, message))?;
    }
    Ok(core::detect(&calls, remote.as_deref()))
}

#[napi]
pub fn synthetic_remote_url_for_detected_pr(pr: core::DetectedPullRequest) -> Option<String> {
    core::synthetic_remote(&pr)
}

/// Index-based merge plan so host-specific fields and references stay in JS.
#[napi]
pub fn collect_tool_call_merge_plan(turns_json: String) -> Result<Vec<core::ToolCallMergePlan>> {
    let mut turns: Vec<Vec<Value>> = serde_json::from_str(&turns_json).map_err(|error| {
        Error::new(Status::InvalidArg, format!("Invalid tool-call turns: {error}"))
    })?;
    for call in turns.iter_mut().flatten() {
        if call.is_null() {
            continue;
        }
        core::decode_tool_call(call).map_err(|message| Error::new(Status::InvalidArg, message))?;
    }
    Ok(core::collect_plan(&turns))
}
