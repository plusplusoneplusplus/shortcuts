//! Direct Copilot HTTP inference for one-shot text work (titles, commit
//! messages, side notes, comment drafts, decisions), ported from
//! `coc-agent-sdk/src/copilot-http`.
//!
//! One buffered request per completion, no session and no streaming:
//!
//! - [`binding`]: the explicit model to wire-protocol bindings
//!   (Responses or Chat Completions) and their validation.
//! - [`wire`]: the request body for each protocol, the small JSON schema
//!   subset, and the strict response parser (model identity, usage).
//! - [`catalog`]: checks a `/models` catalog against a binding.
//! - [`transport`]: the endpoint policy, the CLI header profile, and one
//!   bounded JSON request with the status to error mapping.
//! - [`client`]: [`Client`], which owns the shared catalog cache.
//!
//! Credentials are read by the caller (TypeScript, where the Copilot CLI and
//! custom resolvers live) and passed in per completion; nothing here stores a
//! token beyond one request, and errors never carry upstream text.
//!
//! JSON from the caller is kept as raw text where it is passed through
//! (messages, the JSON schema), so the body has the caller's key order,
//! which structured output follows, and the exact `JSON.stringify` escapes.

pub mod binding;
pub mod catalog;
pub mod client;
pub mod error;
pub mod transport;
pub mod wire;

pub use binding::{Api, Binding};
pub use client::{Client, Completion, Credential, Prepared};
pub use error::{Code, DirectError};

use serde_json::Value;

/// JavaScript truthiness of a JSON value.
pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `value?.[key]`: a key of an object, `None` for anything else.
pub(crate) fn field<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    value.and_then(Value::as_object).and_then(|o| o.get(key))
}

/// `Number.isSafeInteger(value) && value >= 0` (`-0` counts as 0).
pub(crate) fn safe_count(value: &Value) -> Option<u64> {
    let f = value.as_f64()?;
    (f.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&f)).then_some(f as u64)
}
