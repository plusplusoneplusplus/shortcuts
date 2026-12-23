//! N-API binding for the LLM tools (`core::llm_tools`): what the model reads
//! about each tool, and one tool call. Arguments, context, host operations
//! and results cross as JSON text. `src/llm-tools.ts` wraps it.
//!
//! The host function answers `{ op, args }` with `{ ok? }` or
//! `{ error: { message, name?, id? } }` and never throws; a call answers with
//! the same envelope.

use std::sync::Arc;

use coc_native_core::llm_tools::{self, Host, HostFuture, ToolError, ToolResult};
use coc_native_core::ralph::json::Js;
use napi::bindgen_prelude::{Env, FnArgs, Function, Promise, PromiseRaw, Result};
use napi::threadsafe_function::ThreadsafeFunction;
use napi::Status;
use napi_derive::napi;

pub(crate) fn json(text: &str) -> Result<Js> {
    Js::parse(text).ok_or_else(|| napi::Error::from_reason("native call input is not JSON"))
}

fn request(op: &str, args: Vec<Js>) -> String {
    Js::obj(vec![("op", Js::str(op)), ("args", Js::Arr(args))]).stringify().unwrap_or_default()
}

fn answer(text: &str) -> ToolResult {
    let answer = Js::parse(text).ok_or_else(|| ToolError::new("the host answer is not JSON"))?;
    match answer.get("error") {
        Some(error) => Err(ToolError {
            message: error.prop("message").js_string(),
            name: error.get("name").map(Js::js_string),
            host_id: error.get("id").map(Js::to_number),
        }),
        None => Ok(answer.prop("ok")),
    }
}

pub(crate) fn envelope(result: ToolResult) -> String {
    let envelope = match result {
        Ok(value) => Js::obj(vec![("ok", value)]),
        Err(err) => Js::obj(vec![(
            "error",
            Js::obj(vec![("message", Js::Str(err.message)), ("id", Js::opt_num(err.host_id))]),
        )]),
    };
    envelope.stringify().unwrap_or_default()
}

fn napi_error(err: napi::Error) -> ToolError {
    ToolError::new(err.reason.to_string())
}

pub(crate) type HostCallback = ThreadsafeFunction<String, Promise<String>, String, Status, false>;

pub(crate) struct AsyncHost(pub(crate) Arc<HostCallback>);

/// A host kept for longer than one call; it never keeps the process alive.
pub(crate) struct KeptHost(
    ThreadsafeFunction<String, Promise<String>, String, Status, false, true>,
);

pub(crate) fn kept_host(host: Function<'_, String, Promise<String>>) -> Result<KeptHost> {
    let host = host.build_threadsafe_function().callee_handled::<false>().weak::<true>();
    Ok(KeptHost(host.build()?))
}

impl Host for KeptHost {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        let text = request(op, args);
        Box::pin(async move {
            let promise = self.0.call_async(text).await.map_err(napi_error)?;
            answer(&promise.await.map_err(napi_error)?)
        })
    }
}

/// A host whose operations may answer later.
pub(crate) fn async_host(host: Function<'_, String, Promise<String>>) -> Result<AsyncHost> {
    Ok(AsyncHost(Arc::new(host.build_threadsafe_function().callee_handled::<false>().build()?)))
}

impl Host for AsyncHost {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        let text = request(op, args);
        Box::pin(async move {
            let promise = self.0.call_async(text).await.map_err(napi_error)?;
            answer(&promise.await.map_err(napi_error)?)
        })
    }
}

pub(crate) struct SyncHost<'a>(pub(crate) Function<'a, FnArgs<(String,)>, String>);

impl Host for SyncHost<'_> {
    fn call<'a>(&'a self, op: &'a str, args: Vec<Js>) -> HostFuture<'a> {
        let result =
            self.0.call((request(op, args),).into()).map_err(napi_error).and_then(|t| answer(&t));
        Box::pin(std::future::ready(result))
    }
}

/// Run one tool call; the host function may answer later.
#[napi(
    ts_args_type = "tool: string, argsJson: string, contextJson: string, host: (request: string) => Promise<string>",
    ts_return_type = "Promise<string>"
)]
pub fn run_llm_tool<'env>(
    env: &'env Env,
    tool: String,
    args_json: String,
    context_json: String,
    host: Function<'_, String, Promise<String>>,
) -> Result<PromiseRaw<'env, String>> {
    let (args, ctx) = (json(&args_json)?, json(&context_json)?);
    let host = async_host(host)?;
    env.spawn_future(async move { Ok(envelope(llm_tools::run(&tool, &args, &ctx, &host).await)) })
}

/// Run one tool call to its end on the calling thread; every host operation
/// answers at once, so nothing else runs between a read and its write.
#[napi(
    ts_args_type = "tool: string, argsJson: string, contextJson: string, host: (request: string) => string"
)]
pub fn run_llm_tool_sync(
    tool: String,
    args_json: String,
    context_json: String,
    host: Function<'_, FnArgs<(String,)>, String>,
) -> Result<String> {
    let (args, ctx) = (json(&args_json)?, json(&context_json)?);
    llm_tools::run_ready(&tool, &args, &ctx, &SyncHost(host))
        .map(envelope)
        .ok_or_else(|| napi::Error::from_reason(format!("LLM tool {tool} had to wait")))
}

/// `{ description?, parameters }` of a tool as JSON; undefined when the addon
/// has none. `optionsJson` fills in the parts that depend on the turn.
#[napi]
pub fn llm_tool_definition_json(tool: String, options_json: String) -> Result<Option<String>> {
    let options = json(&options_json)?;
    Ok(llm_tools::definitions::definition(&tool, &options).and_then(|d| d.stringify()))
}
