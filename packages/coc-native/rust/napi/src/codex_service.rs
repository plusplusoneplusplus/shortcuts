//! N-API binding for the Codex service's turn bookkeeping and pure rules
//! (`coc_native_core::codex::{exec_turn, file_diffs, options, service}`).
//!
//! coc's agent Codex service feeds each exec-style event in as JSON text
//! and runs the outputs that come back, in order. The stream, timers, the
//! tool bridge and logging stay in TypeScript.

use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};

use coc_native_core::codex::exec_turn::{ExecAction, ExecTurn};
use coc_native_core::codex::file_diffs::FileDiffTracker;
use coc_native_core::codex::{options, service};
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::AsyncTask;
use napi::{Error, Result, Status};
use napi_derive::napi;

use crate::task::Blocking;

/// One thing to do, in order. `kind` names it; `text` is set as each kind
/// lists:
/// - `sessionId`: the thread id.
/// - `inventory`: report the tool inventory as unavailable.
/// - `chunk`: reply text, already in the response.
/// - `tool`: a `ToolEvent` as JSON.
/// - `enrich`: a finished file change's `changes` (JSON array); pass the
///   diff-enriched parameters to `enriched` before the next event.
/// - `fail`: the turn failed with this message.
#[napi(object)]
pub struct CodexExecOutput {
    #[napi(ts_type = "'sessionId' | 'inventory' | 'chunk' | 'tool' | 'enrich' | 'fail'")]
    pub kind: String,
    pub text: Option<String>,
}

fn outputs(actions: Vec<ExecAction>) -> Vec<CodexExecOutput> {
    actions
        .into_iter()
        .map(|action| {
            let (kind, text) = match action {
                ExecAction::SessionId(id) => ("sessionId", Some(id)),
                ExecAction::Inventory => ("inventory", None),
                ExecAction::Chunk(text) => ("chunk", Some(text)),
                ExecAction::Tool(event) => ("tool", Some(event)),
                ExecAction::Enrich(changes) => ("enrich", Some(changes)),
                ExecAction::Fail(message) => ("fail", Some(message)),
            };
            CodexExecOutput { kind: kind.to_owned(), text }
        })
        .collect()
}

fn parse(text: &str, what: &str) -> Result<Json> {
    Json::parse(text).ok_or_else(|| Error::new(Status::InvalidArg, format!("{what} is not JSON")))
}

/// One Codex turn as the service reads it.
#[napi]
pub struct NativeCodexExecTurn {
    inner: ExecTurn,
}

#[napi]
impl NativeCodexExecTurn {
    /// `contextWindow`: the model's known context window, or nothing to
    /// leave the context meter unset.
    #[napi(constructor)]
    pub fn new(context_window: Option<f64>) -> Self {
        Self { inner: ExecTurn::new(context_window) }
    }

    /// The reply so far.
    #[napi(getter)]
    pub fn response(&self) -> String {
        self.inner.response()
    }

    /// Tool calls started and not finished yet.
    #[napi(getter)]
    pub fn active_tool_count(&self) -> u32 {
        self.inner.active_tool_count() as u32
    }

    /// The turn's `TokenUsage` as JSON text, once any request reported it.
    #[napi(getter)]
    pub fn token_usage(&self) -> Option<String> {
        self.inner.token_usage()
    }

    /// The turn's `ToolCall` records as a JSON array (`startTime` and
    /// `endTime` in epoch ms).
    #[napi(getter)]
    pub fn tool_calls(&self) -> String {
        self.inner.tool_calls()
    }

    /// One exec-style event (JSON text); `nowMs` stamps tool-call records.
    #[napi]
    pub fn push(&mut self, event_json: String, now_ms: f64) -> Result<Vec<CodexExecOutput>> {
        Ok(outputs(self.inner.push(&parse(&event_json, "event")?, now_ms)))
    }

    /// The diff-enriched parameters (JSON object) an `enrich` output asked for.
    #[napi]
    pub fn enriched(
        &mut self,
        parameters_json: String,
        now_ms: f64,
    ) -> Result<Vec<CodexExecOutput>> {
        Ok(outputs(self.inner.enriched(parse(&parameters_json, "parameters")?, now_ms)))
    }

    /// The stream ended.
    #[napi]
    pub fn finish(&mut self) -> Vec<CodexExecOutput> {
        outputs(self.inner.finish())
    }
}

/// The model id to send Codex; `null` for Codex's own default (no model,
/// `codex-default` / `provider-default`, Claude and Gemini ids).
#[napi]
pub fn codex_normalize_model(model: Option<String>) -> Option<String> {
    service::normalize_model(model.as_deref())
}

/// `codex debug models` output as an `IModelInfo[]` JSON array. Throws when
/// the output is not JSON.
#[napi]
pub fn codex_catalog_models(stdout: String) -> Result<String> {
    service::catalog_models(&stdout).map(|models| models.stringify()).ok_or_else(|| {
        Error::new(Status::InvalidArg, "codex debug models output is not JSON".to_owned())
    })
}

