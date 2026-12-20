//! The Azure DevOps connection and the area clients behind it: the Rust form
//! of `rest-client.ts` (`createAdoConnection`, `AdoHttpError`) plus the error
//! type the services share.

use std::sync::Arc;

use serde_json::Value;

use crate::ado::{AdoClient, AdoClientOptions, AdoError, AdoResponse, ErrorKind, Json};
use crate::providers::error::ProviderError;

use super::contracts::{format_response, Ty};

/// `GitApi`, `WorkItemTrackingApi`, `BuildApi` and `PolicyApi` `RESOURCE_AREA_ID`s.
pub const GIT_AREA_ID: &str = "4e080c62-fa21-4fbc-8fef-2a10a2b38049";
pub const WIT_AREA_ID: &str = "5264459e-e5e0-4bd8-b118-0985e68a4ec5";
pub const BUILD_AREA_ID: &str = "965220d5-5bb9-42cf-8d67-9b146df2a5a4";
pub const POLICY_AREA_ID: &str = "fb13a388-40dd-4a04-b530-013a739c72ef";

/// Why a service call failed. Converted to a [`ProviderError`] at the API
/// boundary; the variants keep what the TypeScript errors carried (`cause`,
/// `statusCode`, `result`) so the adapters can inspect them.
#[derive(Clone, Debug)]
pub enum Fail {
    /// typed-rest-client's rejection.
    Ado(AdoError),
    /// `AdoHttpError`: a raw read that answered with an error status.
    Http {
        status: u16,
        message: String,
    },
    /// `AdoPullRequestError` / `AdoWorkItemError`.
    Wrapped {
        message: String,
        cause: Option<Box<Fail>>,
    },
    /// `AdoPullRequestNotFoundError`.
    NotFound(String),
    /// A plain `Error`.
    Plain(String),
    Provider(ProviderError),
    /// The caller's `AbortSignal` fired.
    Aborted,
}

pub type Res<T> = Result<T, Fail>;

impl Fail {
    pub fn plain(message: impl Into<String>) -> Fail {
        Fail::Plain(message.into())
    }

    pub fn wrap(message: impl Into<String>, cause: Fail) -> Fail {
        Fail::Wrapped { message: message.into(), cause: Some(Box::new(cause)) }
    }

    pub fn wrapper(message: impl Into<String>) -> impl FnOnce(Fail) -> Fail {
        let message = message.into();
        move |cause| Fail::wrap(message, cause)
    }

    pub fn message(&self) -> String {
        match self {
            Fail::Ado(e) => e.message.clone(),
            Fail::Http { message, .. }
            | Fail::Wrapped { message, .. }
            | Fail::NotFound(message)
            | Fail::Plain(message) => message.clone(),
            Fail::Provider(e) => e.message(),
            Fail::Aborted => "This operation was aborted".to_string(),
        }
    }

    /// JavaScript's `String(error)`.
    pub fn text(&self) -> String {
        let name = match self {
            Fail::Http { .. } => "AdoHttpError",
            Fail::Wrapped { .. } => "AdoPullRequestError",
            Fail::NotFound(_) => "AdoPullRequestNotFoundError",
            Fail::Aborted => "AbortError",
            _ => "Error",
        };
        format!("{name}: {}", self.message())
    }

    /// `error.statusCode`.
    pub fn status(&self) -> Option<u16> {
        match self {
            Fail::Ado(e) => e.status,
            Fail::Http { status, .. } => Some(*status),
            Fail::Provider(e) => e.status(),
            _ => None,
        }
    }

    /// The status and message of the underlying failure, through a wrapper's
    /// cause (`adoErrorStatus`): the body's `message` wins over the error's.
    pub fn status_and_message(&self) -> (Option<u16>, String) {
        let cause = match self {
            Fail::Wrapped { cause: Some(cause), .. } => cause,
            other => other,
        };
        let message = match cause {
            Fail::Ado(e) => e
                .result
                .as_ref()
                .and_then(|result| match result.get("message") {
                    Some(Json::Str(text)) => Some(text.clone()),
                    _ => None,
                })
                .unwrap_or_else(|| e.message.clone()),
            other => other.message(),
        };
        (cause.status(), message)
    }

