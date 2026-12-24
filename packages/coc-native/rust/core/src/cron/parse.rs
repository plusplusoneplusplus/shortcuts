//! The TypeScript `parseCron`, with JavaScript's string and number rules.

use super::check::with_names;
use super::CronError;

/// One parsed expression. Each field is the set of values in `0..64` it
/// contains, as a bit mask: the only values a `Date` getter can produce.
/// Values outside that window (and `NaN`) can never match, so dropping them
/// changes no answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CronFields {
    pub minutes: u64,
    pub hours: u64,
    pub days_of_month: u64,
    pub months: u64,
    pub days_of_week: u64,
}

impl CronFields {
    pub(super) fn has(mask: u64, value: i64) -> bool {
        (0..64).contains(&value) && mask & (1 << value) != 0
    }
}

/// JavaScript's `\s` (and `String.prototype.trim`) set: WhiteSpace plus
/// LineTerminator. Unlike `char::is_whitespace`, it has U+FEFF and not U+0085.
pub(super) fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// `expr.trim().split(/\s+/)`: an empty or blank expression is one empty field.
pub(super) fn split_fields(expr: &str) -> Vec<&str> {
    let trimmed = expr.trim_matches(is_js_space);
    if trimmed.is_empty() {
        return vec![""];
    }
    trimmed.split(is_js_space).filter(|part| !part.is_empty()).collect()
}

/// `parseInt(text, 10)`: optional sign, then the longest run of ASCII digits;
/// `NaN` when there is none.
pub(super) fn js_parse_int(text: &str) -> f64 {
    let text = text.trim_start_matches(is_js_space);
    let (negative, rest) = match text.as_bytes().first() {
        Some(b'-') => (true, &text[1..]),
        Some(b'+') => (false, &text[1..]),
        _ => (false, text),
    };
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digits == 0 {
        return f64::NAN;
    }
    let value: f64 = rest[..digits].parse().expect("ASCII digits parse as f64");
    if negative {
        -value
    } else {
        value
    }
}

pub(super) fn is_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())
}

fn add(mask: &mut u64, value: f64) {
    // `-0` is `0` to a `Set`; fractions, NaN and out-of-window values never match.
    if (0.0..64.0).contains(&value) && value.fract() == 0.0 {
        *mask |= 1 << (value as u32);
    }
}

/// Every value of `start, start + step, …` up to `end` (both from digits, so
/// never NaN), as the TypeScript
/// `for` loop adds them. Values past the 0..64 window are skipped arithmetically,
/// so a huge range costs nothing.
fn add_range(mask: &mut u64, start: f64, end: f64, step: f64) -> Result<(), CronError> {
    if start > end {
        return Ok(());
    }
    if step == 0.0 {
        return Err(CronError::ZeroStep);
    }
    let mut value = start;
    while value <= end && value < 64.0 {
        add(mask, value);
        value += step;
    }
    Ok(())
}

fn parse_field(field: &str, min: f64, max: f64) -> Result<u64, CronError> {
    let mut mask = 0;
    for part in field.split(',') {
        // `/^(.+)\/(\d+)$/`: the greedy group ends at the last `/`.
        let (range, step) = match part.rfind('/') {
            Some(slash) if slash > 0 && is_digits(&part[slash + 1..]) => {
                (&part[..slash], js_parse_int(&part[slash + 1..]))
            }
            _ => (part, 1.0),
        };
        if range == "*" {
            add_range(&mut mask, min, max, step)?;
            continue;
        }
        match range.split_once('-') {
            Some((start, end)) if is_digits(start) && is_digits(end) => {
                add_range(&mut mask, js_parse_int(start), js_parse_int(end), step)?;
            }
            _ => add(&mut mask, js_parse_int(range)),
        }
    }
    Ok(mask)
}

/// Day-of-week 7 is Sunday, like 0 (standard cron).
fn sunday_as_seven(mask: u64) -> u64 {
    if mask & (1 << 7) != 0 {
        mask | 1
    } else {
        mask
    }
}

/// The TypeScript `parseCron`: five fields or an error.
pub fn parse_cron(expr: &str) -> Result<CronFields, CronError> {
    let parts = split_fields(expr);
    if parts.len() != 5 {
        return Err(CronError::FieldCount(parts.len()));
    }
    Ok(CronFields {
        minutes: parse_field(parts[0], 0.0, 59.0)?,
        hours: parse_field(parts[1], 0.0, 23.0)?,
        days_of_month: parse_field(parts[2], 1.0, 31.0)?,
        months: parse_field(&with_names(parts[3], true), 1.0, 12.0)?,
        days_of_week: sunday_as_seven(parse_field(&with_names(parts[4], false), 0.0, 6.0)?),
    })
}
