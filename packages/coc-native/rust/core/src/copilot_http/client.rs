//! [`Client`]: one completion at a time per call, with the model catalog
//! shared between calls.
//!
//! - The catalog is fetched once per credential identity and model, shared by
//!   concurrent callers, and kept for five minutes. Its fetch has its own
//!   30 s deadline: a caller that gives up never aborts it for its peers.
//! - A failed fetch leaves nothing cached; a 401 clears every catalog.
//! - [`Client::cleanup`] stops catalog fetches and clears the cache; a
//!   caller's own request stops with the token it passed.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use coc_base::CancellationToken;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use tokio::sync::watch;

use super::binding::{binding_for, default_bindings, Api, Binding};
use super::catalog::{endpoint_metadata, validate_catalog};
use super::error::{Code, DirectError};
use super::transport::{endpoint_origin, request_json, Failure};
use super::wire::{parse_completion, serialize_completion, Options};

const CATALOG_TTL_MS: u64 = 300_000;
const CATALOG_DEADLINE: Duration = Duration::from_secs(30);
const MAX_CATALOGS: usize = 32;

/// The credential the caller read for this completion.
#[derive(Clone, Debug, serde::Deserialize)]
pub struct Credential {
    pub token: String,
    pub host: String,
    pub login: String,
    /// The configured credential source (`cli-config`, `copilot-cli`, ...).
    pub source: String,
}

/// A request that passed every local check, ready to send.
#[derive(Debug)]
pub struct Prepared {
    pub model: String,
    pub api: Api,
    pub binding: Binding,
    pub body: String,
    pub options: Options,
    origin: String,
    /// Set once the inference POST is about to go out.
    pub dispatched: AtomicBool,
}

/// A completed answer; `to_json` is the shape TypeScript returns.
#[derive(Clone, Debug, PartialEq)]
pub struct Completion {
    pub text: String,
    pub model: String,
    pub api: Api,
    pub reported_model: String,
    pub request_id: Option<String>,
    pub usage: super::wire::Usage,
    pub total_nano_aiu: Option<u64>,
    pub cache_hit: bool,
    pub catalog_endpoint_metadata: &'static str,
    pub catalog_ms: u64,
    pub inference_ms: u64,
}

impl Completion {
    pub fn to_json(&self) -> Value {
        let mut out = json!({
            "text": self.text,
            "reportedModel": self.reported_model,
            "cacheHit": self.cache_hit,
            "catalogEndpointMetadata": self.catalog_endpoint_metadata,
            "catalogMs": self.catalog_ms,
            "inferenceMs": self.inference_ms,
        });
        let set = |out: &mut Value, key: &str, value: Option<Value>| {
            if let Some(value) = value {
                out[key] = value;
            }
        };
        set(&mut out, "requestId", self.request_id.clone().map(Value::from));
        set(&mut out, "tokenUsage", self.usage.token_usage.clone());
        set(&mut out, "usageUnavailableReason", self.usage.unavailable_reason.map(Value::from));
        set(&mut out, "tokenCounts", self.usage.token_counts.clone());
        set(&mut out, "totalNanoAiu", self.total_nano_aiu.map(Value::from));
        out
    }
}

type CatalogResult = Option<Result<Arc<Value>, DirectError>>;

struct Entry {
    id: u64,
    data: Option<Arc<Value>>,
    expires: u64,
    pending: Option<watch::Receiver<CatalogResult>>,
}

#[derive(Default)]
struct State {
    identity: Option<String>,
    /// Insertion order, oldest first, like a JavaScript `Map`.
    catalogs: Vec<(String, Entry)>,
    stop: CancellationToken,
}

type Clock = Arc<dyn Fn() -> u64 + Send + Sync>;

pub struct Client {
    endpoint: Option<String>,
    trusted: bool,
    bindings: Map<String, Value>,
    http: reqwest::Client,
    state: Arc<Mutex<State>>,
    next_id: AtomicU64,
    clock: Clock,
    catalog_deadline: Duration,
}

fn wall_clock() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn elapsed_ms(since: Instant) -> u64 {
    since.elapsed().as_millis() as u64
}

