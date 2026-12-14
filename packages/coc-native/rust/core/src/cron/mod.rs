//! Five-field cron expressions for CoC schedules: validation, the next firing
//! time in a time zone, and the human-readable summary the dashboard shows.
//!
//! Pinned to the TypeScript this replaced on the server
//! (`packages/coc-client/src/cron-utils.ts`, which the browser still uses):
//! `tests/fixtures/cron/golden.json`, from `generate-golden.cjs`, holds that
//! code's answers across time zones, DST gaps and folds, and every parsing
//! quirk CoC accepts. Results are byte-identical, including the quirks:
//!
//! - Fields are read with `parseInt` rules, so `5abc` is `5`, `-0` is `0` and
//!   `abc` is a value that never matches. Only a wrong field count is an error.
//! - Times are JavaScript `Date` local-time arithmetic: each setter resolves a
//!   skipped wall time with the offset before the transition (02:30 in a
//!   spring-forward gap is 03:30) and a repeated one to its earlier instant.
//!   [`next_cron_time`] replays the same setter sequence, so even the
//!   fall-back hour behaves as it did (an `after` in the second 01:xx can
//!   yield a time in the first).
//!
//! The deliberate differences are confined to expressions the TypeScript
//! never finished parsing: a zero step over a non-empty range (`*/0`,
//! `1-5/0`) is rejected with [`CronError::ZeroStep`], and a range whose bounds
//! are past `Number.MAX_VALUE` (`9…9-9…9`) matches nothing. Ranges are
//! expanded only over the values a `Date` getter can produce, so
//! `0-4000000000` is as cheap as `0-59`.
//!
//! Time zones come from the tz database bundled into the binary, on every
//! platform, so a schedule fires at the same instant on Linux, macOS and
//! Windows whatever the host's zoneinfo. An unknown name is UTC, as V8 treats
//! an undeterminable zone.

mod date;
mod describe;
mod parse;

use std::fmt;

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
            CronError::OutOfRange => f.write_str("Invalid cron time: date is out of range"),
        }
    }
}

impl std::error::Error for CronError {}

/// Throw-or-not of the TypeScript `parseCron`: the message is the one it threw.
pub fn validate_cron(expr: &str) -> Result<(), CronError> {
    parse_cron(expr).map(|_| ())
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
