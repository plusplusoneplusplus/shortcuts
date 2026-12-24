use coc_native_core::forge_utils::{final_reply, paste, preview, version};
use napi::bindgen_prelude::Utf16String;
use napi_derive::napi;
use serde_json::Value;

/// -1, 0 or 1; null when either side is not a `major[.minor[.patch]]` version.
#[napi]
pub fn forge_compare_versions(a: String, b: String) -> Option<i32> {
    version::compare_versions(&a, &b)
}

#[napi]
pub fn forge_message_preview(
    content: Option<Utf16String>,
    max_length: u32,
    attachment_context: Option<Utf16String>,
) -> Option<Utf16String> {
    let content = content.as_deref().unwrap_or_default();
    match attachment_context {
        Some(context) => {
            preview::compute_message_preview_with_context(content, &context, max_length as usize)
        }
        None => preview::compute_message_preview(content, max_length as usize),
    }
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
