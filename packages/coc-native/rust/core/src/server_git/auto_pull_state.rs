//! Persisted per-repo auto-pull run state (`<dataDir>/repos/<workspaceId>/
//! auto-pull-state.json`, path built by the wrapper) and the boot scheduling
//! math. A missing or corrupt file is "never run", never an error.

use std::fs;
use std::path::Path;

use super::js_min;
use super::out::Out;
use crate::preferences::Val;

pub const AUTO_PULL_STATE_FILE_NAME: &str = "auto-pull-state.json";
/// Delay before the first tick of a repo that is already overdue at boot.
pub const OVERDUE_FIRST_TICK_DELAY_MS: f64 = 5_000.0;
/// Added per overdue repo so they do not all pull in the same tick.
pub const OVERDUE_STAGGER_STEP_MS: f64 = 3_000.0;
/// Upper bound on the stagger.
pub const OVERDUE_STAGGER_MAX_MS: f64 = 60_000.0;

const OUTCOMES: [&str; 7] = [
    "success",
    "failed",
    "failed-conflict",
    "skipped-dirty",
    "skipped-precheck-error",
    "skipped-in-flight",
    "skipped-in-progress",
];

/// `readAutoPullState`: `{ lastRunAt, outcome, message? }`, or `None` for a
/// missing file, bad JSON, or any shape that is not a usable pair.
pub fn read_auto_pull_state(file: &Path) -> Option<Out> {
    let bytes = fs::read(file).ok()?;
    let parsed = Val::parse(&String::from_utf8_lossy(&bytes))?;
    let last_run_at = parsed.get("lastRunAt").and_then(Val::as_str)?;
    if !date_parse(last_run_at).is_finite() {
        return None;
    }
    let outcome = parsed.get("outcome").and_then(Val::as_str).filter(|o| OUTCOMES.contains(o))?;
    let mut entries = vec![("lastRunAt", Out::str(last_run_at)), ("outcome", Out::str(outcome))];
    if let Some(message) = parsed.get("message").and_then(Val::as_str).filter(|m| !m.is_empty()) {
        entries.push(("message", Out::str(message)));
    }
    Some(Out::obj(entries))
}

