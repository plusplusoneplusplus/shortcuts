//! N-API binding for the plugin store (core `plugins::store`): one object per
//! data dir, holding its cached previews and the queue of operations that
//! change its state. `src/plugin-service.ts` wraps it.
//!
//! Requests to GitHub go out natively with the token `token_for` answers for
//! the repo, unless the caller passes `fetch`, a host function that answers
//! them instead (tests).

use std::sync::Arc;

use coc_native_core::plugins::github::{http_get, HttpAnswer, PluginHost, RepoToken};
use coc_native_core::plugins::store::{changes_state, Context, PluginStore};
use coc_native_core::plugins::{result_json, Json, PluginError, PluginErrorKind};
use coc_native_core::providers::util::iso_from_millis;
use napi::bindgen_prelude::{Buffer, Env, Function, Promise, PromiseRaw};
use napi::threadsafe_function::ThreadsafeFunction;
use napi::tokio::runtime::Handle;
use napi::tokio::sync::oneshot;
use napi::{Error, Result, Status};
use napi_derive::napi;
use parking_lot::Mutex;
use serde_json::{json, Value};

/// A host function's answer: JSON text, `{ error: id, message }` when it threw.
type HostFunction<'a, T> = Function<'a, String, Promise<T>>;
type HostCall<T> = ThreadsafeFunction<String, Promise<T>, String, Status, false>;

#[napi(object)]
pub struct NativePluginHttpAnswer {
    pub status: u32,
    pub body: Buffer,
    /// The number of the error the host function threw, with its message.
    pub error: Option<u32>,
    pub message: Option<String>,
}

/// Answers a store running on a worker thread: waits there for the host
/// functions and the network.
struct Host {
    runtime: Handle,
    token_for: HostCall<String>,
    fetch: Option<HostCall<NativePluginHttpAnswer>>,
}

impl Host {
    fn ask<T: napi::bindgen_prelude::FromNapiValue + Send + 'static>(
        &self,
        function: &HostCall<T>,
        argument: String,
    ) -> std::result::Result<T, PluginError> {
        let answer = async { function.call_async(argument).await?.await };
        self.runtime.block_on(answer).map_err(|e| PluginError::other(e.reason.to_string()))
    }
}

fn thrown(id: u32, message: Option<String>) -> PluginError {
    PluginError { kind: PluginErrorKind::Host(id), message: message.unwrap_or_default() }
}

impl PluginHost for Host {
    fn token(&self, remote_url: &str) -> std::result::Result<RepoToken, PluginError> {
        let answer = self.ask(&self.token_for, remote_url.to_owned())?;
        let answer: Value =
            serde_json::from_str(&answer).map_err(|e| PluginError::other(e.to_string()))?;
        let field = |key: &str| answer[key].as_str().map(str::to_owned);
        match answer["error"].as_u64() {
            Some(id) => Err(thrown(id as u32, field("message"))),
            None => Ok(RepoToken { token: field("token"), login: field("login") }),
        }
    }

    fn get(
        &self,
        url: &str,
        headers: &[(&str, String)],
    ) -> std::result::Result<HttpAnswer, PluginError> {
        let Some(fetch) = &self.fetch else {
            return self.runtime.block_on(http_get(url, headers));
        };
        let headers: serde_json::Map<String, Value> =
            headers.iter().map(|(k, v)| ((*k).to_owned(), v.clone().into())).collect();
        let answer = self.ask(fetch, json!({ "url": url, "headers": headers }).to_string())?;
        match answer.error {
            Some(id) => Err(thrown(id, answer.message)),
            None => {
                Ok(HttpAnswer { status: answer.status as u16, body: Some(answer.body.to_vec()) })
            }
        }
    }
}

#[napi]
pub struct NativePluginStore {
    store: Arc<PluginStore>,
    /// Done when the last queued change is.
    last: Mutex<Option<oneshot::Receiver<()>>>,
}

#[napi]
impl NativePluginStore {
    /// `root` is `<dataDir>/plugins`.
    #[napi(constructor)]
    pub fn new(root: String) -> Self {
        Self { store: Arc::new(PluginStore::new(&root)), last: Mutex::default() }
    }

    /// Run one operation with its arguments as JSON text; answers
    /// `{ ok } | { error }` JSON text. Changes run one at a time, in the order
    /// they were asked for.
    #[napi(
        ts_args_type = "op: string, argsJson: string, cwd: string, home: string, nowMs: number, tokenFor: (remoteUrl: string) => Promise<string>, fetch?: ((request: string) => Promise<NativePluginHttpAnswer>) | undefined | null",
        ts_return_type = "Promise<string>"
    )]
    #[allow(clippy::too_many_arguments)]
    pub fn run<'env>(
        &self,
        env: &'env Env,
        op: String,
        args_json: String,
        cwd: String,
        home: String,
        now_ms: f64,
        token_for: HostFunction<'_, String>,
        fetch: Option<HostFunction<'_, NativePluginHttpAnswer>>,
    ) -> Result<PromiseRaw<'env, String>> {
        let args = Json::parse(&args_json)
            .ok_or_else(|| Error::from_reason("plugins: invalid JSON argument"))?;
        let token_for = token_for.build_threadsafe_function().callee_handled::<false>().build()?;
        let fetch = fetch
            .map(|f| f.build_threadsafe_function().callee_handled::<false>().build())
            .transpose()?;
        let store = self.store.clone();
        let (done, wait) = oneshot::channel::<()>();
        let before = if changes_state(&op) { self.last.lock().replace(wait) } else { None };
        env.spawn_future(async move {
            if let Some(before) = before {
                // An error means the change before this one ended without a word.
                let _ = before.await;
            }
            let host = Host { runtime: Handle::current(), token_for, fetch };
            napi::tokio::task::spawn_blocking(move || {
                let _done = done;
                let now = iso_from_millis(now_ms as i64);
                let context = Context { host: &host, cwd: &cwd, home: &home, now: &now };
                result_json(store.run(&op, &args, &context))
            })
            .await
            .map_err(|e| Error::from_reason(e.to_string()))
        })
    }
}
