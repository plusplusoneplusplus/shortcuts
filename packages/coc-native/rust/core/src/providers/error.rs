//! The one error type every provider operation fails with. The N-API layer
//! sends it to JavaScript as JSON and the TypeScript wrapper rebuilds the
//! class callers match on (`PullRequestPreconditionError`,
//! `AutoMergeRefusedError`, an HTTP error with `status`, ...).

use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ProviderError {
    /// A write the pull request cannot take as it is (maps to HTTP 409).
    Precondition { message: String },
    /// The provider refused to turn on auto-merge.
    AutoMergeRefused { message: String, reason: String, transient: bool },
    /// An HTTP or network failure from a hosting provider: Octokit's
    /// `RequestError` (`status`, `message`) or typed-rest-client's error.
    Http {
        status: u16,
        message: String,
        /// `unauthorized`, `forbidden`, `not-found`, `rate-limited`,
        /// `not-modified`, `http` or `network`.
        #[serde(rename = "errorKind")]
        error_kind: String,
    },
    /// A GitHub request limit; the deadline is milliseconds since the epoch.
    RateLimited {
        message: String,
        #[serde(rename = "retryAt", skip_serializing_if = "Option::is_none")]
        retry_at: Option<u64>,
    },
    /// A GraphQL response that carried `errors`; `message` is GitHub's text.
    Graphql { message: String, errors: Vec<Value> },
    /// The caller's `AbortSignal` fired.
    Aborted,
    /// The host's Azure authentication failed; `code` is the `AuthError` code.
    Auth { message: String, code: String },
    /// Anything else: a plain `Error` with this message.
    Other { message: String },
}

impl ProviderError {
    pub fn precondition(message: impl Into<String>) -> Self {
        ProviderError::Precondition { message: message.into() }
    }

    pub fn other(message: impl Into<String>) -> Self {
        ProviderError::Other { message: message.into() }
    }

    pub fn auto_merge_refused(message: impl Into<String>, reason: &str, transient: bool) -> Self {
        ProviderError::AutoMergeRefused {
            message: message.into(),
            reason: reason.to_string(),
            transient,
        }
    }

    /// HTTP status when the failure carried one.
    pub fn status(&self) -> Option<u16> {
        match self {
            ProviderError::Http { status, .. } => Some(*status),
            _ => None,
        }
    }

    pub fn message(&self) -> String {
        match self {
            ProviderError::Precondition { message }
            | ProviderError::AutoMergeRefused { message, .. }
            | ProviderError::Http { message, .. }
            | ProviderError::RateLimited { message, .. }
            | ProviderError::Graphql { message, .. }
            | ProviderError::Auth { message, .. }
            | ProviderError::Other { message } => message.clone(),
            ProviderError::Aborted => "This operation was aborted".to_string(),
        }
    }
}

impl fmt::Display for ProviderError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message())
    }
}

impl std::error::Error for ProviderError {}

pub type ProviderResult<T> = Result<T, ProviderError>;
