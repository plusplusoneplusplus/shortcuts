//! Five-field cron expressions for CoC schedules: validation, the next firing
//! time in a time zone, and the human-readable summary the dashboard shows.
//!
//! Two readers share one set of words:
//!
//! - [`check_cron`] is the one check for an expression somebody writes or
//!   changes: the form, the API, an agent's tool and `.github/schedules/` all
//!   go through it. It refuses what would never run (a value out of range, an
//!   unknown word, a range that goes backwards, 31 February) with the reason in
//!   plain words, and accepts `MON`-`SUN` and `JAN`-`DEC` in any case. "Would
//!   never run" means no next run within 366 days of the time of the check,
//!   found as the scheduler finds it in the schedule's time zone
//!   ([`check_cron_at`] takes both): 30 and 31 February never pass, and 29
//!   February passes only while one is still ahead and inside that year. A range may end on Sunday (`FRI-SUN`, `5-7`); one that
//!   crosses the end (`5-1`, `SAT-MON`, `22-6`) is refused with the two-part way to
//!   write it.
//! - [`parse_cron`] and [`next_cron_time`] read what is already stored, and
//!   stay pinned to the TypeScript they replaced
//!   (`tests/fixtures/cron/golden.json`, from `generate-golden.cjs`: DST gaps
//!   and folds, `parseInt` rules, JavaScript `Date` local-time arithmetic), so
//!   a schedule saved before the check existed still loads. [`inspect_cron`]
//!   reports on any expression without failing; one that never runs shows its
//!   reason and can be corrected.
//!
//! The only differences from the TypeScript are expressions it never finished
//! parsing: a zero step over a non-empty range is [`CronError::ZeroStep`], and
//! a range whose bounds are past `Number.MAX_VALUE` matches nothing. Ranges are
//! expanded only over the values a `Date` getter can produce.
//!
//! Time zones come from the tz database bundled into the binary, on every
//! platform, so a schedule fires at the same instant on Linux, macOS and
//! Windows whatever the host's zoneinfo. An unknown name is UTC, as V8 treats
//! an undeterminable zone.

mod check;
mod date;
mod describe;
mod parse;

use std::fmt;

pub use check::{check_cron, check_cron_at, check_fields};
pub use describe::describe_cron;
pub use parse::{parse_cron, CronFields};

use jiff::tz::{TimeZone, TimeZoneDatabase};

/// Why an expression was rejected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CronError {
    /// Not exactly five whitespace-separated fields.
    FieldCount(usize),
    /// A zero step over a non-empty range, which never terminates in the
    /// TypeScript parser.
    ZeroStep,
    /// The expression would never run; the reason is plain words for the person
    /// who wrote it.
    Invalid(String),
    /// `after` is outside the years the tz database can resolve (±9999).
    OutOfRange,
}

impl fmt::Display for CronError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CronError::FieldCount(count) => {
                write!(f, "Invalid cron expression: expected 5 fields, got {count}")
            }
            CronError::ZeroStep => f.write_str("Invalid cron expression: step must be positive"),
            CronError::Invalid(reason) => write!(f, "Invalid cron expression: {reason}"),
            CronError::OutOfRange => f.write_str("Invalid cron time: date is out of range"),
        }
    }
}

impl std::error::Error for CronError {}

/// The check for an expression somebody writes or changes (see [`check_cron`]).
pub fn validate_cron(expr: &str) -> Result<(), CronError> {
    check_cron(expr).map(|_| ())
}

/// [`validate_cron`] as of `now_ms` in `tz`: the schedule's effective zone,
/// the one its runs are computed in.
pub fn validate_cron_in(expr: &str, now_ms: i64, tz: &TimeZone) -> Result<(), CronError> {
    check_cron_at(expr, now_ms, tz).map(|_| ())
}

/// The clock and zone a cron check is judged in. Without a configured zone
/// it is the machine's, as `validate_cron` is.
#[derive(Clone, Debug)]
pub struct CronClock {
    pub now_ms: i64,
    pub tz: TimeZone,
}

