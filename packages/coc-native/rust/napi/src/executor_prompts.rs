//! N-API binding for the chat executors' prompt text (`core::executors`).
//! `src/executor-prompts.ts` wraps it.
//!
//! One operation crosses per call by its old TypeScript name, its arguments
//! as a JSON array; the answer is JSON text, or `null` for `undefined`. The
//! system message build reads `.github/coc` instruction files, so it runs off
//! the Node thread.

use coc_native_core::executors;
use napi::bindgen_prelude::AsyncTask;
use napi::{Error, Result, Status};
use napi_derive::napi;
use serde_json::Value as Json;

use crate::task::Blocking;

fn parse(text: &str) -> Result<Json> {
    serde_json::from_str(text).map_err(|e| Error::new(Status::InvalidArg, e.to_string()))
}

/// Runs one synchronous prompt operation (see `executors::call`).
#[napi]
pub fn executor_prompts_call(op: String, args_json: String) -> Result<Option<String>> {
    let args = parse(&args_json)?;
    executors::call(&op, &args)
        .map(|out| out.map(|value| value.to_string()))
        .map_err(|message| Error::new(Status::InvalidArg, message))
}

/// The text constants, as a JSON object keyed by their old names.
#[napi]
pub fn executor_prompts_constants() -> String {
    executors::constants().to_string()
}

/// Builds a system message from recorded builder steps (`[{ op, … }]`).
#[napi(ts_return_type = "Promise<string | null>")]
pub fn executor_prompts_build_system_message(
    ops_json: String,
) -> Result<AsyncTask<Blocking<Option<String>>>> {
    let ops = parse(&ops_json)?;
    let ops = ops.as_array().cloned().unwrap_or_default();
    Ok(AsyncTask::new(Blocking::new(move || Ok(executors::system_message::build(&ops)))))
}

/// `buildChatTurnSystemMessage(input)`: the chat-turn steps, built.
#[napi(ts_return_type = "Promise<string | null>")]
pub fn executor_prompts_build_chat_turn_system_message(
    input_json: String,
) -> Result<AsyncTask<Blocking<Option<String>>>> {
    let input = parse(&input_json)?;
    let ops = executors::system_message::chat_turn_ops(Some(&input));
    Ok(AsyncTask::new(Blocking::new(move || Ok(executors::system_message::build(&ops)))))
}