    pub fn into_provider(self) -> ProviderError {
        match self {
            Fail::Ado(e) => match (e.status, e.kind) {
                (Some(status), kind) => ProviderError::Http {
                    status,
                    message: e.message,
                    error_kind: status_kind(status, kind).to_string(),
                },
                (None, ErrorKind::Network) => ProviderError::Http {
                    status: 0,
                    message: e.message,
                    error_kind: "network".to_string(),
                },
                (None, _) => ProviderError::Other { message: e.message },
            },
            Fail::Http { status, message } => ProviderError::Http {
                status,
                message,
                error_kind: status_kind(status, kind_of(status)).to_string(),
            },
            Fail::Wrapped { message, cause } => match cause.map(|c| c.into_provider()) {
                // Callers read the cause's status (`err.cause.statusCode`), so keep it.
                Some(ProviderError::Http { status, error_kind, .. }) if status > 0 => {
                    ProviderError::Http { status, message, error_kind }
                }
                _ => ProviderError::Other { message },
            },
            Fail::NotFound(message) | Fail::Plain(message) => ProviderError::Other { message },
            Fail::Provider(e) => e,
            Fail::Aborted => ProviderError::Aborted,
        }
    }
}

fn kind_of(status: u16) -> ErrorKind {
    match status {
        401 => ErrorKind::Unauthorized,
        403 => ErrorKind::Forbidden,
        429 => ErrorKind::RateLimited,
        _ => ErrorKind::Http,
    }
}

fn status_kind(status: u16, kind: ErrorKind) -> &'static str {
    match status {
        404 => "not-found",
        304 => "not-modified",
        _ => kind.as_str(),
    }
}

impl From<Fail> for ProviderError {
    fn from(fail: Fail) -> Self {
        fail.into_provider()
    }
}

/// The error a failed `fn` would carry for the same `Option`: JavaScript's
/// `null` result as a message.
pub fn to_json(value: &Value) -> Json {
    Json::parse(&value.to_string()).unwrap_or(Json::Null)
}

fn to_value(json: &Json) -> Option<Value> {
    serde_json::from_str(&json.stringify()).ok()
}

/// One resource area's client: SDK methods by name with their route and query
/// parameters, answering in `serde_json` values.
pub struct AreaApi {
    client: AdoClient,
}

impl AreaApi {
    /// `RestClient.get/create/update` through the SDK's `formatResponse`.
    pub async fn json(
        &self,
        method: &str,
        params: Value,
        body: Option<Value>,
        ty: Option<&Ty>,
        is_collection: bool,
    ) -> Res<Option<Value>> {
        let body = body.as_ref().map(to_json);
        let response = self
            .client
            .request(method, &to_json(&params), body.as_ref())
            .await
            .map_err(Fail::Plain)?
            .map_err(Fail::Ado)?;
        let result = match response {
            AdoResponse::Rest { result, .. } => result.as_ref().and_then(to_value),
            AdoResponse::Raw { .. } => None,
        };
        Ok(format_response(result, ty, is_collection))
    }

    /// A raw read (`getItemText`, `getItemContent`): the body of a 2xx answer,
    /// else an [`Fail::Http`] with the first 300 bytes of it.
    pub async fn raw(&self, method: &str, params: Value) -> Res<Vec<u8>> {
        let response = self
            .client
            .request(method, &to_json(&params), None)
            .await
            .map_err(Fail::Plain)?
            .map_err(Fail::Ado)?;
        match response {
            AdoResponse::Raw { status, body, .. } if (200..300).contains(&status) => Ok(body),
            AdoResponse::Raw { status, body, .. } => {
                let head = String::from_utf8_lossy(&body[..body.len().min(300)]).trim().to_string();
                let detail = if head.is_empty() { String::new() } else { format!(": {head}") };
                Err(Fail::Http {
                    status,
                    message: format!("{method} failed with HTTP {status}{detail}"),
                })
            }
            AdoResponse::Rest { .. } => Ok(Vec::new()),
        }
    }
}

/// An organization URL and a bearer token. Like the SDK's `WebApi` it reads
/// the organization's resource areas once; each area call builds a client for
/// the area's URL.
pub struct Connection {
    web: AdoClient,
    token: String,
}

impl Connection {
    pub fn new(org_url: &str, token: &str) -> Result<Connection, String> {
        let web = AdoClient::new(options(org_url.to_string(), token))?;
        Ok(Connection { web, token: token.to_string() })
    }

    /// A new client for the area `area_id`; it reads the area's locations on
    /// first use.
    pub async fn area(&self, area_id: &str) -> Res<Arc<AreaApi>> {
        let url = self.web.resource_area_url(area_id).await.map_err(Fail::Ado)?;
        let client = AdoClient::new(options(url, &self.token)).map_err(Fail::Plain)?;
        Ok(Arc::new(AreaApi { client }))
    }
}

fn options(base_url: String, token: &str) -> AdoClientOptions {
    AdoClientOptions { base_url, token: Some(token.to_string()), user_agent: None, timeout: None }
}