impl CronClock {
    /// The real clock in the machine's zone.
    pub fn system() -> Self {
        Self { now_ms: crate::dreams::now_millis(), tz: TimeZone::system() }
    }

    /// The real clock in the IANA zone `name` (the machine's when `None`).
    pub fn in_zone(name: Option<&str>) -> Self {
        match name.filter(|name| !name.is_empty()) {
            Some(name) => Self { now_ms: crate::dreams::now_millis(), tz: resolve_time_zone(name) },
            None => Self::system(),
        }
    }

    pub fn validate(&self, expr: &str) -> Result<(), CronError> {
        validate_cron_in(expr, self.now_ms, &self.tz)
    }
}

/// Why `expr` is refused, in plain words without the "Invalid cron expression"
/// lead.
pub fn cron_reason(expr: &str) -> Option<String> {
    cron_reason_at(expr, crate::dreams::now_millis(), &TimeZone::system())
}

/// [`cron_reason`] as of `now_ms` in `tz`.
pub fn cron_reason_at(expr: &str, now_ms: i64, tz: &TimeZone) -> Option<String> {
    match check::check_cron_at(expr, now_ms, tz) {
        Ok(_) => None,
        Err(CronError::Invalid(reason)) => Some(reason),
        Err(other) => Some(other.to_string()),
    }
}

/// What a person sees about `expr`: whether it can run, in words, and the next
/// run. Never fails, so a schedule saved before the check existed still shows.
///
/// The check is strict for a new or changed expression, but a saved one keeps
/// the run the scheduler reads from it: `next_ms` is the scheduler's
/// [`next_cron_time`] whatever the check says (none when it has no run, as for
/// `*/0`). Only a new or changed expression is refused with no next run; the
/// form's check asks for that through `error`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CronReport {
    /// Why a new or changed expression like this is refused. A saved one may
    /// still run (see `still_runs`).
    pub error: Option<String>,
    /// Refused, yet the saved expression runs as the scheduler reads it (for
    /// example `0/15 * * * *`, which runs at minute 0 of every hour).
    pub still_runs: bool,
    /// [`describe_cron`] for a valid expression; the expression itself otherwise.
    pub description: String,
    /// The first run after the given instant, when there is one within a year.
    pub next_ms: Option<i64>,
}

pub fn inspect_cron(expr: &str, after_ms: i64, tz: &TimeZone) -> CronReport {
    match cron_reason_at(expr, after_ms, tz) {
        Some(reason) => {
            let next_ms = next_cron_time(expr, after_ms, tz).ok().flatten();
            CronReport {
                error: Some(reason),
                still_runs: next_ms.is_some(),
                description: expr.trim_matches(parse::is_js_space).to_owned(),
                next_ms,
            }
        }
        None => CronReport {
            error: None,
            still_runs: false,
            description: describe_cron(expr),
            next_ms: next_cron_time(expr, after_ms, tz).ok().flatten(),
        },
    }
}

/// The IANA zone `name` from the bundled tz database, or UTC when it is not
/// one (V8 falls back to UTC for a zone it cannot determine).
pub fn resolve_time_zone(name: &str) -> TimeZone {
    use std::sync::OnceLock;
    static DB: OnceLock<TimeZoneDatabase> = OnceLock::new();
    DB.get_or_init(TimeZoneDatabase::bundled).get(name).unwrap_or(TimeZone::UTC)
}

/// The first minute after `after_ms` (ms since the epoch) that `expr` matches
/// in `tz`, as ms since the epoch, or `None` when nothing matches within 366
/// days. The TypeScript `nextCronTime(expr, after)` with the process in `tz`.
pub fn next_cron_time(expr: &str, after_ms: i64, tz: &TimeZone) -> Result<Option<i64>, CronError> {
    let fields = parse_cron(expr)?;
    date::next_after(&fields, after_ms, tz)
}
