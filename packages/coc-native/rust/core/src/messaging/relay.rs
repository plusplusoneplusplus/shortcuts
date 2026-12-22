//! What a relay may tell a chat about a failed request.

use std::sync::LazyLock;

use regress::Regex;

const FAILED: &str = "This request could not be completed.";
const ERROR_PREFIX: &str = "Error: ";

static LIMIT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::with_flags(r"\b(?:session|usage|weekly) limit\b", "i").expect("a valid pattern")
});
static SESSION_LIMIT: LazyLock<Regex> =
    LazyLock::new(|| Regex::with_flags(r"\bsession limit\b", "i").expect("a valid pattern"));
/// A clock time with a known time zone, the only free text that is repeated.
static RESET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::with_flags(
        r"\bresets?\s+(?:at\s+)?((?:1[0-2]|[1-9])(?::[0-5]\d)?\s*[ap]m|(?:[01]?\d|2[0-3]):[0-5]\d)\s*\((UTC|GMT)\)",
        "i",
    )
    .expect("a valid pattern")
});

/// What is known about why a request failed.
#[derive(Clone, Copy, Debug, Default)]
pub struct Failure<'a> {
    pub interruption_reason: Option<&'a str>,
    /// The request's last assistant turn; only an `Error: …` one counts.
    pub content: Option<&'a str>,
    /// The process error; used only while the request is the latest one.
    pub process_error: Option<&'a str>,
    /// A later user turn follows the request.
    pub closed: bool,
}

/// Fixed wording, or a recognized usage limit and its reset time. Raw errors
/// are never repeated; `safe_texts` are fixed messages that may pass through.
pub fn failure_text(failure: &Failure<'_>, safe_texts: &[String]) -> String {
    let error = failure
        .interruption_reason
        .or_else(|| failure.content.and_then(|content| content.strip_prefix(ERROR_PREFIX)))
        .or_else(|| failure.process_error.filter(|_| !failure.closed))
        .unwrap_or_default();
    if safe_texts.iter().any(|text| text == error) {
        return error.to_owned();
    }
    if LIMIT.find(error).is_none() {
        return FAILED.into();
    }
    let kind = if SESSION_LIMIT.find(error).is_some() { "session" } else { "usage" };
    let reset = RESET
        .find(error)
        .and_then(|found| {
            let (time, zone) = (&error[found.group(1)?], &error[found.group(2)?]);
            Some(format!(" Resets at {time} ({}).", zone.to_uppercase()))
        })
        .unwrap_or_default();
    format!("Provider {kind} limit reached.{reset} Send a follow-up after the reset to retry.")
}
