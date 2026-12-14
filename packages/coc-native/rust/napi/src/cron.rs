//! N-API binding for cron expressions.
//!
//! Synchronous, like the dangerous-command guard: parsing five fields and
//! walking at most a year of candidate minutes is cheaper than an `AsyncTask`
//! round trip, and the TypeScript it replaced was synchronous too. Instants
//! cross as `f64` milliseconds, as `Date.prototype.getTime()` gives them.

use coc_native_core::cron::{describe_cron, next_cron_time, resolve_time_zone, validate_cron};
use napi::{Error, Result, Status};
use napi_derive::napi;

fn invalid(error: impl std::fmt::Display) -> Error {
    Error::new(Status::InvalidArg, error.to_string())
}

/// Throw when `expr` is not a five-field cron expression; return otherwise.
///
/// The message is the one the TypeScript `parseCron` threw
/// (`Invalid cron expression: expected 5 fields, got N`), plus
/// `Invalid cron expression: step must be positive` for a zero step the
/// TypeScript never returned from.
#[napi]
pub fn validate_cron_expression(expr: String) -> Result<()> {
    validate_cron(&expr).map_err(invalid)
}

/// The first minute after `afterMs` that `expr` matches in the IANA zone
/// `timeZone` (UTC when unknown), as epoch milliseconds, or `null` when
/// nothing matches within 366 days. Throws as `validateCronExpression` does.
#[napi]
pub fn next_cron_time_ms(expr: String, after_ms: f64, time_zone: String) -> Result<Option<f64>> {
    if !after_ms.is_finite() {
        return Err(invalid("Invalid cron time: date is not finite"));
    }
    let tz = resolve_time_zone(&time_zone);
    let next = next_cron_time(&expr, after_ms.trunc() as i64, &tz).map_err(invalid)?;
    Ok(next.map(|ms| ms as f64))
}

/// A short English summary of `expr`, or `expr` unchanged when it has no
/// common shape. Never throws.
#[napi]
pub fn describe_cron_expression(expr: String) -> String {
    describe_cron(&expr)
}
