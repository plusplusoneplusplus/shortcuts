//! N-API bindings for coc's queue task helpers
//! (`coc_native_core::queue_support`): the implement-plan PR-submit prompt,
//! result parser and plan reference, `resolveTaskPrompt`, and the legacy
//! externalized-image reader.
//!
//! Payload values cross as JS values (`serde_json::Value`); a resolved
//! prompt row and a loaded image list come back as JSON text so key order
//! and element shapes survive. `JSON.parse` of a result block stays in
//! `src/queue-support.ts`, so V8 words a malformed block and reads its
//! numbers.

use coc_native_core::queue_support::image_blobs::load_images;
use coc_native_core::queue_support::pr_submit::{
    build_prompt, extract, plan_reference, validate, Extracted, PromptInput, SubmitResult,
};
use coc_native_core::queue_support::task_prompt::resolve_task_prompt;
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Result, Task};
use napi_derive::napi;

fn to_json(value: Option<serde_json::Value>) -> Option<Json> {
    value.and_then(|v| serde_json::from_value::<Json>(v).ok())
}

/// `BuildImplementPlanPrSubmitPromptInput`.
#[napi(object)]
pub struct ImplementPlanPrSubmitPromptInput {
    pub baseline_sha: String,
    pub end_sha: String,
    pub commit_shas: Vec<String>,
    pub plan_reference: String,
}

/// `ImplementPlanPrSubmitResult`.
#[napi(object)]
pub struct ImplementPlanPrSubmitResultEntry {
    pub status: String,
    pub pr_url: Option<String>,
    pub pr_number: Option<f64>,
    pub commit_shas: Option<Vec<String>>,
    pub error: Option<String>,
}

impl From<SubmitResult> for ImplementPlanPrSubmitResultEntry {
    fn from(r: SubmitResult) -> Self {
        ImplementPlanPrSubmitResultEntry {
            status: r.status.into(),
            pr_url: r.pr_url,
            pr_number: r.pr_number,
            commit_shas: r.commit_shas,
            error: r.error,
        }
    }
}

/// Where a response's result block is: `failure` when there is no JSON
/// text, else `raw` for the caller to `JSON.parse`.
#[napi(object)]
pub struct ImplementPlanPrSubmitExtract {
    pub raw: Option<String>,
    pub failure: Option<ImplementPlanPrSubmitResultEntry>,
}

#[napi]
pub fn queue_build_implement_plan_pr_submit_prompt(
    input: ImplementPlanPrSubmitPromptInput,
) -> String {
    build_prompt(&PromptInput {
        baseline_sha: input.baseline_sha,
        end_sha: input.end_sha,
        commit_shas: input.commit_shas,
        plan_reference: input.plan_reference,
    })
}

#[napi]
pub fn queue_extract_implement_plan_pr_submit_result(
    response: String,
) -> ImplementPlanPrSubmitExtract {
    let extracted = extract(&response);
    let failure = extracted.failure().map(Into::into);
    ImplementPlanPrSubmitExtract {
        raw: match extracted {
            Extracted::Raw(raw) => Some(raw),
            _ => None,
        },
        failure,
    }
}

/// The result for a block `JSON.parse` read.
#[napi]
pub fn queue_validate_implement_plan_pr_submit_result(
    parsed: Option<serde_json::Value>,
) -> ImplementPlanPrSubmitResultEntry {
    validate(&to_json(parsed).unwrap_or(Json::Null)).into()
}

#[napi]
pub fn queue_implement_plan_reference(
    context: Option<serde_json::Value>,
    prompt: Option<serde_json::Value>,
) -> String {
    plan_reference(to_json(context).as_ref(), to_json(prompt).as_ref())
}

/// `resolveTaskPrompt` as JSON text of the row.
#[napi]
pub fn queue_resolve_task_prompt(
    task_id: String,
    task_type: Option<String>,
    payload: Option<serde_json::Value>,
) -> String {
    resolve_task_prompt(&task_id, task_type.as_deref(), to_json(payload).as_ref()).stringify()
}

pub struct LoadImagesTask {
    file_path: String,
}

impl Task for LoadImagesTask {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> Result<Self::Output> {
        Ok(Json::Arr(load_images(&self.file_path)).stringify())
    }

    fn resolve(&mut self, _env: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }
}

/// `ImageBlobStore.loadImages` on a worker, as JSON text of the array.
#[napi(ts_return_type = "Promise<string>")]
pub fn queue_load_image_blobs(file_path: String) -> AsyncTask<LoadImagesTask> {
    AsyncTask::new(LoadImagesTask { file_path })
}
