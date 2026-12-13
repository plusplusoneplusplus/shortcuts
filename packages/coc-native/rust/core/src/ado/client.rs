//! The async transport and the SDK's two lookups: resource areas
//! (`WebApi._getResourceAreaUrl`) and per-area resource locations
//! (`VsoClient.beginGetLocation`).
//!
//! One [`AdoClient`] stands for one SDK client object: a `WebApi` (for the
//! resource-area lookup) or a `GitApi` / `WorkItemTrackingApi` created for an
//! area URL. Like those, it keeps the locations of each area it has read
//! successfully and asks again after a failure.
//!
//! Every request carries `Authorization: Bearer <token>` and
//! `X-TFS-FedAuthRedirect: Suppress` (the SDK's bearer handler), also across
//! redirects. Redirects (301, 302, 303, 307, 308) are followed up to 50 times
//! with the same verb and body, never from HTTPS to HTTP; a 401 is returned
//! as is. Nothing is retried.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::endpoints::{endpoint, Endpoint, ResponseKind};
use super::request::{negotiate_api_version, pretty_json, request_url, resolve_url, truthy};
use super::response::{process_rest, AdoError, AdoResponse};
use crate::github::request::{default_user_agent, js_to_string};
use crate::transcripts::json::Json;

/// typed-rest-client's socket timeout.
const SOCKET_TIMEOUT: Duration = Duration::from_secs(180);
const MAX_REDIRECTS: usize = 50;
const REDIRECT_CODES: [u16; 5] = [301, 302, 303, 307, 308];
const JSON_CONTENT_TYPE: &str = "application/json; charset=utf-8";
const DOWNGRADE: &str = "Redirect from HTTPS to HTTP protocol. This downgrade is not allowed for security reasons. If you want to allow this behavior, set the allowRedirectDowngrade option to true.";

/// How an [`AdoClient`] talks to Azure DevOps.
#[derive(Clone, Debug, Default)]
pub struct AdoClientOptions {
    /// The organization URL (`https://dev.azure.com/<org>`) or an area URL
    /// from [`AdoClient::resource_area_url`].
    pub base_url: String,
    /// The bearer token. `None` sends no `Authorization` header.
    pub token: Option<String>,
    /// Defaults to `coc-native/<version>`.
    pub user_agent: Option<String>,
    /// Whole-request deadline. The SDK has none, so neither does the default.
    pub timeout: Option<Duration>,
}

/// One request, ready for the wire.
#[derive(Clone, Debug, PartialEq)]
pub struct PreparedRequest {
    pub method: String,
    pub url: String,
    /// Lowercase names.
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
}

type AreaLocations = Arc<HashMap<String, Json>>;

#[derive(Default)]
struct LocationCache {
    areas: Mutex<HashMap<String, AreaLocations>>,
}

/// An Azure DevOps REST client with `azure-devops-node-api`'s request and
/// error semantics. Cheap to share: clone the `Arc` around it.
pub struct AdoClient {
    http: reqwest::Client,
    base_url: String,
    token: Option<String>,
    user_agent: String,
    locations: LocationCache,
    resource_areas: Mutex<Option<Json>>,
}

