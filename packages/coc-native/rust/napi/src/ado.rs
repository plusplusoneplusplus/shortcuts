//! N-API bindings for the Azure DevOps REST client: one `AdoRestClient` per
//! token and base URL, standing for one `azure-devops-node-api` client object
//! (`WebApi`, `GitApi`, `WorkItemTrackingApi`). Requests run on napi's tokio
//! runtime, not a libuv worker.
//!
//! HTTP, network and location failures resolve (`ok: false`) so the
//! TypeScript wrapper can throw typed-rest-client's error shape. Only caller
//! mistakes (unknown method, parameters that are not a JSON object) reject,
//! with `InvalidArg`.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use coc_native_core::ado::{
    AdoClient as CoreClient, AdoClientOptions, AdoError, AdoResponse, Json, RateLimit,
};
use napi::bindgen_prelude::{Buffer, Error, Result, Status};
use napi_derive::napi;

/// How an `AdoRestClient` talks to Azure DevOps.
#[napi(object)]
pub struct AdoRestClientOptions {
    /// The organization URL (`https://dev.azure.com/<org>`), or an area URL
    /// from `resourceAreaUrl`.
    pub base_url: String,
    /// The bearer token, from the caller's token provider. Omit to send no
    /// `Authorization` header.
    pub token: Option<String>,
    /// Defaults to `coc-native/<version>`.
    pub user_agent: Option<String>,
    /// Whole-request deadline in milliseconds. Default: none, as the SDK.
    pub timeout_ms: Option<u32>,
}

/// Azure DevOps throttling headers (`X-RateLimit-*`, `Retry-After`).
#[napi(object)]
pub struct AdoRestRateLimit {
    pub resource: Option<String>,
    pub delay: Option<f64>,
    pub limit: Option<f64>,
    pub remaining: Option<f64>,
    pub reset: Option<f64>,
    pub retry_after: Option<f64>,
}

/// typed-rest-client's rejection.
#[napi(object)]
pub struct AdoRestError {
    /// The body's `message` (`TF400813: ...`), else the body, else
    /// `Failed request: (<status>)`; or the transport / location failure.
    pub message: String,
    /// `unauthorized`, `forbidden`, `rate-limited`, `http`, `network` or
    /// `location`.
    pub kind: String,
    /// Absent for network and location failures.
    pub status_code: Option<u32>,
    /// The parsed error body, as JSON text.
    pub result: Option<String>,
    /// Lowercase names; empty where typed-rest-client attaches `{}`.
    pub response_headers: Option<HashMap<String, String>>,
    pub rate_limit: Option<AdoRestRateLimit>,
}

/// One response, or one failure.
#[napi(object)]
pub struct AdoRestResult {
    pub ok: bool,
    pub status_code: u32,
    /// JSON calls: the result as JSON text; absent for `null` (404, empty or
    /// non-JSON body).
    pub result: Option<String>,
    /// Stream calls (`git.getItemText`, `git.getItemContent`): the body of
    /// any status.
    pub body: Option<Buffer>,
    /// Stream calls: lowercase response headers.
    pub headers: Option<HashMap<String, String>>,
    pub rate_limit: Option<AdoRestRateLimit>,
    pub error: Option<AdoRestError>,
}

/// `resourceAreaUrl`'s answer.
#[napi(object)]
pub struct AdoResourceAreaResult {
    pub ok: bool,
    pub url: Option<String>,
    pub error: Option<AdoRestError>,
}

fn rate_limit_dto(limit: &RateLimit) -> AdoRestRateLimit {
    AdoRestRateLimit {
        resource: limit.resource.clone(),
        delay: limit.delay,
        limit: limit.limit,
        remaining: limit.remaining,
        reset: limit.reset,
        retry_after: limit.retry_after,
    }
}

fn error_dto(error: AdoError) -> AdoRestError {
    AdoRestError {
        message: error.message,
        kind: error.kind.as_str().to_string(),
        status_code: error.status.map(u32::from),
        result: error.result.as_deref().map(Json::stringify),
        response_headers: error.response_headers.map(|headers| headers.into_iter().collect()),
        rate_limit: error.rate_limit.as_deref().map(rate_limit_dto),
    }
}

fn result_dto(outcome: std::result::Result<AdoResponse, AdoError>) -> AdoRestResult {
    match outcome {
        Ok(AdoResponse::Rest { status, result, rate_limit }) => AdoRestResult {
            ok: true,
            status_code: status.into(),
            result: result.as_ref().map(Json::stringify),
            body: None,
            headers: None,
            rate_limit: rate_limit.as_ref().map(rate_limit_dto),
            error: None,
        },
        Ok(AdoResponse::Raw { status, headers, body }) => AdoRestResult {
            ok: true,
            status_code: status.into(),
            result: None,
            body: Some(Buffer::from(body)),
            headers: Some(headers.into_iter().collect()),
            rate_limit: None,
            error: None,
        },
        Err(error) => AdoRestResult {
            ok: false,
            status_code: error.status.map(u32::from).unwrap_or(0),
            result: None,
            body: None,
            headers: None,
            rate_limit: None,
            error: Some(error_dto(error)),
        },
    }
}

fn parse_json(text: Option<String>, what: &str) -> Result<Option<Json>> {
    match text {
        None => Ok(None),
        Some(text) => Json::parse(&text).map(Some).ok_or_else(|| {
            Error::new(Status::InvalidArg, format!("Azure DevOps request {what} is not valid JSON"))
        }),
    }
}

/// An Azure DevOps REST client with `azure-devops-node-api`'s request and
/// error semantics. Tokens are the caller's; only server location data is
/// cached.
#[napi]
pub struct AdoRestClient {
    inner: Arc<CoreClient>,
}

#[napi]
impl AdoRestClient {
    #[napi(constructor)]
    pub fn new(options: AdoRestClientOptions) -> Result<Self> {
        let inner = CoreClient::new(AdoClientOptions {
            base_url: options.base_url,
            token: options.token,
            user_agent: options.user_agent,
            timeout: options
                .timeout_ms
                .filter(|ms| *ms > 0)
                .map(|ms| Duration::from_millis(ms.into())),
        })
        .map_err(|message| Error::new(Status::GenericFailure, message))?;
        Ok(Self { inner: Arc::new(inner) })
    }

    /// Call an SDK method (`git.getPullRequests`, `wit.updateWorkItem`, ...)
    /// with named route and query parameters (`params`, JSON object text) and
    /// an optional request body (JSON text).
    #[napi]
    pub async fn request(
        &self,
        method: String,
        params: Option<String>,
        body: Option<String>,
    ) -> Result<AdoRestResult> {
        let params = parse_json(params, "parameters")?.unwrap_or(Json::Null);
        let body = parse_json(body, "body")?;
        let inner = Arc::clone(&self.inner);
        let outcome = inner
            .request(&method, &params, body.as_ref())
            .await
            .map_err(|m| Error::new(Status::InvalidArg, m))?;
        Ok(result_dto(outcome))
    }

    /// `WebApi._getResourceAreaUrl`: the URL the client for `areaId` (a
    /// resource area GUID) talks to.
    #[napi]
    pub async fn resource_area_url(&self, area_id: String) -> Result<AdoResourceAreaResult> {
        let inner = Arc::clone(&self.inner);
        Ok(match inner.resource_area_url(&area_id).await {
            Ok(url) => AdoResourceAreaResult { ok: true, url: Some(url), error: None },
            Err(error) => {
                AdoResourceAreaResult { ok: false, url: None, error: Some(error_dto(error)) }
            }
        })
    }
}
