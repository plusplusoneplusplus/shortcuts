//! N-API bindings for the git hosting providers (`coc_native_core::providers`).
//!
//! The surface is JSON text in, JSON text out, so the TypeScript wrapper
//! (`src/providers.ts`) keeps the old `coc-git-providers` API without a
//! binding per method:
//!
//! - [`ProviderServiceHandle`]: one pull request service (GitHub or Azure
//!   DevOps). `call(method, argsJson, cancel?)` runs a service method.
//! - [`WorkItemsHandle`]: the same for work items.
//! - [`providers_call`]: the stateless account and remote functions.
//! - [`providers_configure`] and [`providers_token_call`]: the Azure DevOps
//!   token resolver. Acquiring a token needs the Microsoft auth SDK, which
//!   lives behind JavaScript, so the host registers one callback for it.
//!
//! Failures resolve as `{"ok":false,"error":<ProviderError>}` and the wrapper
//! rebuilds the error classes callers match on.

use std::future::Future;
use std::sync::{Arc, OnceLock};

use coc_native_core::providers::dispatch::{
    call_account_function, HostCallback, Service, WorkItems,
};
use coc_native_core::providers::factory::{
    CreateOutcome, Credentials, ProviderServices, ServiceOptions,
};
use coc_native_core::providers::github::GitHubConfig;
use coc_native_core::providers::token::{
    AccessToken, AdoCliAccount, AdoTokenResolver, ResolveAdoAccessTokenOptions, TokenFetcher,
    TokenRequest, TokenResolverOptions,
};
use coc_native_core::providers::{CancellationToken, ProviderError, ProviderResult};
use napi::bindgen_prelude::{Env, Error, Function, Promise, PromiseRaw, Result, Status};
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use napi_derive::napi;
use serde_json::{json, Value};

fn envelope(result: ProviderResult<Value>) -> String {
    match result {
        Ok(value) => json!({ "ok": true, "value": value }).to_string(),
        Err(error) => json!({
            "ok": false,
            "error": serde_json::to_value(&error).unwrap_or_else(|_| json!({"kind": "other", "message": error.message()})),
        })
        .to_string(),
    }
}

fn parse_args(text: &str) -> ProviderResult<Value> {
    serde_json::from_str(text)
        .map_err(|e| ProviderError::other(format!("arguments are not valid JSON: {e}")))
}

type HostFunction<'a> = Function<'a, String, Promise<String>>;

/// A host function (JSON text in, a promise of JSON text out) as a callback
/// the Rust code can await.
fn host_callback(function: HostFunction<'_>) -> Result<HostCallback> {
    let tsfn =
        Arc::new(function.build_threadsafe_function::<String>().callee_handled::<false>().build()?);
    Ok(Arc::new(move |request: Value| {
        let tsfn = tsfn.clone();
        Box::pin(async move {
            let promise =
                tsfn.call_async(request.to_string()).await.map_err(|e| e.reason.to_string())?;
            let text = promise.await.map_err(|e| e.reason.to_string())?;
            serde_json::from_str(&text).map_err(|e| e.to_string())
        })
    }))
}

fn spawn_envelope<'env>(
    env: &'env Env,
    future: impl std::future::Future<Output = ProviderResult<Value>> + Send + 'static,
) -> Result<PromiseRaw<'env, String>> {
    env.spawn_future(async move { Ok(envelope(future.await)) })
}

/// Cancels the calls it was passed to (the `AbortSignal` of the old API).
#[napi]
pub struct ProviderCancel {
    pub(crate) token: CancellationToken,
}

#[napi]
impl ProviderCancel {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self { token: CancellationToken::new() }
    }

    #[napi]
    pub fn cancel(&self) {
        self.token.cancel();
    }
}

/// A pull request service, or why there is none: `status` is `service`,
/// `no-ado-credentials`, `none` or `error` (then `errorJson` says why).
#[napi]
pub struct ProviderServiceHandle {
    service: Option<Arc<Service>>,
    status: String,
    error_json: Option<String>,
}

impl ProviderServiceHandle {
    fn of(service: Arc<Service>) -> Self {
        Self { service: Some(service), status: "service".into(), error_json: None }
    }

    fn without(status: &str) -> Self {
        Self { service: None, status: status.into(), error_json: None }
    }

    fn failed(error: ProviderError) -> Self {
        Self {
            service: None,
            status: "error".into(),
            error_json: serde_json::to_string(&error).ok(),
        }
    }
}

