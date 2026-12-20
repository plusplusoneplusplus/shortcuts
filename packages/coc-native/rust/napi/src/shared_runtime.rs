use coc_native_core::shared_runtime as core;
use napi::{Error, Result, Status};
use napi_derive::napi;

#[napi(object)]
#[allow(dead_code)]
pub struct TaskTypeDef {
    pub kind: String,
    pub label: String,
    pub exclusive: bool,
    pub visible: bool,
}
#[napi(object)]
#[allow(dead_code)]
pub struct CommitChatContext {
    pub commit_hash: String,
    pub commit_message: Option<String>,
}
#[napi(object)]
#[allow(dead_code)]
pub struct PullRequestChatContext {
    pub pr_id: String,
    pub repo_id: Option<String>,
    pub pr_number: Option<f64>,
    pub pr_title: Option<String>,
    pub origin_id: Option<String>,
}
#[napi(object)]
#[allow(dead_code)]
pub struct StoppedChatResumeState {
    pub resumable: bool,
    #[napi(ts_type = "'strict-resume-failed'")]
    pub reason: Option<String>,
    pub message: Option<String>,
    pub failed_at: Option<String>,
    pub sdk_session_id: Option<String>,
}
#[napi(object)]
#[allow(dead_code)]
pub struct RestartResumeState {
    pub interrupted_at: String,
    pub fires_at: String,
    pub attempt: f64,
    pub wakeup_id: String,
    pub fired: Option<bool>,
}
#[napi(object)]
#[allow(dead_code)]
pub struct ResidualTask {
    #[napi(js_name = "type")]
    pub kind: Option<String>,
    pub description: Option<String>,
}
#[napi(object)]
#[allow(dead_code)]
pub struct ChecklistStep {
    pub text: String,
    #[napi(ts_type = "'done' | 'in_progress' | 'pending'")]
    pub status: String,
}
#[napi(object)]
#[allow(dead_code)]
pub struct Checklist {
    pub title: Option<String>,
    pub steps: Vec<ChecklistStep>,
}
#[napi(object)]
#[allow(dead_code)]
pub struct ChecklistToolCall {
    pub id: Option<String>,
    pub tool_name: Option<String>,
    pub name: Option<String>,
    #[napi(ts_type = "unknown")]
    pub args: Option<serde_json::Value>,
    #[napi(ts_type = "unknown")]
    pub result: Option<serde_json::Value>,
    pub status: Option<String>,
}

/// Required lifecycle helpers. JSON is the host's record transport, not executable code.
#[napi]
pub fn runtime_helper(operation: String, args_json: String) -> Result<String> {
    let args = serde_json::from_str(&args_json).map_err(|error| {
        Error::new(Status::InvalidArg, format!("Invalid runtime helper arguments: {error}"))
    })?;
    let result =
        core::call(&operation, &args).map_err(|message| Error::new(Status::InvalidArg, message))?;
    serde_json::to_string(&result)
        .map_err(|error| Error::new(Status::GenericFailure, error.to_string()))
}

#[napi]
pub fn runtime_helper_constants() -> String {
    core::constants().to_string()
}
