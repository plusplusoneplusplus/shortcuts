//! N-API binding for the Codex app-server client
//! (`coc_native_core::codex::client`): one process shared by turns, threads
//! loaded once, steering and interrupts.
//!
//! A turn's output (exec-style events as JSON text, then `done` or `error`)
//! comes through the callback given to `runTurn`, one batch per wire batch,
//! in order. The callback is held until the turn's last output.

use std::collections::HashMap;

use coc_native_core::codex::client::{CodexClient, ThreadOptions, TurnOutput};
use coc_native_core::codex::CodexAppServerSpawnOptions;
use napi::bindgen_prelude::{Env, Function, PromiseRaw, Result};
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use napi_derive::napi;

const OUTPUT_QUEUE: usize = 1024;

/// How to launch `codex`: `command [...prefixArgs, 'app-server', '--listen',
/// 'stdio://']`. `env` is the whole environment; omitted, the server
/// inherits this process's.
#[napi(object)]
pub struct CodexAppServerConnectionOptions {
    pub command: String,
    pub prefix_args: Vec<String>,
    pub env: Option<HashMap<String, String>>,
}

/// Thread options, in the SDK's `ThreadOptions` vocabulary.
#[napi(object)]
pub struct CodexClientThreadOptions {
    pub model: Option<String>,
    pub working_directory: Option<String>,
    /// `sandbox` (default `danger-full-access`).
    pub sandbox_mode: Option<String>,
    /// `approvalPolicy` (default `never`).
    pub approval_policy: Option<String>,
    /// `turn/start`'s `effort`.
    pub model_reasoning_effort: Option<String>,
}

/// One thing a turn produced: `event` (`event` is exec-style event JSON),
/// then `done`, or `error` (`message`, what the turn throws). `done` or
/// `error` comes last, once.
#[napi(object)]
pub struct CodexClientTurnOutput {
    pub kind: String,
    pub event: Option<String>,
    pub message: Option<String>,
}

impl From<TurnOutput> for CodexClientTurnOutput {
    fn from(output: TurnOutput) -> Self {
        match output {
            TurnOutput::Event(event) => {
                Self { kind: "event".into(), event: Some(event), message: None }
            }
            TurnOutput::Done => Self { kind: "done".into(), event: None, message: None },
            TurnOutput::Error(message) => {
                Self { kind: "error".into(), event: None, message: Some(message) }
            }
        }
    }
}

fn spawn_options(options: CodexAppServerConnectionOptions) -> CodexAppServerSpawnOptions {
    CodexAppServerSpawnOptions {
        command: options.command,
        prefix_args: options.prefix_args,
        env: options.env.map(|env| env.into_iter().collect()),
    }
}

/// A Codex client on one `codex app-server` process.
#[napi]
pub struct NativeCodexClient {
    client: CodexClient,
}

#[napi]
impl NativeCodexClient {
    /// With `idleClose`, the process stops whenever no turn runs.
    #[napi(constructor)]
    pub fn new(idle_close: bool) -> Self {
        Self { client: CodexClient::new(idle_close) }
    }

    /// Start the process now (prewarm). Rejects with the reason it could not
    /// start or `Codex app-server client is closed`.
    #[napi(ts_return_type = "Promise<void>")]
    pub fn connect<'env>(
        &self,
        env: &'env Env,
        spawn: CodexAppServerConnectionOptions,
    ) -> Result<PromiseRaw<'env, ()>> {
        let reply = self.client.connect(spawn_options(spawn));
        env.spawn_future(async move {
            match reply.await {
                Ok(Ok(())) => Ok(()),
                Ok(Err(reason)) => Err(napi::Error::from_reason(reason)),
                Err(_) => {
                    Err(napi::Error::from_reason(coc_native_core::codex::client::CLIENT_CLOSED))
                }
            }
        })
    }

    /// The `config` (JSON object text, e.g. `mcp_servers`) new and resumed
    /// threads load with; a change restarts a process that loaded threads.
    #[napi]
    pub fn set_thread_config(&self, config_json: Option<String>) {
        self.client.set_thread_config(config_json);
    }

    /// Run a turn on `threadId` (`null` starts a thread). `inputJson` is the
    /// SDK-style input as JSON text. Returns the turn's handle for `cancel`.
    #[napi]
    pub fn run_turn(
        &self,
        spawn: CodexAppServerConnectionOptions,
        thread_id: Option<String>,
        options: CodexClientThreadOptions,
        input_json: String,
        on_output: Function<'_, Vec<CodexClientTurnOutput>, ()>,
    ) -> Result<u32> {
        let deliver = on_output
            .build_threadsafe_function::<Vec<CodexClientTurnOutput>>()
            .callee_handled::<false>()
            .max_queue_size::<OUTPUT_QUEUE>()
            .build()?;
        let options = ThreadOptions {
            model: options.model,
            working_directory: options.working_directory,
            sandbox_mode: options.sandbox_mode,
            approval_policy: options.approval_policy,
            reasoning_effort: options.model_reasoning_effort,
        };
        let id = self.client.run_turn(
            spawn_options(spawn),
            thread_id,
            options,
            input_json,
            Box::new(move |batch| {
                let batch = batch.into_iter().map(CodexClientTurnOutput::from).collect();
                deliver.call(batch, ThreadsafeFunctionCallMode::Blocking);
            }),
        );
        Ok(u32::try_from(id).unwrap_or(u32::MAX))
    }

    /// Abort a turn: interrupt it once it runs; it ends `Request aborted`.
    #[napi]
    pub fn cancel(&self, turn: u32) {
        self.client.cancel(u64::from(turn));
    }

    /// Whether a turn of `threadId` is running.
    #[napi]
    pub fn has_active_turn(&self, thread_id: String) -> bool {
        self.client.has_active_turn(&thread_id)
    }

    /// Steer the running turn of `threadId`; `false` when no turn is live or
    /// Codex refused.
    #[napi(ts_return_type = "Promise<boolean>")]
    pub fn steer<'env>(
        &self,
        env: &'env Env,
        thread_id: String,
        input_json: String,
    ) -> Result<PromiseRaw<'env, bool>> {
        let reply = self.client.steer(thread_id, input_json);
        env.spawn_future(async move { Ok(reply.await.unwrap_or(false)) })
    }

    /// Stop the process; running turns end `Codex app-server closed`, later
    /// work `Codex app-server client is closed`.
    #[napi]
    pub fn close(&self) {
        self.client.close();
    }
}
