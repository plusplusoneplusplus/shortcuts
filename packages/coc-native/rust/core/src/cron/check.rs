//! The strict check every new or changed expression passes: the dashboard
//! form, the API, an agent's tool and a schedule file all end here, so they
//! give the same answer and the same reason.
//!
//! Unlike [`super::parse_cron`], which reads what is already stored as the
//! TypeScript did, this refuses what would never run: values out of range,
//! unknown words, backwards ranges, a zero step, and days that do not exist
//! (31 February). `MON`-`SUN` and `JAN`-`DEC` are names, in any case.

use super::parse::{is_digits, split_fields, CronFields};
use super::CronError;

struct Spec {
    name: &'static str,
    min: u32,
    max: u32,
    /// The names, from `first_name_value`.
    names: &'static [&'static str],
    first_name_value: u32,
    /// What a bad value is told to be.
    hint: &'static str,
}

const MONTHS: [&str; 12] =
    ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const WEEKDAYS: [&str; 7] = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

const SPECS: [Spec; 5] = [
    Spec { name: "Minute", min: 0, max: 59, names: &[], first_name_value: 0, hint: "0 to 59" },
    Spec { name: "Hour", min: 0, max: 23, names: &[], first_name_value: 0, hint: "0 to 23" },
    Spec { name: "Day of month", min: 1, max: 31, names: &[], first_name_value: 1, hint: "1 to 31" },
    Spec {
        name: "Month",
        min: 1,
        max: 12,
        names: &MONTHS,
        first_name_value: 1,
        hint: "1 to 12 (or JAN to DEC)",
    },
    Spec {
        name: "Day of week",
        min: 0,
        max: 7,
        names: &WEEKDAYS,
        first_name_value: 0,
        hint: "0 to 7 (or SUN to SAT; 0 and 7 are both Sunday)",
    },
];

/// `field` with each month or weekday name (any case) as its number, so the
/// stored-expression parser reads `MON-FRI` as `1-5`. Other words stay.
pub(super) fn with_names(field: &str, months: bool) -> String {
    let (names, first) = if months { (&MONTHS[..], 1) } else { (&WEEKDAYS[..], 0) };
    let mut out = String::with_capacity(field.len());
    let mut word = String::new();
    let flush = |word: &mut String, out: &mut String| {
        match names.iter().position(|name| name.eq_ignore_ascii_case(word)) {
            Some(index) => out.push_str(&(first + index).to_string()),
            None => out.push_str(word),
        }
        word.clear();
    };
    for c in field.chars() {
        if c.is_ascii_alphabetic() {
            word.push(c);
        } else {
            flush(&mut word, &mut out);
            out.push(c);
        }
    }
    flush(&mut word, &mut out);
    out
}

fn invalid(reason: impl Into<String>) -> CronError {
    CronError::Invalid(reason.into())
}

fn out_of_range_text(spec: &Spec) -> String {
    format!("{} must be {}", spec.name, spec.hint)
}

fn out_of_range(spec: &Spec) -> CronError {
    invalid(out_of_range_text(spec))
}

fn value(token: &str, spec: &Spec) -> Result<u32, CronError> {
    if is_digits(token) {
        // More than five digits is past every field already.
        let number: u32 = if token.len() > 5 { u32::MAX } else { token.parse().unwrap_or(u32::MAX) };
        return if (spec.min..=spec.max).contains(&number) { Ok(number) } else { Err(out_of_range(spec)) };
    }
    if let Some(index) = spec.names.iter().position(|name| name.eq_ignore_ascii_case(token)) {
        return Ok(spec.first_name_value + index as u32);
    }
    if spec.names.is_empty() {
        Err(invalid(format!("{} \"{token}\" is not a number. {}", spec.name, out_of_range_text(spec))))
    } else {
        Err(invalid(format!("{} \"{token}\" is not a number or name. {}", spec.name, out_of_range_text(spec))))
    }
}

fn step_of(text: &str, spec: &Spec) -> Result<u32, CronError> {
    if !is_digits(text) {
        return Err(invalid(format!("{} step \"{text}\" is not a number", spec.name)));
    }
    match text.parse::<u32>() {
        Ok(0) => Err(invalid(format!("{} step must be 1 or more", spec.name))),
        Ok(step) => Ok(step),
        // A step past every value takes the first one only.
        Err(_) => Ok(u32::MAX),
    }
}

