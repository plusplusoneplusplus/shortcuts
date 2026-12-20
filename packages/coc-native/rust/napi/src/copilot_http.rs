//! N-API bindings for direct Copilot HTTP inference
//! (`coc_native_core::copilot_http`).
//!
//! The TypeScript client (`coc-agent-sdk/src/copilot-http/client.ts`) keeps
//! what needs JavaScript: reading the credential (the Copilot CLI and custom
//! resolvers), an embedder's endpoint policy callback, the caller's
//! `AbortSignal`, and logging. Everything else is here:
//!
//! - [`NativeCopilotHttp::prepare`]: endpoint, binding, protocol and body
//!   checks, with no credential and no network.
//! - [`NativeCopilotHttp::complete`]: the shared catalog and the inference
//!   request, cancelled through a [`ProviderCancel`].
//!
//! Results and failures are JSON envelopes: `{"ok":true,"value":...}` or
//! `{"ok":false,"error":{code,message,inferenceDispatched,requestId?}}`.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use coc_native_core::copilot_http::binding::default_bindings;
use coc_native_core::copilot_http::{Client, Credential, DirectError, Prepared};
use napi::bindgen_prelude::{Env, PromiseRaw, Result};
use napi_derive::napi;
use serde_json::{json, Map, Value};

use crate::providers::ProviderCancel;

fn ok(value: Value) -> String {
    json!({ "ok": true, "value": value }).to_string()
}

fn fail(error: &DirectError) -> String {
    json!({ "ok": false, "error": error }).to_string()
}

fn envelope(result: std::result::Result<Value, DirectError>) -> String {
    match result {
        Ok(value) => ok(value),
        Err(error) => fail(&error),
    }
}

/// The built-in model bindings, as JSON.
#[napi]
pub fn copilot_http_default_bindings() -> String {
    Value::Object(default_bindings()).to_string()
}

/// One prepared completion: its checks passed (or `errorJson` says why not).
#[napi]
pub struct CopilotHttpPrepared {
    inner: Option<Arc<Prepared>>,
    error_json: Option<String>,
}

#[napi]
impl CopilotHttpPrepared {
    /// The failure envelope, when a local check failed.
    #[napi(getter)]
    pub fn error_json(&self) -> Option<String> {
        self.error_json.clone()
    }

    /// Whether the inference request was sent (failures after it may have
    /// been billed).
    #[napi(getter)]
    pub fn dispatched(&self) -> bool {
        self.inner.as_ref().is_some_and(|p| p.dispatched.load(Ordering::SeqCst))
    }
}

/// A direct Copilot HTTP client with its catalog cache.
#[napi]
pub struct NativeCopilotHttp {
    client: Arc<Client>,
}

#[napi]
impl NativeCopilotHttp {
    /// `trusted`: the embedder's own endpoint policy approved `endpoint`.
    /// `bindingsJson`: a JSON object of model bindings replacing the defaults.
    #[napi(constructor)]
    pub fn new(
        endpoint: Option<String>,
        trusted: bool,
        bindings_json: Option<String>,
    ) -> Result<Self> {
        let bindings = match bindings_json {
            None => None,
            Some(text) => Some(serde_json::from_str::<Map<String, Value>>(&text).map_err(|e| {
                napi::Error::from_reason(format!("bindings are not a JSON object: {e}"))
            })?),
        };
        let client = Client::new(endpoint, trusted, bindings).map_err(napi::Error::from_reason)?;
        Ok(Self { client: Arc::new(client) })
    }

    /// The endpoint origin, or why the endpoint is not allowed.
    #[napi]
    pub fn check_endpoint(&self) -> String {
        envelope(self.client.endpoint_origin().map(Value::from))
    }

    /// The validated binding for `model`, as JSON.
    #[napi]
    pub fn check_binding(&self, model_json: String) -> String {
        let model: Value = serde_json::from_str(&model_json).unwrap_or(Value::Null);
        envelope(self.client.binding(&model).map(|b| b.to_json()))
    }

    #[napi]
    pub fn check_credential_host(&self, host: String) -> String {
        envelope(self.client.check_credential_host(&host).map(|_| Value::Null))
    }

    /// Run every local check for `inputJson` (`keys` are the caller's
    /// `Object.keys(input)`).
    #[napi]
    pub fn prepare(&self, input_json: String, keys: Vec<String>) -> CopilotHttpPrepared {
        match self.client.prepare(&input_json, &keys) {
            Ok(prepared) => {
                CopilotHttpPrepared { inner: Some(Arc::new(prepared)), error_json: None }
            }
            Err(error) => CopilotHttpPrepared { inner: None, error_json: Some(fail(&error)) },
        }
    }

    /// Send a prepared completion with `credentialJson`
    /// (`{token, host, login, source}`). Resolves an envelope; a cancelled
    /// call resolves `{"ok":true,"value":null}`.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn complete<'env>(
        &self,
        env: &'env Env,
        prepared: &CopilotHttpPrepared,
        credential_json: String,
        cancel: Option<&ProviderCancel>,
    ) -> Result<PromiseRaw<'env, String>> {
        let client = self.client.clone();
        let prepared = prepared.inner.clone();
        let token = cancel.map(|c| c.token.clone()).unwrap_or_default();
        env.spawn_future(async move {
            let Some(prepared) = prepared else {
                return Ok(fail(&DirectError::upstream()));
            };
            let credential: Credential = match serde_json::from_str(&credential_json) {
                Ok(c) => c,
                Err(_) => return Ok(fail(&DirectError::upstream())),
            };
            Ok(match client.complete(&prepared, &credential, &token).await {
                Ok(Some(done)) => ok(done.to_json()),
                Ok(None) => ok(Value::Null),
                Err(error) => fail(&error),
            })
        })
    }

    /// Stop catalog fetches and forget every cached catalog.
    #[napi]
    pub fn cleanup(&self) {
        self.client.cleanup();
    }
}
