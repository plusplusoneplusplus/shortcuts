//! Azure DevOps REST client for CoC's git hosting providers.
//!
//! This replaces the `azure-devops-node-api` client `coc-git-providers` used
//! (`WebApi`, `GitApi`, `WorkItemTrackingApi`). The TypeScript facade keeps
//! the SDK's method signatures, contract deserialization (dates and enum
//! names) and the services' paging and error wrapping; everything that
//! touches the wire lives here:
//!
//! - [`endpoints`]: the SDK methods CoC calls (`git.getPullRequests`,
//!   `wit.updateWorkItem`, ...), with their location ids, requested API
//!   versions and route/query parameters.
//! - [`request`]: `VsoClient`'s API-version negotiation, route templates,
//!   query strings and URL resolution, and typed-rest-client's
//!   `JSON.stringify(body, null, 2)` bodies.
//! - [`response`]: typed-rest-client's `processResponse` (404 and non-JSON
//!   bodies as a `null` result, error messages from the body's `message`)
//!   and the throttling headers, plus an error kind.
//! - [`client`]: the `reqwest` transport (rustls), resource-area and
//!   location lookups, and redirects as the SDK follows them. Bearer tokens
//!   come from the caller.
//!
//! Parameters are a [`Json`] object so key order survives where the SDK
//! keeps the caller's order (nested query objects, bodies).

pub mod client;
pub mod endpoints;
pub mod request;
pub mod response;

pub use crate::transcripts::json::Json;
pub use client::{unwrap_collection, AdoClient, AdoClientOptions, PreparedRequest};
pub use endpoints::{endpoint, Endpoint, ResponseKind, ENDPOINTS};
pub use request::{
    negotiate_api_version, path_join, pretty_json, query_string, replace_route_values, request_url,
    resolve_url,
};
pub use response::{process_rest, AdoError, AdoResponse, ErrorKind, RateLimit};
