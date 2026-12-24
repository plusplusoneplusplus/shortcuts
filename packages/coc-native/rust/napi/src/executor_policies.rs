//! N-API binding for the chat executors' policies (`core::executors::{
//! tool_ledger, chat_image, turn_policy, tool_approval}`) and the title
//! model policy (`core::executors::title`).
//! `src/executor-policies.ts` wraps it. Values cross as JSON text.

use coc_native_core::executors::{chat_image, title, tool_approval, tool_ledger, turn_policy};
use coc_native_core::transcripts::json::Json;
use napi::{Error, Result, Status};
use napi_derive::napi;
use serde_json::Value;

fn parse(text: &str) -> Result<Json> {
    serde_json::from_str(text).map_err(|e| Error::new(Status::InvalidArg, e.to_string()))
}

fn parse_value(text: &str) -> Result<Value> {
    serde_json::from_str(text).map_err(|e| Error::new(Status::InvalidArg, e.to_string()))
}

/// The ledger entries (JSON array) of a live timeline and, for the `any`
/// scope, the stored turns' timelines.
#[napi]
pub fn executor_tool_ledger_list(
    live_json: String,
    stored_json: Option<String>,
    exclude_id_json: Option<String>,
) -> Result<String> {
    let live: Json = parse(&live_json)?;
    let stored: Option<Json> = stored_json.as_deref().map(parse).transpose()?;
    let exclude: Option<Json> = exclude_id_json.as_deref().map(parse).transpose()?;
    let entries = tool_ledger::list(
        live.as_array().unwrap_or_default(),
        stored.as_ref().map(|s| s.as_array().unwrap_or_default()),
        exclude.as_ref(),
    );
    Ok(Json::Arr(entries).stringify())
}

/// `CHAT_IMAGE_FAILURE_TEXT` as JSON.
#[napi]
pub fn executor_chat_image_failure_text() -> String {
    chat_image::failure_text_json()
}

/// One attachment: its `type` (when a string) and `String(path)`.
#[napi(object)]
pub struct ExecutorImageAttachment {
    pub kind: Option<String>,
    pub path: String,
}

fn refs(attachments: &[ExecutorImageAttachment]) -> Vec<chat_image::AttachmentRef<'_>> {
    attachments
        .iter()
        .map(|a| chat_image::AttachmentRef { kind: a.kind.as_deref(), path: &a.path })
        .collect()
}

/// Indexes of the image file attachments.
#[napi]
pub fn executor_chat_image_indexes(attachments: Vec<ExecutorImageAttachment>) -> Vec<u32> {
    refs(&attachments)
        .iter()
        .enumerate()
        .filter(|(_, a)| chat_image::is_image_attachment(a))
        .map(|(i, _)| i as u32)
        .collect()
}

/// The `CHAT_IMAGE_FAILURE_TEXT` key refusing images for a Copilot model, if
/// any. `model_json` is `{ id, vision }` of the catalog entry.
#[napi]
pub fn executor_copilot_image_model_failure(
    model_id: Option<String>,
    model_json: Option<String>,
) -> Result<Option<String>> {
    let model: Option<Json> = model_json.as_deref().map(parse).transpose()?;
    Ok(chat_image::copilot_model_failure(model_id.as_deref(), model.as_ref()).map(str::to_owned))
}

/// Cleans a turn's attachment temp folder, keeping its images. Synchronous
/// like the `fs.*Sync` code it replaced: callers rely on the folder being
/// clean when it returns. `true` when the folder could not be listed.
#[napi]
pub fn executor_cleanup_chat_attachment_temp_dir(
    cwd: String,
    temp_dir: String,
    attachments: Vec<ExecutorImageAttachment>,
    images: Vec<Option<String>>,
) -> bool {
    let images: Vec<Option<&str>> = images.iter().map(Option::as_deref).collect();
    chat_image::cleanup_temp_dir(&cwd, &temp_dir, &refs(&attachments), &images)
}

/// The turn's reasoning effort and Copilot context tier. `input_json` is
/// `{ provider, modelId?, model?, requestedEffort?, lowestEffort, models? }`.
#[napi]
pub fn executor_resolve_turn_reasoning(input_json: String) -> Result<String> {
    let input = parse_value(&input_json)?;
    let text = |key: &str| input.get(key).and_then(Value::as_str);
    let present = |key: &str| input.get(key).filter(|v| !v.is_null());
    let outcome = turn_policy::resolve_reasoning(&turn_policy::ReasoningInput {
        provider: text("provider").unwrap_or(""),
        model_id: text("modelId"),
        model: present("model"),
        requested_effort: text("requestedEffort"),
        chat_effort: text("chatEffort"),
        lowest_effort: input.get("lowestEffort") == Some(&Value::Bool(true)),
        models: present("models"),
    });
    Ok(outcome.to_json().stringify())
}

/// `resolvePersistedReasoningEffort` on the config's `models` block.
#[napi]
pub fn executor_persisted_reasoning_effort(
    provider: String,
    model_id: Option<String>,
    models_json: Option<String>,
) -> Result<Option<String>> {
    let models = models_json.as_deref().map(parse_value).transpose()?;
    Ok(turn_policy::persisted_effort(&provider, model_id.as_deref(), models.as_ref())
        .map(str::to_owned))
}

/// The approval gate's fixed texts and limits, as JSON.
#[napi]
pub fn executor_llm_tool_approval_constants() -> String {
    let text = |s: &str| Json::Str(s.to_owned());
    Json::Obj(vec![
        ("LLM_TOOL_APPROVAL_ARGS_CAP".into(), Json::Num(tool_approval::ARGS_CAP as f64)),
        ("LLM_TOOL_DENIED_MESSAGE".into(), text(tool_approval::DENIED_MESSAGE)),
        (
            "LLM_TOOL_UNATTENDED_DENIED_MESSAGE".into(),
            text(tool_approval::UNATTENDED_DENIED_MESSAGE),
        ),
        (
            "KUSTO_COMMAND_APPROVAL_REQUIRED_MESSAGE".into(),
            text(tool_approval::KUSTO_COMMAND_APPROVAL_REQUIRED_MESSAGE),
        ),
        ("KUSTO_COMMAND_TOOL".into(), text(tool_approval::KUSTO_COMMAND_TOOL)),
    ])
    .stringify()
}

/// The tools of a turn the approval gate holds.
#[napi]
pub fn executor_llm_tool_gated_tools(
    approval_required: Vec<String>,
    tool_names: Vec<String>,
) -> Vec<String> {
    tool_approval::gated_tools(&approval_required, &tool_names)
}

/// The approval card's label for a tool.
#[napi]
pub fn executor_llm_tool_approval_label(tool_name: String) -> String {
    tool_approval::label(&tool_name)
}

/// The provider that names a chat, with its title model (and effort).
#[napi(object)]
pub struct ExecutorTitlePolicy {
    pub provider: String,
    pub model: String,
    pub reasoning_effort: Option<String>,
}

/// The title policy for a chat of `provider`; `null` for one with none.
#[napi]
pub fn executor_title_generation_policy(provider: String) -> Option<ExecutorTitlePolicy> {
    title::title_generation_policy(&provider).map(|p| ExecutorTitlePolicy {
        provider: p.provider.to_owned(),
        model: p.model.to_owned(),
        reasoning_effort: p.reasoning_effort.map(str::to_owned),
    })
}

/// The error for a title made with another model than the one asked for.
#[napi]
pub fn executor_title_model_mismatch(
    effective_model: Option<String>,
    expected: String,
) -> Option<String> {
    title::title_model_mismatch(effective_model.as_deref(), &expected)
}
