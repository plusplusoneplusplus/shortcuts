use std::collections::HashMap;

use coc_native_core::forge_utils::{ai_response, final_reply, paste, preview, template, version};
use napi::bindgen_prelude::Utf16String;
use napi_derive::napi;
use serde_json::Value;

/// -1, 0 or 1; null when either side is not a `major[.minor[.patch]]` version.
#[napi]
pub fn forge_compare_versions(a: String, b: String) -> Option<i32> {
    version::compare_versions(&a, &b)
}

/// JSON text found in an AI reply (fenced, inline, repaired or from `key: value` lines).
#[napi]
pub fn forge_extract_json(response: String) -> Option<String> {
    ai_response::extract_json(&response)
}

#[napi(object)]
pub struct ParsedField {
    pub name: String,
    /// JSON text of the value, so key order and number text survive the boundary.
    pub json: String,
}

/// Requested fields of an AI reply, in request order; missing fields are `null`.
#[napi]
pub fn forge_parse_ai_response(
    response: String,
    fields: Vec<String>,
) -> napi::Result<Vec<ParsedField>> {
    ai_response::parse_ai_response(&response, &fields)
        .map(|found| found.into_iter().map(|(name, json)| ParsedField { name, json }).collect())
        .map_err(napi::Error::from_reason)
}

#[napi(object)]
pub struct TemplateResult {
    pub text: Option<String>,
    /// Set instead of `text` when strict mode hit a variable without a value.
    pub missing_variable: Option<String>,
}

/// Replace `{{name}}` placeholders with already-rendered `values`.
#[napi]
pub fn forge_template_substitute(
    template_text: String,
    values: HashMap<String, String>,
    strict: bool,
    preserve_missing: bool,
    preserve_special: bool,
) -> TemplateResult {
    let options = template::Options {
        strict,
        missing: if preserve_missing {
            template::Missing::Preserve
        } else {
            template::Missing::Empty
        },
        preserve_special,
    };
    match template::substitute(&template_text, &values, options) {
        Ok(text) => TemplateResult { text: Some(text), missing_variable: None },
        Err(template::MissingVariable(name)) => {
            TemplateResult { text: None, missing_variable: Some(name) }
        }
    }
}

#[napi]
pub fn forge_template_variables(template_text: String, exclude_special: bool) -> Vec<String> {
    template::extract_variables(&template_text, exclude_special)
}

#[napi]
pub fn forge_template_has_variables(template_text: String) -> bool {
    template::has_variables(&template_text)
}

#[napi]
pub fn forge_message_preview(content: Option<Utf16String>, max_length: u32) -> Option<Utf16String> {
    preview::compute_message_preview(content.as_deref().unwrap_or_default(), max_length as usize)
        .map(Into::into)
}

#[napi]
pub fn forge_reply_preview(content: Option<Utf16String>) -> Option<Utf16String> {
    preview::compute_reply_preview(content.as_deref().unwrap_or_default()).map(Into::into)
}

/// Final text of the latest request; null when `turns` has no response to it.
#[napi]
pub fn forge_final_reply_text(turns: Vec<Value>) -> Option<String> {
    final_reply::final_reply_text(&turns)
}

#[napi]
pub fn forge_latest_note_text(turns: Vec<Value>) -> String {
    final_reply::latest_note_text(&turns)
}

#[napi]
pub fn forge_paste_threshold() -> u32 {
    paste::PASTE_THRESHOLD as u32
}

#[napi(object)]
pub struct RewrittenPastePrompt {
    pub rewritten_prompt: String,
    pub file_path: String,
}

fn blocking_error(error: impl ToString) -> napi::Error {
    napi::Error::new(napi::Status::GenericFailure, error.to_string())
}

/// `rewriteLargePrompt`: null when the prompt is under the threshold, else the
/// rewritten prompt and the file now holding the pasted part.
#[napi]
pub async fn forge_rewrite_large_prompt(
    prompt: String,
    data_dir: String,
    workspace_id: String,
) -> napi::Result<Option<RewrittenPastePrompt>> {
    napi::tokio::task::spawn_blocking(move || {
        paste::rewrite_large_prompt(&prompt, &data_dir, &workspace_id)
    })
    .await
    .map_err(blocking_error)?
    .map(|rewritten| {
        rewritten.map(|r| RewrittenPastePrompt {
            rewritten_prompt: r.rewritten_prompt,
            file_path: r.file_path,
        })
    })
    .map_err(blocking_error)
}

/// Best-effort delete of a file written by `forgeRewriteLargePrompt`.
#[napi]
pub fn forge_remove_paste_file(file_path: String) {
    paste::remove_paste_file(&file_path);
}

/// `cleanupAllStalePasteFiles`: stale paste files deleted across all workspaces.
#[napi]
pub async fn forge_cleanup_stale_paste_files(
    data_dir: String,
    max_age_ms: Option<f64>,
) -> napi::Result<u32> {
    let max_age = max_age_ms.unwrap_or(paste::DEFAULT_MAX_AGE_MS);
    napi::tokio::task::spawn_blocking(move || {
        paste::cleanup_all_stale_paste_files(&data_dir, max_age)
    })
    .await
    .map_err(blocking_error)
}