/// `writeAutoPullState`: `JSON.stringify(state, null, 2)` through
/// `<file>.tmp` and a rename. Best-effort: failures are swallowed and the
/// temp file removed.
pub fn write_auto_pull_state(file: &Path, state: &Val) {
    let mut tmp = file.as_os_str().to_owned();
    tmp.push(".tmp");
    let tmp = Path::new(&tmp);
    let result = (|| -> std::io::Result<()> {
        if let Some(parent) = file.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(tmp, state.pretty().unwrap_or_default())?;
        fs::rename(tmp, file)
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
}

/// `computeFirstTickDelayMs`: never run → a full interval; ran recently →
/// the rest of `lastRunAt + interval`; overdue (or `lastRunAt` in the
/// future) → a short staggered delay.
pub fn compute_first_tick_delay_ms(
    last_run_at: Option<&str>,
    interval_minutes: f64,
    now: f64,
    stagger_index: Option<f64>,
) -> f64 {
    let interval_ms = interval_minutes * 60_000.0;
    let last = last_run_at.map_or(f64::NAN, date_parse);
    if !last.is_finite() {
        return interval_ms;
    }
    let remaining = if last > now { 0.0 } else { last + interval_ms - now };
    if remaining > 0.0 {
        return js_min(remaining, interval_ms);
    }
    let stagger =
        js_min(stagger_index.unwrap_or(0.0) * OVERDUE_STAGGER_STEP_MS, OVERDUE_STAGGER_MAX_MS);
    OVERDUE_FIRST_TICK_DELAY_MS + stagger
}

// ── Date.parse ──────────────────────────────────────────────────────────────

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// V8's `Date.parse` for ISO-style strings: `YYYY`, `±YYYYYY`, optional
/// month and day (day 1–31 in any month, rolling over as V8 does), `T` or a
/// space, `HH:mm[:ss[.fff…]]`, and `Z`, `±HH:mm` or `±HHmm`. A date alone is
/// UTC; a date-time without an offset is local time. Anything else (V8's
/// legacy formats such as `Jan 1 2026`) is NaN.
pub fn date_parse(text: &str) -> f64 {
    parse(text.as_bytes()).unwrap_or(f64::NAN)
}

fn parse(b: &[u8]) -> Option<f64> {
    let mut i = 0;
    let digits = |i: &mut usize, count: usize| -> Option<i64> {
        let slice = b.get(*i..*i + count)?;
        if !slice.iter().all(u8::is_ascii_digit) {
            return None;
        }
        *i += count;
        Some(slice.iter().fold(0, |acc, d| acc * 10 + i64::from(d - b'0')))
    };
    let year = match b.first()? {
        sign @ (b'+' | b'-') => {
            i = 1;
            let value = digits(&mut i, 6)?;
            if *sign == b'-' {
                if value == 0 {
                    return None;
                }
                -value
            } else {
                value
            }
        }
        _ => digits(&mut i, 4)?,
    };
    let (mut month, mut day) = (1, 1);
    if b.get(i) == Some(&b'-') {
        i += 1;
        month = digits(&mut i, 2)?;
        if b.get(i) == Some(&b'-') {
            i += 1;
            day = digits(&mut i, 2)?;
        }
    }
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let date_ms = days_from_civil(year, month, day) as f64 * 86_400_000.0;
    if i == b.len() {
        return (date_ms.abs() <= 8.64e15).then_some(date_ms);
    }
    if !matches!(b[i], b'T' | b' ') {
        return None;
    }
    i += 1;
    let hour = digits(&mut i, 2)?;
    if b.get(i) != Some(&b':') {
        return None;
    }
    i += 1;
    let minute = digits(&mut i, 2)?;
    let (mut second, mut milli) = (0, 0);
    if b.get(i) == Some(&b':') {
        i += 1;
        second = digits(&mut i, 2)?;
        if b.get(i) == Some(&b'.') {
            i += 1;
            let start = i;
            while b.get(i).is_some_and(u8::is_ascii_digit) {
                i += 1;
            }
            if i == start {
                return None;
            }
            let fraction = &b[start..i];
            milli = (0..3)
                .fold(0, |acc, k| acc * 10 + fraction.get(k).map_or(0, |d| i64::from(d - b'0')));
        }
    }
    if hour > 24 || minute > 59 || second > 59 || (hour == 24 && (minute | second | milli) != 0) {
        return None;
    }
    let time_ms = ((hour * 60 + minute) * 60 + second) * 1000 + milli;
    let offset_ms = match b.get(i) {
        Some(b'Z') => {
            i += 1;
            0
        }
        Some(sign @ (b'+' | b'-')) => {
            let negative = *sign == b'-';
            i += 1;
            let oh = digits(&mut i, 2)?;
            if b.get(i) == Some(&b':') {
                i += 1;
            }
            let om = digits(&mut i, 2)?;
            if oh > 23 || om > 59 {
                return None;
            }
            (oh * 60 + om) * 60_000 * if negative { -1 } else { 1 }
        }
        None => return local_time(year, month, day, time_ms),
        _ => return None,
    };
    if i != b.len() {
        return None;
    }
    let ms = date_ms + (time_ms - offset_ms) as f64;
    (ms.abs() <= 8.64e15).then_some(ms)
}

/// A date-time without an offset, in the machine's time zone.
fn local_time(year: i64, month: i64, day: i64, time_ms: i64) -> Option<f64> {
    let utc_guess = days_from_civil(year, month, day) * 86_400_000 + time_ms;
    let zone = jiff::tz::TimeZone::system();
    let civil = jiff::Timestamp::from_millisecond(utc_guess)
        .ok()?
        .to_zoned(jiff::tz::TimeZone::UTC)
        .datetime();
    let zoned = civil.to_zoned(zone).ok()?;
    let ms = zoned.timestamp().as_millisecond() as f64;
    (ms.abs() <= 8.64e15).then_some(ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_like_v8() {
        assert_eq!(date_parse("2026-02-31T00:00:00Z"), 1_772_496_000_000.0);
        assert!(date_parse("2026-02-32T00:00:00Z").is_nan());
        assert_eq!(date_parse("2026-01-01T24:00:00Z"), 1_767_312_000_000.0);
        assert_eq!(date_parse("2026-01-01T00:00:00+0200"), 1_767_218_400_000.0);
        assert_eq!(date_parse("2026"), 1_767_225_600_000.0);
        assert!(date_parse("-000000-01-01T00:00:00Z").is_nan());
        assert!(date_parse("yesterday").is_nan());
    }
}
