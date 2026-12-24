//! The strict check every new or changed expression passes: the dashboard
//! form, the API, an agent's tool and a schedule file all end here, so they
//! give the same answer and the same reason.
//!
//! Unlike [`super::parse_cron`], which reads what is already stored as the
//! TypeScript did, this refuses what would never run: values out of range,
//! unknown words, backwards ranges, a zero step, and days that do not exist
//! (31 February). A new expression needs a run in the year after the check
//! ([`check_cron_at`]); 29 February passes only when one falls in that year. `MON`-`SUN` and `JAN`-`DEC` are names, in any case.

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
            // `FRI-SUN` ends the week on Sunday, which is 7 as the end of a range.
            Some(0) if !months && out.ends_with('-') => out.push('7'),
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
            let (low, mut high) = (value(from, spec)?, value(to, spec)?);
            if spec.max == 7 && high == 0 && low > 0 && !is_digits(to) {
                high = 7;
            }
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

/// How far ahead a new expression must have a run, in days.
const HORIZON_DAYS: i64 = 366;

/// `(year, month 1-based, day)` of a day count since 1970-01-01.
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(month <= 2), month, day)
}

fn day_matches(fields: &CronFields, days: i64) -> bool {
    let (year, month, day) = civil_from_days(days);
    has(fields.months, month)
        && has(fields.days_of_month, day)
        && has(fields.days_of_week, weekday(year, month, day))
}

/// Whether some date in the year after `now_ms` matches all three day fields.
/// The window starts a day early and ends a day late, so it holds that year in
/// every time zone.
fn runs_within_a_year(fields: &CronFields, now_ms: i64) -> bool {
    let today = now_ms.div_euclid(86_400_000);
    (today - 1..=today + HORIZON_DAYS).any(|days| day_matches(fields, days))
}

/// Why no date in any year matches the three day fields, or `None` when some
/// does. The calendar and its weekdays repeat every 28 years from 2001 to 2099,
/// so 2001-2028 holds them all. Only tells the reasons apart.
fn never_matches(fields: &CronFields) -> Option<&'static str> {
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

/// The fields of `expr` checked against the clock, or why it would never run.
pub fn check_cron(expr: &str) -> Result<CronFields, CronError> {
    check_cron_at(expr, crate::dreams::now_millis())
}

/// [`check_cron`] as of `now_ms`: an expression with no run in the following
/// year is refused, so 29 February passes only when one falls inside that year.
pub fn check_cron_at(expr: &str, now_ms: i64) -> Result<CronFields, CronError> {
    let fields = check_fields(expr)?;
    if runs_within_a_year(&fields, now_ms) {
        return Ok(fields);
    }
    Err(invalid("It does not run within the next year (29 February comes only in leap years)"))
}