#[napi]
impl ProviderServiceHandle {
    #[napi(getter)]
    pub fn status(&self) -> String {
        self.status.clone()
    }

    #[napi(getter)]
    pub fn error_json(&self) -> Option<String> {
        self.error_json.clone()
    }

    /// A GitHub service for one repository (`createGitHubPullRequestsAdapter`).
    #[napi(factory)]
    pub fn github(token: String, owner: String, repo: String, base_url: Option<String>) -> Self {
        match Service::github(GitHubConfig { token, owner, repo, base_url }) {
            Ok(service) => Self::of(Arc::new(service)),
            Err(error) => Self::failed(error),
        }
    }

    /// An Azure DevOps service (`createAdoPullRequestsAdapter`).
    #[napi(factory)]
    pub fn ado(
        org_url: String,
        token: String,
        project: Option<String>,
        repo: Option<String>,
    ) -> Self {
        match Service::ado(&org_url, token, project, repo, None) {
            Ok(service) => Self::of(Arc::new(service)),
            Err(error) => Self::failed(error),
        }
    }

    /// The optional methods this service has, as JSON.
    #[napi]
    pub fn capabilities(&self) -> String {
        self.service
            .as_ref()
            .and_then(|s| serde_json::to_string(&s.capabilities()).ok())
            .unwrap_or_else(|| "{}".into())
    }

    /// Run `method` with positional JSON `argsJson`; resolves an envelope.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn call<'env>(
        &self,
        env: &'env Env,
        method: String,
        args_json: String,
        cancel: Option<&ProviderCancel>,
    ) -> Result<PromiseRaw<'env, String>> {
        let service = self.service.clone();
        let token = cancel.map(|c| c.token.clone());
        spawn_envelope(env, async move {
            let service = service.ok_or_else(|| ProviderError::other("no provider service"))?;
            service.call(&method, &parse_args(&args_json)?, token.as_ref()).await
        })
    }
}

/// A work item service (GitHub issues or Azure DevOps work items).
#[napi]
pub struct WorkItemsHandle {
    service: Option<Arc<WorkItems>>,
}

#[napi]
impl WorkItemsHandle {
    #[napi(factory)]
    pub fn github(token: String, owner: String, repo: String, base_url: Option<String>) -> Self {
        Self {
            service: WorkItems::github(GitHubConfig { token, owner, repo, base_url })
                .ok()
                .map(Arc::new),
        }
    }

    #[napi(factory)]
    pub fn ado(org_url: String, token: String) -> Self {
        Self { service: WorkItems::ado(&org_url, token).ok().map(Arc::new) }
    }

    #[napi]
    pub fn call<'env>(
        &self,
        env: &'env Env,
        method: String,
        args_json: String,
    ) -> Result<PromiseRaw<'env, String>> {
        let service = self.service.clone();
        spawn_envelope(env, async move {
            let service = service.ok_or_else(|| ProviderError::other("no work item service"))?;
            service.call(&method, &parse_args(&args_json)?).await
        })
    }
}

/// Stateless functions: account resolution, remote parsing, GitHub sign-in,
/// the Azure CLI account list. `fetch` (HTTP) and `az` (run `az`) are host
/// callbacks the functions that need them use.
#[napi(
    ts_args_type = "name: string, argsJson: string, fetch?: ((request: string) => Promise<string>) | undefined | null, az?: ((request: string) => Promise<string>) | undefined | null",
    ts_return_type = "Promise<string>"
)]
pub fn providers_call<'env>(
    env: &'env Env,
    name: String,
    args_json: String,
    fetch: Option<HostFunction<'_>>,
    az: Option<HostFunction<'_>>,
) -> Result<PromiseRaw<'env, String>> {
    let fetch = fetch.map(host_callback).transpose()?;
    let az = az.map(host_callback).transpose()?;
    spawn_envelope(env, async move {
        call_account_function(&name, &parse_args(&args_json)?, fetch, az).await
    })
}

/// The pure functions of [`providers_call`] (remote parsing, account rules,
/// `githubApiBase`, ...), synchronously: they never wait on a host callback.
#[napi]
pub fn providers_call_sync(name: String, args_json: String) -> String {
    let mut future = std::pin::pin!(async move {
        call_account_function(&name, &parse_args(&args_json)?, None, None).await
    });
    let mut context = std::task::Context::from_waker(std::task::Waker::noop());
    match future.as_mut().poll(&mut context) {
        std::task::Poll::Ready(result) => envelope(result),
        std::task::Poll::Pending => {
            envelope(Err(ProviderError::other("function is not synchronous")))
        }
    }
}