impl Client {
    /// `endpoint` defaults to the public Copilot API. `trusted` means the
    /// embedder's own endpoint policy approved it (tests, enterprise hosts),
    /// which also lifts the `github.com` credential host rule. `bindings`
    /// replaces the built-in model bindings.
    pub fn new(
        endpoint: Option<String>,
        trusted: bool,
        bindings: Option<Map<String, Value>>,
    ) -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("Copilot HTTP client: {e}"))?;
        Ok(Self {
            endpoint,
            trusted,
            bindings: bindings.unwrap_or_else(default_bindings),
            http,
            state: Arc::default(),
            next_id: AtomicU64::new(1),
            clock: Arc::new(wall_clock),
            catalog_deadline: CATALOG_DEADLINE,
        })
    }

    /// A clock in milliseconds for the catalog lifetime (tests).
    pub fn with_clock(mut self, clock: impl Fn() -> u64 + Send + Sync + 'static) -> Self {
        self.clock = Arc::new(clock);
        self
    }

    /// A shorter catalog deadline (tests).
    pub fn with_catalog_deadline(mut self, deadline: Duration) -> Self {
        self.catalog_deadline = deadline;
        self
    }

    pub fn endpoint_origin(&self) -> Result<String, DirectError> {
        endpoint_origin(self.endpoint.as_deref(), self.trusted)
    }

    pub fn binding(&self, model: &Value) -> Result<Binding, DirectError> {
        binding_for(Some(model), &self.bindings)
    }

    /// Without an embedder policy, only `github.com` credentials have a
    /// verified endpoint.
    pub fn check_credential_host(&self, host: &str) -> Result<(), DirectError> {
        if !self.trusted && host != "github.com" {
            return Err(DirectError::new(
                Code::UnsupportedHost,
                "Selected credential host has no verified direct endpoint binding.",
            ));
        }
        Ok(())
    }

    /// Every check that needs no credential and no network, in the order the
    /// TypeScript ran them: endpoint, binding, protocol, body.
    pub fn prepare(&self, input: &str, keys: &[String]) -> Result<Prepared, DirectError> {
        let origin = self.endpoint_origin()?;
        // Raw fields: message text may hold lone surrogates, which a `Value` cannot.
        let fields: std::collections::BTreeMap<String, &serde_json::value::RawValue> =
            serde_json::from_str(input).map_err(|_| {
                DirectError::not_eligible("Direct completion requires ordered text messages.")
            })?;
        let field = |key: &str| -> Value {
            fields
                .get(key)
                .and_then(|raw| serde_json::from_str(raw.get()).ok())
                .unwrap_or(Value::Null)
        };
        let binding = self.binding(&field("model"))?;
        let model = field("model").as_str().expect("validated").to_string();
        if field("api").as_str().and_then(Api::parse) != Some(binding.api) {
            return Err(DirectError::new(
                Code::UnsupportedModel,
                "Wire API contradicts the selected model binding.",
            ));
        }
        let (body, options) = serialize_completion(input, keys, &model, &binding)?;
        Ok(Prepared {
            model,
            api: binding.api,
            binding,
            body,
            options,
            origin,
            dispatched: AtomicBool::new(false),
        })
    }

    /// Send a prepared completion with the caller's credential. `Ok(None)`
    /// means `cancel` fired first; the caller already knows why.
    pub async fn complete(
        &self,
        prepared: &Prepared,
        credential: &Credential,
        cancel: &CancellationToken,
    ) -> Result<Option<Completion>, DirectError> {
        let mut request_id = None;
        let result = self.complete_inner(prepared, credential, cancel, &mut request_id).await;
        match result {
            Ok(done) => Ok(Some(done)),
            Err(Failure::Cancelled) => Ok(None),
            Err(Failure::Error(mut error)) => {
                error.inference_dispatched = prepared.dispatched.load(Ordering::SeqCst);
                if error.request_id.is_none() {
                    error.request_id = request_id;
                }
                if error.code == Code::AuthFailed {
                    self.state.lock().unwrap().catalogs.clear();
                }
                Err(error)
            }
        }
    }

    async fn complete_inner(
        &self,
        prepared: &Prepared,
        credential: &Credential,
        cancel: &CancellationToken,
        request_id: &mut Option<String>,
    ) -> Result<Completion, Failure> {
        let start = Instant::now();
        self.check_credential_host(&credential.host)?;
        let (mut catalog_rx, cached, cache_hit) = self.catalog_for(prepared, credential);
        let catalog = match cached {
            Some(data) => data,
            None => {
                let rx = catalog_rx.as_mut().expect("pending catalog");
                let waited = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return Err(Failure::Cancelled),
                    value = rx.wait_for(Option::is_some) => value,
                };
                let value = waited.map_err(|_| DirectError::upstream())?.clone();
                value.expect("some")?
            }
        };
        validate_catalog(&catalog, &prepared.model, &prepared.binding, Some(&prepared.options))?;
        let catalog_ms = elapsed_ms(start);
        let catalog_end = Instant::now();
        if cancel.is_cancelled() {
            return Err(Failure::Cancelled);
        }
        prepared.dispatched.store(true, Ordering::SeqCst);
        let url = format!(
            "{}/{}",
            prepared.origin,
            if prepared.api == Api::Responses { "responses" } else { "chat/completions" }
        );
        let response =
            request_json(&self.http, &url, &credential.token, Some(prepared.body.clone()), cancel)
                .await?;
        *request_id = response.request_id.clone();
        let parsed = parse_completion(&response.data, prepared.api, &prepared.binding)?;
        Ok(Completion {
            text: parsed.text,
            model: prepared.model.clone(),
            api: prepared.api,
            reported_model: parsed.reported_model,
            request_id: response.request_id,
            usage: parsed.usage,
            total_nano_aiu: parsed.total_nano_aiu,
            cache_hit,
            catalog_endpoint_metadata: endpoint_metadata(&catalog, &prepared.model),
            catalog_ms,
            inference_ms: elapsed_ms(catalog_end),
        })
    }

    /// The cached catalog, or a receiver for the shared fetch (started here
    /// when there is none), and whether the cache was hit.
    fn catalog_for(
        &self,
        prepared: &Prepared,
        credential: &Credential,
    ) -> (Option<watch::Receiver<CatalogResult>>, Option<Arc<Value>>, bool) {
        // Fingerprints stay private: never in diagnostics or logs.
        let identity = {
            let parts = json!([
                prepared.origin,
                credential.source,
                credential.host,
                credential.login,
                credential.token
            ]);
            let digest = Sha256::digest(parts.to_string().as_bytes());
            digest.iter().map(|b| format!("{b:02x}")).collect::<String>()
        };
        let now = (self.clock)();
        let mut state = self.state.lock().unwrap();
        if state.identity.as_deref() != Some(identity.as_str()) {
            state.catalogs.clear();
            state.identity = Some(identity.clone());
        }
        let key = format!("{identity}:{}", prepared.model);
        let position = state.catalogs.iter().position(|(k, _)| *k == key);
        if let Some(index) = position {
            let entry = &state.catalogs[index].1;
            let hit = entry.data.is_some() && entry.expires > now;
            if hit {
                return (None, entry.data.clone(), true);
            }
            if let Some(rx) = &entry.pending {
                return (Some(rx.clone()), None, false);
            }
            state.catalogs.remove(index);
        }
        if state.catalogs.len() >= MAX_CATALOGS {
            state.catalogs.remove(0);
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = watch::channel(None);
        state
            .catalogs
            .push((key.clone(), Entry { id, data: None, expires: 0, pending: Some(rx.clone()) }));
        let stop = state.stop.clone();
        drop(state);

        let http = self.http.clone();
        let url = format!("{}/models", prepared.origin);
        let token = credential.token.clone();
        let model = prepared.model.clone();
        let binding = prepared.binding.clone();
        let shared = self.state.clone();
        let clock = self.clock.clone();
        let deadline = self.catalog_deadline;
        tokio::spawn(async move {
            let never = CancellationToken::new();
            let result = tokio::select! {
                biased;
                _ = stop.cancelled() => Err(DirectError::new(Code::Cancelled, "Copilot HTTP work was stopped.")),
                _ = tokio::time::sleep(deadline) => Err(DirectError::new(Code::Timeout, "Copilot catalog deadline expired.")),
                response = request_json(&http, &url, &token, None, &never) => match response {
                    Ok(response) => validate_catalog(&response.data, &model, &binding, None).map(|_| Arc::new(response.data)),
                    Err(Failure::Error(error)) => Err(error),
                    Err(Failure::Cancelled) => Err(DirectError::upstream()),
                },
            };
            {
                let mut state = shared.lock().unwrap();
                let index = state.catalogs.iter().position(|(_, e)| e.id == id);
                if let Some(index) = index {
                    match &result {
                        Ok(data) => {
                            let entry = &mut state.catalogs[index].1;
                            entry.data = Some(data.clone());
                            entry.expires = clock() + CATALOG_TTL_MS;
                            entry.pending = None;
                        }
                        Err(_) => {
                            state.catalogs.remove(index);
                        }
                    }
                }
            }
            let _ = tx.send(Some(result));
        });
        (Some(rx), None, false)
    }

    /// Stop catalog fetches and forget every catalog and identity.
    pub fn cleanup(&self) {
        let mut state = self.state.lock().unwrap();
        state.stop.cancel();
        state.stop = CancellationToken::new();
        state.catalogs.clear();
        state.identity = None;
    }
}

#[cfg(test)]
mod tests;