/// The fields of `expr` when it is well formed and some date in some year
/// matches, whatever today is; what the description reads.
pub fn check_fields(expr: &str) -> Result<CronFields, CronError> {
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
    match never_matches(&fields) {
        Some(reason) => Err(invalid(reason)),
        None => Ok(fields),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reason(expr: &str) -> String {
        match check_cron(expr) {
            Err(CronError::Invalid(reason)) => reason,
            other => panic!("{expr:?} should be refused, got {other:?}"),
        }
    }

    fn ok(expr: &str) {
        assert!(check_cron(expr).is_ok(), "{expr:?} should pass: {:?}", check_cron(expr).err());
    }

    #[test]
    fn values_out_of_range_say_which_field() {
        assert_eq!(reason("0 25 * * *"), "Hour must be 0 to 23");
        assert_eq!(reason("61 * * * *"), "Minute must be 0 to 59");
        assert!(reason("0 0 0 * *").starts_with("Day of month"));
        assert!(reason("0 0 * 13 *").starts_with("Month"));
        assert!(reason("0 0 * * 8").starts_with("Day of week"));
    }

    #[test]
    fn names_work_in_any_case_alone_in_ranges_and_in_lists() {
        for expr in [
            "0 9 * * MON", "0 9 * * mon", "0 9 * * Mon-Fri", "0 9 * * SAT,SUN", "0 9 * * 1,wed,5",
            "0 9 1 JAN *", "0 9 1 jan-mar *", "0 9 1 JAN,dec *", "0 9 * * MON-FRI/2",
        ] {
            ok(expr);
        }
        assert!(reason("0 9 * * MONDAY").contains("MONDAY"));
        assert!(reason("0 9 1 FOO *").contains("FOO"));
    }

    #[test]
    fn a_range_may_end_the_week_on_sunday() {
        ok("0 9 * * 5-7");
        ok("0 9 * * FRI-SUN");
        ok("0 9 * * 0-7");
        assert_eq!(check_cron("0 9 * * FRI-SUN").unwrap().days_of_week, check_cron("0 9 * * 5,6,0").unwrap().days_of_week);
    }

    #[test]
    fn backwards_ranges_are_refused_with_the_way_to_write_them() {
        assert_eq!(reason("0 9 * * 5-1"), "Day of week range \"5-1\" goes backwards; write 5-6,0-1 instead");
        assert!(reason("0 22-6 * * *").contains("goes backwards"));
        assert!(reason("0 9 * * SAT-MON").contains("goes backwards"));
        ok("0 9 * * 5-6,0-1");
    }

    #[test]
    fn named_and_numeric_wraparound_are_treated_alike() {
        // Both spellings of a range that crosses the end are refused, and the
        // hint each gives is itself a valid way to write the same days.
        for (wrong, written, hint) in [
            ("0 9 * * 5-1", "5-6,0-1", "0 9 * * 5-6,0-1"),
            ("0 9 * * SAT-MON", "SAT-6,0-MON", "0 9 * * SAT-6,0-MON"),
            ("0 9 1 11-2 *", "11-12,1-2", "0 9 1 11-12,1-2 *"),
            ("0 9 1 NOV-FEB *", "NOV-12,1-FEB", "0 9 1 NOV-12,1-FEB *"),
            ("0 22-6 * * *", "22-23,0-6", "0 22-23,0-6 * * *"),
        ] {
            let why = reason(wrong);
            assert!(why.contains("goes backwards") && why.contains(written), "{wrong}: {why}");
            ok(hint);
        }
        // The same days, whichever way they are written.
        let days = |expr: &str| check_cron(expr).unwrap().days_of_week;
        assert_eq!(days("0 9 * * 5-6,0-1"), days("0 9 * * FRI-SAT,SUN-MON"));
        assert_eq!(days("0 9 * * SAT-6,0-MON"), days("0 9 * * 6,0,1"));
        assert_eq!(days("0 9 * * FRI-SUN"), days("0 9 * * 5-7"));
        assert_eq!(days("0 9 * * SUN-MON"), days("0 9 * * 0-1"));
        let months = |expr: &str| check_cron(expr).unwrap().months;
        assert_eq!(months("0 9 1 NOV-DEC,JAN-FEB *"), months("0 9 1 11-12,1-2 *"));
    }

    #[test]
    fn steps_need_a_range_and_a_positive_number() {
        ok("*/15 * * * *");
        ok("0-30/10 * * * *");
        ok("0 */6 * * *");
        assert_eq!(reason("*/0 * * * *"), "Minute step must be 1 or more");
        assert!(reason("5-1/0 * * * *").contains("step"));
        assert!(reason("0/15 * * * *").contains("0-59/15"));
        assert!(reason("*/x * * * *").contains("step"));
        assert!(reason("1/2/3 * * * *").contains("\"/\""));
    }

    #[test]
    fn shapes_that_are_not_five_fields_are_refused() {
        assert!(reason("").contains("five fields"));
        assert!(reason("   ").contains("five fields"));
        assert!(reason("abc").contains("five fields"));
        assert!(reason("@daily").contains("@daily"));
        assert!(reason("* * * * * *").contains("got 6"));
        assert!(reason("0 9 , * *").contains("empty"));
    }

    #[test]
    fn a_date_that_never_exists_is_refused() {
        assert!(reason("0 9 31 2 *").contains("never exists"));
        assert!(reason("0 9 30 2 *").contains("never exists"));
        assert!(reason("0 9 31 4,6,9,11 *").contains("never exists"));
        ok("0 9 31 1,3 *");
    }

    // Noon UTC on 2026-12-24, 2027-02-25, 2027-03-05 and 2028-03-05.
    const DEC_2026: i64 = 1_798_113_600_000;
    const FEB_2027: i64 = 1_803_556_800_000;
    const MAR_2027: i64 = 1_804_248_000_000;
    const MAR_2028: i64 = 1_835_870_400_000;

    #[test]
    fn a_run_is_needed_within_a_year_of_the_check() {
        let at = |expr: &str, now: i64| check_cron_at(expr, now).map(|_| ());
        // 29 February 2028 is 14 months after 24 December 2026, and 370 days
        // after 25 February 2027: outside the year.
        for now in [DEC_2026, FEB_2027] {
            let late = at("0 9 29 2 *", now).unwrap_err();
            assert!(matches!(&late, CronError::Invalid(r) if r.contains("within the next year")), "{late:?}");
        }
        // From 5 March 2027 it is 361 days away: inside.
        assert!(at("0 9 29 2 *", MAR_2027).is_ok());
        // Once it has passed, the next one is four years off.
        assert!(at("0 9 29 2 *", MAR_2028).is_err());
        // 31 February never exists, whatever the clock says.
        for now in [DEC_2026, MAR_2027, MAR_2028] {
            assert!(at("0 9 1 2 *", now).is_ok());
            assert!(at("0 9 31 2 *", now).unwrap_err().to_string().contains("never exists"));
        }
    }

    #[test]
    fn day_of_month_and_weekday_must_meet_on_some_date() {
        // Both restricted: the server needs a day that is both.
        ok("0 9 13 * 5");
        ok("0 9 1 * MON");
    }
}