static SERVICES: OnceLock<Arc<ProviderServices>> = OnceLock::new();

fn services() -> ProviderResult<Arc<ProviderServices>> {
    SERVICES.get().cloned().ok_or_else(|| ProviderError::other("providers are not configured"))
}

/// Register the Azure DevOps token callback (once per process). It receives
/// `{op:'get', namespace, account, resource, expiryMarginSeconds}` and answers
/// `{accessToken, expiresAt, accountId}`, or `{op:'dispose', namespace}`.
#[napi(ts_args_type = "token: (request: string) => Promise<string>")]
pub fn providers_configure(token: HostFunction<'_>) -> Result<()> {
    if SERVICES.get().is_some() {
        return Ok(());
    }
    let tsfn = Arc::new(
        token
            .build_threadsafe_function::<String>()
            .callee_handled::<false>()
            .weak::<true>()
            .build()?,
    );
    let fetch_tsfn = tsfn.clone();
    let fetcher: TokenFetcher = Arc::new(move |request: TokenRequest| {
        let tsfn = fetch_tsfn.clone();
        Box::pin(async move {
            let body = json!({
                "op": "get",
                "namespace": request.namespace,
                "account": request.account.as_ref().map(|a| json!({"upn": a.upn, "tenant": a.tenant, "subscription": a.subscription})),
                "resource": request.resource,
                "expiryMarginSeconds": request.expiry_margin_seconds,
            });
            let promise = tsfn
                .call_async(body.to_string())
                .await
                .map_err(|e| ProviderError::other(e.reason.to_string()))?;
            let text = promise.await.map_err(|e| ProviderError::other(e.reason.to_string()))?;
            let reply: Value =
                serde_json::from_str(&text).map_err(|e| ProviderError::other(e.to_string()))?;
            if let Some(message) = reply.get("error").and_then(Value::as_str) {
                return Err(match reply.get("code").and_then(Value::as_str) {
                    Some(code) => {
                        ProviderError::Auth { message: message.into(), code: code.into() }
                    }
                    None => ProviderError::other(message),
                });
            }
            let access_token = reply
                .get("accessToken")
                .and_then(Value::as_str)
                .filter(|t| !t.is_empty())
                .ok_or_else(|| ProviderError::other("The token reply had no access token"))?;
            Ok(AccessToken {
                access_token: access_token.into(),
                expires_at: reply.get("expiresAt").and_then(Value::as_i64).unwrap_or(0),
                account_id: reply
                    .get("accountId")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .into(),
            })
        })
    });
    let dispose_tsfn = tsfn;
    let options = TokenResolverOptions {
        on_dispose: Some(Arc::new(move |namespace: &str| {
            dispose_tsfn.call(
                json!({"op": "dispose", "namespace": namespace}).to_string(),
                ThreadsafeFunctionCallMode::NonBlocking,
            );
        })),
        ..TokenResolverOptions::default()
    };
    let resolver = AdoTokenResolver::with_options(fetcher, options);
    let _ = SERVICES.set(Arc::new(ProviderServices::new(resolver)));
    Ok(())
}

fn account_arg(value: Option<&Value>) -> std::result::Result<Option<AdoCliAccount>, ProviderError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(a) => serde_json::from_value::<AdoCliAccount>(a.clone())
            .map(Some)
            .map_err(|e| ProviderError::other(format!("invalid account: {e}"))),
    }
}

fn token_options(args: &Value) -> std::result::Result<ResolveAdoAccessTokenOptions, ProviderError> {
    let first = args.get(0).cloned().unwrap_or(Value::Null);
    Ok(ResolveAdoAccessTokenOptions {
        data_dir: first.get("dataDir").and_then(Value::as_str).map(Into::into),
        account: account_arg(first.get("account"))?,
    })
}

