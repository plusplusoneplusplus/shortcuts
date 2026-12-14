//! GitHub REST client for CoC's git hosting providers.
//!
//! This replaces the `@octokit/rest` client `coc-git-providers` used. The
//! TypeScript adapters keep the mapping into provider-neutral shapes, paging
//! loops and cancellation checks; everything that touches the wire lives
//! here:
//!
//! - [`endpoints`]: the Octokit method names the adapters call
//!   (`pulls.list`, `checks.listForRef`, ...) and their routes.
//! - [`request`]: `@octokit/endpoint`'s `merge` + `parse`, so a call with the
//!   same parameters produces the same method, URL (RFC 6570 path expansion,
//!   `encodeURIComponent` query, `q` split on `+`), headers and JSON body.
//! - [`response`]: `@octokit/request`'s body decoding (JSON, text, binary by
//!   content type) and `RequestError` messages, plus an error kind
//!   (`unauthorized`, `forbidden`, `not-found`, `rate-limited`, ...) and the
//!   rate-limit headers for callers that want them.
//! - [`graphql`]: `@octokit/graphql`'s request options, `errors` handling
//!   and `GraphqlResponseError` message on top of the same transport.
//! - [`client`]: the async `reqwest` transport (rustls, no OpenSSL). Tokens
//!   come from the caller; account resolution stays in TypeScript.
//!
//! Parameters are a [`Json`] object so key order survives: Octokit puts query
//! parameters and body fields in the order the caller wrote them.

pub mod client;
pub mod endpoints;
pub mod graphql;
pub mod request;
pub mod response;

pub use crate::transcripts::json::Json;
pub use client::{GitHubClient, GitHubClientOptions};
pub use graphql::{
    finish_graphql, graphql_error_message, prepare_graphql, GraphqlError, GraphqlRequest,
    GraphqlResponse, GraphqlResponseError,
};
pub use request::{prepare, PreparedRequest, RequestDefaults};
pub use response::{
    classify_error, decode_body, error_message, finish, network_error, ErrorKind, GitHubError,
    GitHubResponse, RateLimit, ResponseData,
};
