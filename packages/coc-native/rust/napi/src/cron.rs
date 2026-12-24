//! N-API binding for cron expressions.
//!
//! Synchronous, like the dangerous-command guard: parsing five fields and
//! walking at most a year of candidate minutes is cheaper than an `AsyncTask`
//! round trip, and the TypeScript it replaced was synchronous too. Instants
//! cross as `f64` milliseconds, as `Date.prototype.getTime()` gives them.

use coc_native_core::cron::{
    describe_cron, inspect_cron, next_cron_time, resolve_time_zone, CronClock,
};
use napi::{Error, Result, Status};
use napi_derive::napi;

fn invalid(error: impl std::fmt::Display) -> Error {
    Error::new(Status::InvalidArg, error.to_string())
}

/// Throw when `expr` would never run (`Invalid cron expression: Hour must be
/// 0 to 23`); return otherwise. The check every writer of an expression shares.
/// `timeZone` is the zone the schedule runs in (the machine's when absent).
#[napi]
pub fn validate_cron_expression(expr: String, time_zone: Option<String>) -> Result<()> {
    CronClock::in_zone(time_zone.as_deref()).validate(&expr).map_err(invalid)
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

/// What the dashboard shows about `expr`: `error` is why it never runs, when it
/// is refused (`stillRuns`: it runs anyway, as saved); `description` the expression in words; `nextMs` the first run
/// after `afterMs` in `timeZone`. Never throws, so a schedule saved before the
/// check existed still reads.
#[napi(object)]
pub struct NativeCronReport {
    pub error: Option<String>,
    pub still_runs: bool,
    pub description: String,
    pub next_ms: Option<f64>,
}

#[napi]
pub fn inspect_cron_expression(expr: String, after_ms: f64, time_zone: String) -> NativeCronReport {
    let tz = resolve_time_zone(&time_zone);
    let after = if after_ms.is_finite() { after_ms.trunc() as i64 } else { 0 };
    let report = inspect_cron(&expr, after, &tz);
    NativeCronReport {
        error: report.error,
        still_runs: report.still_runs,
        description: report.description,
        next_ms: report.next_ms.map(|ms| ms as f64),
    }
}