/// The Azure DevOps token resolver, the calls that wait: `resolve(options)` and
/// `resolveValue(options)`, and `adoUserId(orgUrl, bearer)`.
#[napi]
pub fn providers_token_call<'env>(
    env: &'env Env,
    op: String,
    args_json: String,
) -> Result<PromiseRaw<'env, String>> {
    spawn_envelope(env, async move {
        let tokens = services()?.tokens.clone();
        let args = parse_args(&args_json)?;
        match op.as_str() {
            "resolve" => serde_json::to_value(tokens.resolve(&token_options(&args)?).await?)
                .map_err(|e| ProviderError::other(e.to_string())),
            "resolveValue" => {
                Ok(Value::String(tokens.resolve_value(&token_options(&args)?).await?))
            }
            "adoUserId" => {
                let org_url: String =
                    args.get(0).and_then(Value::as_str).unwrap_or_default().into();
                let bearer: String = args.get(1).and_then(Value::as_str).unwrap_or_default().into();
                let id = services()?
                    .identity()
                    .get_or_resolve_ado_user_id(&org_url, &bearer, None)
                    .await?;
                Ok(id.map(Value::String).unwrap_or(Value::Null))
            }
            other => Err(ProviderError::other(format!("unknown token operation: {other}"))),
        }
    })
}

/// The token resolver calls that return at once: `warm(options)`,
/// `invalidate(dataDir?, account?)`, `dispose(dataDir?)`, `reset`.
#[napi]
pub fn providers_token_sync(op: String, args_json: String) -> String {
    envelope((|| {
        let services = services()?;
        let tokens = services.tokens.clone();
        let args = parse_args(&args_json)?;
        match op.as_str() {
            "warm" => {
                let options = token_options(&args)?;
                napi::bindgen_prelude::spawn(async move { tokens.warm(&options) });
                Ok(Value::Null)
            }
            "invalidate" => {
                let data_dir = args.get(0).and_then(Value::as_str).map(std::path::PathBuf::from);
                let account = account_arg(args.get(1))?;
                tokens.invalidate(data_dir.as_deref(), account.as_ref());
                Ok(Value::Null)
            }
            "dispose" => {
                let data_dir = args.get(0).and_then(Value::as_str).map(std::path::PathBuf::from);
                tokens.dispose(data_dir.as_deref());
                Ok(Value::Null)
            }
            "reset" => {
                tokens.reset();
                services.reset();
                Ok(Value::Null)
            }
            other => Err(ProviderError::other(format!("unknown token operation: {other}"))),
        }
    })())
}

/// `ProviderFactory.createPullRequestsService`: the service for a remote, or
/// why there is none. `credentialsJson` is `{githubToken?, adoOrgUrl?}`,
/// `optionsJson` is `{dataDir?, githubToken?, adoAccount?}`.
#[napi]
pub fn providers_create_service<'env>(
    env: &'env Env,
    remote_url: String,
    credentials_json: String,
    options_json: String,
) -> Result<PromiseRaw<'env, ProviderServiceHandle>> {
    let credentials: Value = serde_json::from_str(&credentials_json)
        .map_err(|e| Error::new(Status::InvalidArg, e.to_string()))?;
    let options: Value = serde_json::from_str(&options_json)
        .map_err(|e| Error::new(Status::InvalidArg, e.to_string()))?;
    let text = |v: &Value, key: &str| v.get(key).and_then(Value::as_str).map(str::to_string);
    let credentials = Credentials {
        github_token: text(&credentials, "githubToken"),
        ado_org_url: text(&credentials, "adoOrgUrl"),
    };
    let ado_account = account_arg(options.get("adoAccount"));
    let options = ServiceOptions {
        data_dir: text(&options, "dataDir").map(Into::into),
        github_token: text(&options, "githubToken"),
        ado_account: ado_account.as_ref().ok().cloned().flatten(),
    };
    env.spawn_future(async move {
        let handle = match services() {
            Err(error) => ProviderServiceHandle::failed(error),
            Ok(_) if ado_account.is_err() => {
                ProviderServiceHandle::failed(ado_account.unwrap_err())
            }
            Ok(services) => match services
                .create_pull_requests_service(&remote_url, &credentials, &options)
                .await
            {
                Ok(CreateOutcome::Service(service)) => ProviderServiceHandle::of(service),
                Ok(CreateOutcome::NoAdoCredentials) => {
                    ProviderServiceHandle::without("no-ado-credentials")
                }
                Ok(CreateOutcome::None) => ProviderServiceHandle::without("none"),
                Err(error) => ProviderServiceHandle::failed(error),
            },
        };
        Ok(handle)
    })
}
