//! `CopilotDirectError`: a fixed code and a fixed message. Upstream text never
//! reaches a message, because it may hold a token or the prompt.

use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum Code {
    #[serde(rename = "DIRECT_CONFIG_INVALID")]
    ConfigInvalid,
    #[serde(rename = "DIRECT_NOT_ELIGIBLE")]
    NotEligible,
    #[serde(rename = "DIRECT_CREDENTIAL_UNAVAILABLE")]
    CredentialUnavailable,
    #[serde(rename = "DIRECT_UNSUPPORTED_HOST")]
    UnsupportedHost,
    #[serde(rename = "DIRECT_UNSUPPORTED_MODEL")]
    UnsupportedModel,
    #[serde(rename = "DIRECT_AUTH_FAILED")]
    AuthFailed,
    #[serde(rename = "DIRECT_POLICY_DENIED")]
    PolicyDenied,
    #[serde(rename = "DIRECT_RATE_LIMITED")]
    RateLimited,
    #[serde(rename = "DIRECT_TIMEOUT")]
    Timeout,
    #[serde(rename = "DIRECT_CANCELLED")]
    Cancelled,
    #[serde(rename = "DIRECT_UPSTREAM_FAILED")]
    UpstreamFailed,
    #[serde(rename = "DIRECT_INVALID_RESPONSE")]
    InvalidResponse,
    #[serde(rename = "DIRECT_MODEL_MISMATCH")]
    ModelMismatch,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectError {
    pub code: Code,
    pub message: String,
    pub inference_dispatched: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
}

impl DirectError {
    pub fn new(code: Code, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), inference_dispatched: false, request_id: None }
    }

    /// `directError(unknown)`: what any failure that is not ours becomes.
    pub fn upstream() -> Self {
        Self::new(Code::UpstreamFailed, "Copilot HTTP request failed.")
    }

    pub(crate) fn invalid(message: &str) -> Self {
        Self::new(Code::InvalidResponse, message)
    }

    pub(crate) fn invalid_completion() -> Self {
        Self::invalid("Copilot returned an invalid completion response.")
    }

    pub(crate) fn unsupported_options() -> Self {
        Self::new(
            Code::UnsupportedModel,
            "Selected model binding does not support these completion options.",
        )
    }

    pub(crate) fn not_eligible(message: &str) -> Self {
        Self::new(Code::NotEligible, message)
    }
}

impl std::fmt::Display for DirectError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

/// A request id that is safe to log: id characters only, never a token.
pub fn safe_request_id(value: Option<&str>) -> Option<String> {
    let value = value?;
    let ok = !value.is_empty()
        && value.len() <= 128
        && value.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b':' | b'_' | b'-'))
        && !["gho_", "ghu_", "github_pat_", "ghp_"].iter().any(|p| value.starts_with(p));
    ok.then(|| value.to_string())
}