/// The values of one field as a bit mask. Day of week 7 is Sunday (bit 0).
fn field(text: &str, spec: &Spec) -> Result<u64, CronError> {
    let mut mask = 0u64;
    for item in text.split(',') {
        if item.is_empty() {
            return Err(invalid(format!("{} has an empty value", spec.name)));
        }
        let mut pieces = item.split('/');
        let range = pieces.next().unwrap_or_default();
        let step_text = pieces.next();
        if pieces.next().is_some() {
            return Err(invalid(format!("{} \"{item}\" has more than one \"/\"", spec.name)));
        }
        let step = step_text.map(|text| step_of(text, spec)).transpose()?;
        let (low, high) = if range == "*" {
            (spec.min, if spec.max == 7 { 6 } else { spec.max })
        } else if let Some((from, to)) = range.split_once('-') {
            let (low, high) = (value(from, spec)?, value(to, spec)?);
            if low > high {
                let last = if spec.max == 7 { 6 } else { spec.max };
                return Err(invalid(format!(
                    "{} range \"{range}\" goes backwards; write {from}-{last},{}-{to} instead",
                    spec.name, spec.min
                )));
            }
            (low, high)
        } else {
            let single = value(range, spec)?;
            if step.is_some() {
                let last = if spec.max == 7 { 6 } else { spec.max };
                return Err(invalid(format!(
                    "{} \"{item}\" needs a range: write {range}-{last}/{} or */{}",
                    spec.name,
                    step_text.unwrap_or_default(),
                    step_text.unwrap_or_default()
                )));
            }
            (single, single)
        };
        let step = u64::from(step.unwrap_or(1));
        let mut current = u64::from(low);
        while current <= u64::from(high) {
            mask |= 1 << if spec.max == 7 && current == 7 { 0 } else { current };
            current += step;
        }
    }
    Ok(mask)
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// 0 = Sunday.
fn weekday(year: i64, month: i64, day: i64) -> i64 {
    const OFFSETS: [i64; 12] = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4];
    let year = if month < 3 { year - 1 } else { year };
    (year + year / 4 - year / 100 + year / 400 + OFFSETS[(month - 1) as usize] + day) % 7
}

fn has(mask: u64, value: i64) -> bool {
    mask & (1 << value) != 0
}

/// Whether some date matches all three day fields. The calendar and its
/// weekdays repeat every 28 years from 2001 to 2099, so 2001-2028 holds them all.
fn some_date_matches(fields: &CronFields) -> Option<&'static str> {
    let mut month_and_day = false;
    for year in 2001..=2028 {
        for month in (1..=12).filter(|m| has(fields.months, *m)) {
            for day in (1..=days_in_month(year, month)).filter(|d| has(fields.days_of_month, *d)) {
                month_and_day = true;
                if has(fields.days_of_week, weekday(year, month, day)) {
                    return None;
                }
            }
        }
    }
    Some(if month_and_day {
        "No date has both that day of month (or month) and that day of week"
    } else {
        "That day of month never exists in those months (for example 31 February)"
    })
}

/// The fields of `expr`, or why it would never run.
pub fn check_cron(expr: &str) -> Result<CronFields, CronError> {
    let parts = split_fields(expr);
    if parts.len() != 5 {
        let first = parts[0];
        return Err(invalid(if first.starts_with('@') {
            "Shortcuts such as @daily are not supported; write five fields: minute hour day month weekday"
                .to_owned()
        } else if parts == [""] {
            "Enter five fields: minute hour day month weekday".to_owned()
        } else {
            format!("Expected five fields (minute hour day month weekday), got {}", parts.len())
        }));
    }
    let mut masks = [0u64; 5];
    for (index, spec) in SPECS.iter().enumerate() {
        masks[index] = field(parts[index], spec)?;
    }
    let fields = CronFields {
        minutes: masks[0],
        hours: masks[1],
        days_of_month: masks[2],
        months: masks[3],
        days_of_week: masks[4],
    };
    match some_date_matches(&fields) {
        Some(reason) => Err(invalid(reason)),
        None => Ok(fields),
    }
}
