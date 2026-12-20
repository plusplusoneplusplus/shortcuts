use coc_native_core::shared_reference as core;
use napi::bindgen_prelude::Utf16String;
use napi::{Error, Result, Status};
use napi_derive::napi;

#[napi(object)]
#[allow(dead_code)]
pub struct DashboardChatReference {
    pub server_identity: Utf16String,
    pub workspace_id: Utf16String,
    pub process_id: Utf16String,
    pub artifact_path: Option<Utf16String>,
}
#[napi(object)]
#[allow(dead_code)]
pub struct CanvasReferenceOwner {
    pub server_identity: String,
    pub workspace_id: String,
    pub process_id: String,
}
#[napi(object)]
#[allow(dead_code)]
pub struct CanvasReference {
    pub canvas_id: String,
    pub artifact: bool,
    pub owner: Option<CanvasReferenceOwner>,
}
#[napi(object)]
#[allow(dead_code)]
pub struct RalphContext {
    pub original_goal: String,
    pub max_iterations: Option<f64>,
    pub current_iteration: Option<f64>,
    pub session_id: Option<String>,
    pub loop_index: Option<f64>,
    #[napi(ts_type = "'grilling' | 'executing' | 'complete'")]
    pub phase: Option<String>,
    #[napi(
        ts_type = "{iteration:number;answeredAt:string;answers:Array<{question:string;answer:string|string[]}>;note?:string}"
    )]
    pub human_input: Option<serde_json::Value>,
    #[napi(
        ts_type = "{kind:'goal-gap-check';checkIndex:number;sourceIteration:number;loopIndex:number}"
    )]
    pub final_check: Option<serde_json::Value>,
    #[napi(ts_type = "{kind:'submit-pr';submitIndex:number}")]
    pub submit: Option<serde_json::Value>,
}
#[napi(object)]
#[allow(dead_code)]
pub struct ThreadResultReport {
    pub title: String,
    pub initial: Option<bool>,
    #[napi(ts_type = "'completed' | 'failed' | 'cancelled' | 'waiting' | 'running'")]
    pub outcome: String,
    pub summary: String,
    pub reason: Option<String>,
    pub ask_batch_id: Option<String>,
    #[napi(
        ts_type = "{serverIdentity?:string;workspaceId:string;processId?:string;threadId:string;server?:string}"
    )]
    pub thread: serde_json::Value,
    pub branch: Option<String>,
    #[napi(ts_type = "Array<{name:string;url:string;state?:string;known?:boolean}>")]
    pub pull_requests: Option<serde_json::Value>,
    pub links: Vec<String>,
}
#[napi(object)]
#[allow(dead_code)]
pub struct ThreadResultBatch {
    pub title: String,
    pub summary: String,
    #[napi(ts_type = "Array<ThreadResultReport & {receipt:string}>")]
    pub results: Vec<serde_json::Value>,
}
#[napi]
pub fn reference_ralph_context(payload: bool, metadata: bool) -> i32 {
    core::ralph_context_index(payload, metadata)
}
#[napi]
pub fn reference_thread_indices(is_null: bool, is_batch: bool, flags: Vec<bool>) -> Vec<i32> {
    core::thread_entry_indices(is_null, is_batch, &flags)
}
#[napi]
pub fn reference_helper_constants() -> String {
    core::constants().to_string()
}
#[napi(object)]
pub struct ReferenceStyleValue {
    pub style: String,
    pub prompt: Utf16String,
}
#[napi]
pub fn reference_style_validation(
    facts_json: String,
    keys: Vec<Utf16String>,
) -> Result<Option<Utf16String>> {
    let facts: serde_json::Value = serde_json::from_str(&facts_json)
        .map_err(|error| Error::new(Status::InvalidArg, error.to_string()))?;
    let keys = keys.iter().map(|key| key.to_vec()).collect::<Vec<_>>();
    if facts.as_array().is_some_and(|entries| entries.len() != keys.len()) {
        return Err(Error::new(
            Status::InvalidArg,
            "Style facts and keys must have the same length",
        ));
    }
    Ok(core::validate_style_facts(&facts, &keys).map(Into::into))
}
fn style_entries(entries: Vec<ReferenceStyleValue>) -> Vec<(String, Vec<u16>)> {
    entries.into_iter().map(|entry| (entry.style, entry.prompt.to_vec())).collect()
}
#[napi]
pub fn reference_style_overrides(entries: Vec<ReferenceStyleValue>) -> Vec<ReferenceStyleValue> {
    core::normalize_style_units(style_entries(entries))
        .into_iter()
        .map(|(style, prompt)| ReferenceStyleValue { style, prompt: prompt.into() })
        .collect()
}
#[napi]
pub fn reference_style_prompt(
    style: Utf16String,
    entries: Vec<ReferenceStyleValue>,
) -> Option<Utf16String> {
    core::resolve_style_units(&style, style_entries(entries)).map(Into::into)
}
#[napi]
pub fn reference_chat_style(value: Utf16String, editable: bool) -> bool {
    core::is_style(&value, editable)
}
#[napi]
pub fn reference_thread_payload(content: Utf16String) -> Option<Utf16String> {
    core::thread_json(&content).map(Into::into)
}
#[napi]
pub fn reference_thread_search_text(
    title: Utf16String,
    reason: Utf16String,
    summary: Utf16String,
) -> Utf16String {
    core::thread_search_units(&title, &reason, &summary).into()
}
#[napi(object)]
pub struct ReferenceGrillingPhase {
    #[napi(ts_type = "'grilling'")]
    pub phase: String,
    pub session_id: Utf16String,
}
#[napi(object)]
pub struct ReferenceGrillingContext {
    pub skills: Vec<Utf16String>,
    pub ralph: ReferenceGrillingPhase,
}
#[napi(object)]
pub struct ReferenceGrillingSubmission {
    #[napi(ts_type = "'ask'")]
    pub mode: String,
    pub prompt: Utf16String,
    pub context: ReferenceGrillingContext,
}
#[napi]
pub fn reference_grilling_submission(
    prompt: Utf16String,
    session_id: Utf16String,
    skills: Vec<Utf16String>,
) -> ReferenceGrillingSubmission {
    let (prompt, skills) =
        core::grilling(&prompt, skills.iter().map(|skill| skill.to_vec()).collect());
    ReferenceGrillingSubmission {
        mode: "ask".into(),
        prompt: prompt.into(),
        context: ReferenceGrillingContext {
            skills: skills.into_iter().map(Into::into).collect(),
            ralph: ReferenceGrillingPhase { phase: "grilling".into(), session_id },
        },
    }
}
#[napi]
pub fn reference_artifact_path(value: Utf16String, is_string: bool) -> bool {
    is_string && core::artifact_path_units(&value)
}
#[napi]
pub fn reference_chat_parse(hash: Utf16String) -> Option<DashboardChatReference> {
    core::parse_chat_units(&hash).map(|parts| {
        let mut parts = parts.into_iter();
        DashboardChatReference {
            server_identity: parts.next().unwrap().into(),
            workspace_id: parts.next().unwrap().into(),
            process_id: parts.next().unwrap().into(),
            artifact_path: parts.next().map(Into::into),
        }
    })
}
#[napi]
pub fn reference_chat_link(
    server: Utf16String,
    workspace: Utf16String,
    process: Utf16String,
    artifact: Option<Utf16String>,
) -> Result<Utf16String> {
    core::chat_link_units(&server, &workspace, &process, artifact.as_deref())
        .map(Into::into)
        .map_err(|error| Error::new(Status::InvalidArg, error))
}
#[napi(ts_return_type = "CanvasReference | null")]
pub fn reference_canvas_parse(href: Utf16String) -> serde_json::Value {
    String::from_utf16(&href).map_or(serde_json::Value::Null, |href| core::parse_canvas(&href))
}
#[napi]
pub fn reference_canvas_build(args_json: String) -> Result<String> {
    let reference: serde_json::Value = serde_json::from_str(&args_json)
        .map_err(|_| Error::new(Status::InvalidArg, "Invalid artifact or canvas reference"))?;
    core::build_canvas(&reference).map_err(|error| Error::new(Status::InvalidArg, error))
}
#[napi]
pub fn reference_remote_base(
    base: Utf16String,
    page_origin: Option<Utf16String>,
) -> Result<Utf16String> {
    core::remote_base_units(&base, page_origin.as_deref())
        .map(Into::into)
        .map_err(|error| Error::new(Status::InvalidArg, error))
}
#[napi(object)]
pub struct ReferenceRemoteProxyPath {
    pub endpoint: Utf16String,
    pub path: Utf16String,
}
#[napi]
pub fn reference_remote_path(value: Utf16String) -> Option<ReferenceRemoteProxyPath> {
    core::remote_path_units(&value).map(|(endpoint, path)| ReferenceRemoteProxyPath {
        endpoint: endpoint.into(),
        path: path.into(),
    })
}
#[napi]
pub fn reference_receipt(value: Utf16String) -> bool {
    core::is_receipt(&value)
}
#[napi]
pub fn reference_pull_request_settled(value: Utf16String) -> bool {
    core::is_pull_request_settled(&value)
}