/// An `account/rateLimits/read` result (JSON text) as `IAccountQuotaResult`
/// JSON.
#[napi]
pub fn codex_rate_limits_quota(result_json: String) -> Result<String> {
    Ok(service::rate_limits_quota(&parse(&result_json, "rate limits")?).stringify())
}

/// The turn options a Codex thread's settings come from.
#[napi(object)]
pub struct CodexThreadInput {
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub working_directory: Option<String>,
    pub skill_directories: Option<Vec<String>>,
    pub additional_directories: Option<Vec<String>>,
    pub home_dir: String,
    /// `process.platform`.
    pub platform: String,
}

/// A Codex thread's settings. `skipGitRepoCheck`, `approvalPolicy`,
/// `sandboxMode` and `networkAccessEnabled` are always the same.
#[napi(object)]
pub struct CodexThreadPlan {
    pub model: Option<String>,
    pub working_directory: Option<String>,
    /// Skill folders, the real folders behind their symlinked skills, the
    /// caller's extra folders, then `~/.coc` unless one of them is it.
    pub additional_directories: Vec<String>,
    pub model_reasoning_effort: Option<String>,
    #[napi(ts_type = "'never'")]
    pub approval_policy: String,
    #[napi(ts_type = "'danger-full-access'")]
    pub sandbox_mode: String,
}

/// Plans a Codex thread's settings. Reads each skill folder for symlinked
/// skills (an unreadable folder has none).
#[napi]
pub fn codex_plan_thread(input: CodexThreadInput) -> CodexThreadPlan {
    let skill_directories = input.skill_directories.unwrap_or_default();
    let linked_skill_targets =
        skill_directories.iter().flat_map(|dir| options::linked_skill_targets(dir)).collect();
    let plan = options::plan_thread(&options::ThreadInput {
        model: input.model,
        reasoning_effort: input.reasoning_effort,
        working_directory: input.working_directory,
        skill_directories,
        linked_skill_targets,
        additional_directories: input.additional_directories.unwrap_or_default(),
        home_dir: input.home_dir,
        platform: input.platform,
    });
    CodexThreadPlan {
        model: plan.model,
        working_directory: plan.working_directory,
        additional_directories: plan.additional_directories,
        model_reasoning_effort: plan.model_reasoning_effort,
        approval_policy: options::APPROVAL_POLICY.to_owned(),
        sandbox_mode: options::SANDBOX_MODE.to_owned(),
    }
}

/// A Codex turn's input: the prompt with the system message in front, and
/// the attached images Codex can read.
#[napi(object)]
pub struct CodexTurnInput {
    pub text: String,
    pub image_paths: Vec<String>,
}

/// Codex has no system-prompt option, so the system message goes in front of
/// the prompt; file attachments that are not supported images are dropped.
#[napi]
pub fn codex_turn_input(
    prompt: String,
    system_message: Option<String>,
    file_paths: Vec<String>,
) -> CodexTurnInput {
    let turn = options::turn_input(&prompt, system_message.as_deref(), &file_paths);
    CodexTurnInput { text: turn.text, image_paths: turn.image_paths }
}

/// The thread config of a text-only request as JSON, with the MCP servers of
/// `<codexHome>/config.toml` turned off.
#[napi(ts_return_type = "Promise<string>")]
pub fn codex_text_only_config(codex_home: String) -> AsyncTask<Blocking<String>> {
    AsyncTask::new(Blocking::new(move || {
        let toml = std::fs::read(Path::new(&codex_home).join("config.toml")).unwrap_or_default();
        Ok(options::text_only_config(&String::from_utf8_lossy(&toml)).to_json())
    }))
}

/// Unified diffs for the files one Codex turn changes. Outside a repository
/// and after a failure there are none; nothing here rejects.
#[napi]
pub struct NativeCodexFileDiffs {
    inner: Arc<Mutex<FileDiffTracker>>,
}

#[napi]
impl NativeCodexFileDiffs {
    #[napi(constructor)]
    pub fn new(working_directory: Option<String>) -> Self {
        Self { inner: Arc::new(Mutex::new(FileDiffTracker::new(working_directory))) }
    }

    /// Note the files that are dirty before the turn. Call once, first.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn start(&self) -> AsyncTask<Blocking<()>> {
        let inner = self.inner.clone();
        AsyncTask::new(Blocking::new(move || {
            inner.lock().unwrap_or_else(PoisonError::into_inner).start();
            Ok(())
        }))
    }

    /// What changed in `paths` since they were last seen, or `null`.
    #[napi(ts_return_type = "Promise<string | null>")]
    pub fn diff(&self, paths: Vec<String>) -> AsyncTask<Blocking<Option<String>>> {
        let inner = self.inner.clone();
        AsyncTask::new(Blocking::new(move || {
            Ok(inner.lock().unwrap_or_else(PoisonError::into_inner).diff(&paths))
        }))
    }
}