impl AdoClient {
    pub fn new(options: AdoClientOptions) -> Result<Self, String> {
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .read_timeout(SOCKET_TIMEOUT);
        if let Some(timeout) = options.timeout {
            builder = builder.timeout(timeout);
        }
        let http = builder.build().map_err(|error| format!("Azure DevOps HTTP client: {error}"))?;
        Ok(Self {
            http,
            base_url: options.base_url,
            token: options.token,
            user_agent: options.user_agent.unwrap_or_else(default_user_agent),
            locations: LocationCache::default(),
            resource_areas: Mutex::new(None),
        })
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    fn headers(&self, accept: String, content_type: Option<&str>) -> Vec<(String, String)> {
        let mut headers = vec![("accept".to_string(), accept)];
        if let Some(content_type) = content_type {
            headers.push(("content-type".to_string(), content_type.to_string()));
        }
        headers.push(("user-agent".to_string(), self.user_agent.clone()));
        if let Some(token) = &self.token {
            headers.push(("authorization".to_string(), format!("Bearer {token}")));
        }
        headers.push(("x-tfs-fedauthredirect".to_string(), "Suppress".to_string()));
        headers
    }

    /// The request the SDK would send for `method` (`git.getPullRequests`,
    /// table in [`super::endpoints`]). Reads the area's locations from the
    /// server when they are not cached yet. `Err(String)` is a caller mistake
    /// (unknown method, non-object parameters).
    pub async fn prepare(
        &self,
        method: &str,
        params: &Json,
        body: Option<&Json>,
    ) -> Result<Result<PreparedRequest, AdoError>, String> {
        let endpoint =
            endpoint(method).ok_or_else(|| format!("unknown Azure DevOps method `{method}`"))?;
        let entries = object_entries(params)?;
        Ok(self.prepare_endpoint(&self.locations, endpoint, entries, body).await)
    }

    async fn prepare_endpoint(
        &self,
        cache: &LocationCache,
        endpoint: &Endpoint,
        entries: &[(String, Json)],
        body: Option<&Json>,
    ) -> Result<PreparedRequest, AdoError> {
        let lookup = |name: &str| entries.iter().rev().find(|(k, _)| k == name).map(|(_, v)| v);
        let route: Vec<(String, Json)> = endpoint
            .route
            .iter()
            .filter_map(|key| lookup(key).map(|value| (key.to_string(), value.clone())))
            .collect();
        let query = (!endpoint.query.is_empty()).then(|| {
            Json::Obj(
                endpoint
                    .query
                    .iter()
                    .filter_map(|key| lookup(key).map(|value| (key.to_string(), value.clone())))
                    .collect(),
            )
        });
        let location = self.location(cache, endpoint.area, endpoint.location_id).await?;
        let version = negotiate_api_version(&location, endpoint.api_version);
        let url = request_url(&self.base_url, &location, &route, query.as_ref());
        let accept = match version {
            Some(version) => format!("{};api-version={version}", endpoint.accept),
            None => endpoint.accept.to_string(),
        };
        let content_type =
            endpoint.has_body.then(|| endpoint.content_type.unwrap_or(JSON_CONTENT_TYPE));
        Ok(PreparedRequest {
            method: endpoint.verb.to_string(),
            url,
            headers: self.headers(accept, content_type),
            body: if endpoint.has_body { body.map(pretty_json) } else { None },
        })
    }

    /// Send one SDK call. `Err(String)` is a caller mistake; an [`AdoError`]
    /// is what the SDK would reject with.
    pub async fn request(
        &self,
        method: &str,
        params: &Json,
        body: Option<&Json>,
    ) -> Result<Result<AdoResponse, AdoError>, String> {
        let endpoint =
            endpoint(method).ok_or_else(|| format!("unknown Azure DevOps method `{method}`"))?;
        let entries = object_entries(params)?;
        Ok(self.call(&self.locations, endpoint, entries, body).await)
    }

    async fn call(
        &self,
        cache: &LocationCache,
        endpoint: &Endpoint,
        entries: &[(String, Json)],
        body: Option<&Json>,
    ) -> Result<AdoResponse, AdoError> {
        let prepared = self.prepare_endpoint(cache, endpoint, entries, body).await?;
        let (status, headers, bytes) = self.send(&prepared).await?;
        match endpoint.response {
            ResponseKind::Rest => process_rest(status, headers, &bytes),
            ResponseKind::Raw => Ok(AdoResponse::Raw { status, headers, body: bytes }),
        }
    }

    /// `WebApi._getResourceAreaUrl(serverUrl, areaId)`: the URL an area's
    /// client talks to. On-premises servers (no resource areas) and an empty
    /// id keep this client's URL. Resource areas are read once per client.
    pub async fn resource_area_url(&self, area_id: &str) -> Result<String, AdoError> {
        if area_id.is_empty() {
            return Ok(self.base_url.clone());
        }
        let cached = self.resource_areas.lock().expect("resource areas lock").clone();
        let areas = match cached {
            Some(areas) => Some(areas),
            None => {
                // `getLocationsApi()` is a new client, with its own locations.
                let endpoint = endpoint("location.getResourceAreas").expect("known endpoint");
                let fresh = LocationCache::default();
                let areas = match self.call(&fresh, endpoint, &[], None).await? {
                    AdoResponse::Rest { result, .. } => result.map(unwrap_collection),
                    AdoResponse::Raw { .. } => None,
                };
                if truthy(areas.as_ref()) {
                    *self.resource_areas.lock().expect("resource areas lock") = areas.clone();
                }
                areas
            }
        };
        let server = &self.base_url;
        let items = match &areas {
            None => return Ok(server.clone()),
            Some(value) if !truthy(Some(value)) => return Ok(server.clone()),
            Some(Json::Arr(items)) if items.is_empty() => return Ok(server.clone()),
            Some(value @ Json::Obj(_)) if matches!(value.get("count"), Some(Json::Num(n)) if *n == 0.0) =>
            {
                return Ok(server.clone());
            }
            Some(Json::Arr(items)) => items,
            Some(_) => return Err(AdoError::location("resourceAreas is not iterable".to_string())),
        };
        for area in items {
            let id = match area.get("id") {
                Some(Json::Str(id)) => id,
                _ => {
                    return Err(AdoError::location(
                        "Cannot read properties of undefined (reading 'toLowerCase')".to_string(),
                    ))
                }
            };
            if id.to_lowercase() == area_id.to_lowercase() {
                return Ok(area.get("locationUrl").map(js_to_string).unwrap_or_default());
            }
        }
        Err(AdoError::location(format!(
            "Could not find information for resource area {area_id} ' + 'from server: {server}"
        )))
    }

    /// `beginGetLocation(area, locationId)`.
    async fn location(
        &self,
        cache: &LocationCache,
        area: &str,
        location_id: &str,
    ) -> Result<Json, AdoError> {
        let locations = self.area_locations(cache, area).await?;
        locations.get(&location_id.to_lowercase()).cloned().ok_or_else(|| {
            AdoError::location(format!(
                "Failed to find api location for area: {area} id: {location_id}"
            ))
        })
    }

    /// `beginGetAreaLocations(area)`: `OPTIONS <base>/_apis/<area>`, kept only
    /// when the server described the area.
    async fn area_locations(
        &self,
        cache: &LocationCache,
        area: &str,
    ) -> Result<AreaLocations, AdoError> {
        if let Some(found) = cache.areas.lock().expect("locations lock").get(area) {
            return Ok(Arc::clone(found));
        }
        let request = PreparedRequest {
            method: "OPTIONS".to_string(),
            url: resolve_url(&self.base_url, &format!("_apis/{area}")),
            headers: self.headers("application/json".to_string(), None),
            body: None,
        };
        let (status, headers, bytes) = self.send(&request).await?;
        let result = match process_rest(status, headers, &bytes)? {
            AdoResponse::Rest { result, .. } => result,
            AdoResponse::Raw { .. } => None,
        };
        let Some(result) = result.filter(|value| truthy(Some(value))) else {
            return Ok(Arc::new(HashMap::new()));
        };
        let mut lookup = HashMap::new();
        match result.get("value") {
            Some(Json::Arr(items)) => {
                for item in items {
                    let id =
                        match item {
                            Json::Null => {
                                return Err(AdoError::location(
                                    "Cannot read properties of null (reading 'id')".to_string(),
                                ))
                            }
                            other => match other.get("id") {
                                Some(Json::Str(id)) => id.to_lowercase(),
                                _ => return Err(AdoError::location(
                                    "Cannot read properties of undefined (reading 'toLowerCase')"
                                        .to_string(),
                                )),
                            },
                        };
                    lookup.insert(id, item.clone());
                }
            }
            None => {
                return Err(AdoError::location(
                    "Cannot read properties of undefined (reading 'length')".to_string(),
                ))
            }
            Some(Json::Null) => {
                return Err(AdoError::location(
                    "Cannot read properties of null (reading 'length')".to_string(),
                ))
            }
            Some(_) => {}
        }
        let lookup = Arc::new(lookup);
        cache.areas.lock().expect("locations lock").insert(area.to_string(), Arc::clone(&lookup));
        Ok(lookup)
    }

    /// Send a prepared request, following redirects as typed-rest-client's
    /// `HttpClient.request` does.
    pub async fn send(
        &self,
        request: &PreparedRequest,
    ) -> Result<(u16, Vec<(String, String)>, Vec<u8>), AdoError> {
        let original = reqwest::Url::parse(&request.url)
            .map_err(|_| AdoError::network("Invalid URL".to_string()))?;
        let mut response = self.dispatch(request, original.clone()).await?;
        if response.0 == 401 {
            return Ok(response);
        }
        let mut remaining = MAX_REDIRECTS;
        while REDIRECT_CODES.contains(&response.0) && remaining > 0 {
            let Some(location) = response.1.iter().find(|(n, _)| n == "location") else {
                break;
            };
            // Resolved against the first URL, as the SDK does.
            let next = original
                .join(&location.1)
                .map_err(|_| AdoError::network("Invalid URL".to_string()))?;
            if original.scheme() == "https" && next.scheme() != "https" {
                return Err(AdoError::network(DOWNGRADE.to_string()));
            }
            response = self.dispatch(request, next).await?;
            remaining -= 1;
        }
        Ok(response)
    }

    async fn dispatch(
        &self,
        request: &PreparedRequest,
        url: reqwest::Url,
    ) -> Result<(u16, Vec<(String, String)>, Vec<u8>), AdoError> {
        let path = match url.query() {
            Some(query) => format!("{}?{query}", url.path()),
            None => url.path().to_string(),
        };
        let fail = |error: reqwest::Error| {
            if error.is_timeout() {
                AdoError::network(format!("Request timeout: {path}"))
            } else {
                AdoError::network(cause_message(&error))
            }
        };
        let method = reqwest::Method::from_bytes(request.method.as_bytes())
            .map_err(|error| AdoError::network(error.to_string()))?;
        let mut builder = self.http.request(method, url.clone());
        for (name, value) in &request.headers {
            builder = builder.header(name.as_str(), value.as_str());
        }
        if let Some(body) = &request.body {
            builder = builder.body(body.clone());
        }
        let response = builder.send().await.map_err(&fail)?;
        let status = response.status().as_u16();
        let mut headers: Vec<(String, String)> = Vec::new();
        for (name, value) in response.headers() {
            let value = String::from_utf8_lossy(value.as_bytes()).into_owned();
            match headers.iter_mut().find(|(n, _)| n == name.as_str()) {
                Some(slot) => {
                    slot.1.push_str(", ");
                    slot.1.push_str(&value);
                }
                None => headers.push((name.as_str().to_string(), value)),
            }
        }
        let bytes = response.bytes().await.map_err(&fail)?.to_vec();
        Ok((status, headers, bytes))
    }
}

fn object_entries(params: &Json) -> Result<&[(String, Json)], String> {
    match params {
        Json::Obj(entries) => Ok(entries),
        Json::Null => Ok(&[]),
        _ => Err("Azure DevOps request parameters must be an object".to_string()),
    }
}

/// `formatResponse(result, null, true)`: a `{ count, value: [...] }` wrapper
/// becomes its array.
pub fn unwrap_collection(value: Json) -> Json {
    match value {
        Json::Obj(mut entries) => {
            let position =
                entries.iter().position(|(k, v)| k == "value" && matches!(v, Json::Arr(_)));
            match position {
                Some(index) => entries.swap_remove(index).1,
                None => Json::Obj(entries),
            }
        }
        other => other,
    }
}

/// The innermost cause, as Node reports a socket error's message.
fn cause_message(error: &reqwest::Error) -> String {
    let mut message = error.to_string();
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        message = cause.to_string();
        source = cause.source();
    }
    message
}
