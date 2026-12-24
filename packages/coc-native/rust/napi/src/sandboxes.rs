//! N-API binding for sandboxes and project threads (`core::sandboxes`).
//! Operations cross like LLM tool calls (see `llm_tools`), with the same host
//! function and answer envelope. `src/sandboxes.ts` wraps it.

use std::sync::Arc;

use coc_native_core::ralph::json::Js;
use coc_native_core::sandboxes::engine::Engine;
use coc_native_core::sandboxes::{self, run_reports};
use napi::bindgen_prelude::{Env, FnArgs, Function, Promise, PromiseRaw, Result};
use napi_derive::napi;

use crate::llm_tools::{async_host, envelope, json, kept_host, KeptHost, SyncHost};

/// Run one sandbox operation; the host function may answer later.
#[napi(
    ts_args_type = "op: string, argsJson: string, contextJson: string, host: (request: string) => Promise<string>",
    ts_return_type = "Promise<string>"
)]
pub fn run_sandbox_op<'env>(
    env: &'env Env,
    op: String,
    args_json: String,
    context_json: String,
    host: Function<'_, String, Promise<String>>,
) -> Result<PromiseRaw<'env, String>> {
    let (args, ctx) = (json(&args_json)?, json(&context_json)?);
    let host = async_host(host)?;
    env.spawn_future(async move { Ok(envelope(sandboxes::run(&op, &args, &ctx, &host).await)) })
}

/// Run one sandbox operation to its end on the calling thread; every host
/// operation answers at once.
#[napi(
    ts_args_type = "op: string, argsJson: string, contextJson: string, host: (request: string) => string"
)]
pub fn run_sandbox_op_sync(
    op: String,
    args_json: String,
    context_json: String,
    host: Function<'_, FnArgs<(String,)>, String>,
) -> Result<String> {
    let (args, ctx) = (json(&args_json)?, json(&context_json)?);
    sandboxes::run_ready(&op, &args, &ctx, &SyncHost(host))
        .map(envelope)
        .ok_or_else(|| napi::Error::from_reason(format!("sandbox operation {op} had to wait")))
}

/// Holds and posts the finished runs of project threads (`core::sandboxes::run_reports`).
#[napi]
#[derive(Default)]
pub struct NativeThreadRunReporter(Arc<run_reports::Reporter>);

#[napi]
impl NativeThreadRunReporter {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    /// Hands one finished run to the chat that started the thread.
    #[napi(
        ts_args_type = "reportJson: string, contextJson: string, host: (request: string) => Promise<string>",
        ts_return_type = "Promise<string>"
    )]
    pub fn report<'env>(
        &self,
        env: &'env Env,
        report_json: String,
        context_json: String,
        host: Function<'_, String, Promise<String>>,
    ) -> Result<PromiseRaw<'env, String>> {
        let (report, ctx) = (json(&report_json)?, json(&context_json)?);
        let (reporter, host) = (self.0.clone(), async_host(host)?);
        env.spawn_future(async move { Ok(envelope(reporter.report(&report, &ctx, &host).await)) })
    }

    /// Posts the held results that are ready.
    #[napi(
        ts_args_type = "contextJson: string, host: (request: string) => Promise<string>",
        ts_return_type = "Promise<string>"
    )]
    pub fn end_pass<'env>(
        &self,
        env: &'env Env,
        context_json: String,
        host: Function<'_, String, Promise<String>>,
    ) -> Result<PromiseRaw<'env, String>> {
        let ctx = json(&context_json)?;
        let (reporter, host) = (self.0.clone(), async_host(host)?);
        env.spawn_future(async move {
            Ok(envelope(reporter.end_pass(&ctx, &host).await.map(|()| Js::Undef)))
        })
    }
}

/// The sandbox manager (`core::sandboxes::engine`) over a host function it
/// keeps; one per data folder.
#[napi]
pub struct NativeSandboxEngine(Engine<KeptHost>);

#[napi]
impl NativeSandboxEngine {
    #[napi(
        constructor,
        ts_args_type = "dataDir: string, host: (request: string) => Promise<string>"
    )]
    pub fn new(data_dir: String, host: Function<'_, String, Promise<String>>) -> Result<Self> {
        Ok(NativeSandboxEngine(Engine::new(data_dir, kept_host(host)?)))
    }

    /// Run one operation; answers `{ ok? }` or `{ error: { message, status? } }`.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn call<'env>(
        &self,
        env: &'env Env,
        op: String,
        args_json: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let (engine, args) = (self.0.clone(), json(&args_json)?);
        env.spawn_future(async move {
            let answer = match engine.call(&op, args).await {
                Ok(value) => Js::obj(vec![("ok", value)]),
                Err(refusal) => Js::obj(vec![("error", refusal.to_js())]),
            };
            Ok(answer.stringify().unwrap_or_default())
        })
    }
}
