use coc_native_core::forge_review;
use napi_derive::napi;
use serde_json::Value;

/// `ReviewStats` as JSON text so key order survives the boundary.
#[napi]
pub fn forge_review_stats(comments: Vec<Value>) -> String {
    forge_review::compute_stats(&comments)
}

#[napi]
pub fn forge_review_assessment(errors: f64, warnings: f64) -> String {
    forge_review::derive_assessment(errors, warnings).to_string()
}

/// JSON text parsed out of an AI reply; null when nothing in it parses.
#[napi]
pub fn forge_review_extract_json(text: String) -> Option<String> {
    forge_review::extract_json(&text).map(|value| value.to_string())
}

/// JSON array of comment inputs for the usable findings in an AI reply.
#[napi]
pub fn forge_review_parse_findings(response: String) -> napi::Result<String> {
    forge_review::parse_findings(&response).map_err(napi::Error::from_reason)
}

#[napi]
pub fn forge_review_build_prompt(source: Value, file_paths: Vec<String>) -> String {
    forge_review::build_prompt(&source, &file_paths)
}
