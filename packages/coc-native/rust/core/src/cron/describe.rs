//! The TypeScript `describeCron`: a short English summary for the common
//! shapes, the expression itself for everything else.

use super::check::{check_fields, with_names};
use super::parse::{is_digits, split_fields};
use crate::transcripts::json::write_js_number;

const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/// `/^\*\/(\d+)$/` → the digits.
fn star_step(field: &str) -> Option<&str> {
    field.strip_prefix("*/").filter(|digits| is_digits(digits))
}

/// `n.padStart(2, '0')` for an ASCII string.
fn pad(text: &str) -> String {
    if text.len() < 2 {
        format!("{text:0>2}")
    } else {
        text.to_owned()
    }
}

/// `Number(digits)` for ASCII digits.
fn js_number(digits: &str) -> f64 {
    digits.parse().expect("ASCII digits parse as f64")
}

/// `String(value)` for a non-negative number.
fn js_number_string(value: f64) -> String {
    if value.is_infinite() {
        return "Infinity".to_owned();
    }
    let mut out = String::new();
    write_js_number(&mut out, value);
    out
}

/// One day-of-week number (`0`–`7`, both ends Sunday) as its short name.
fn day_name(digits: &str) -> Option<&'static str> {
    if !is_digits(digits) {
        return None;
    }
    match digits.parse::<u32>() {
        Ok(n) if n <= 7 => Some(DAYS[(n % 7) as usize]),
        _ => None,
    }
}

/// The day-of-week field in words: `1-5` is "Weekdays", `0,6` "Weekends", a
/// range `a-b` reads "Mon-Wed". `None` for anything else (a step, `*`), which
/// has no short true reading.
fn day_names(dow: &str) -> Option<String> {
    match dow {
        "1-5" => return Some("Weekdays".to_owned()),
        "0,6" | "6,0" | "6,7" | "7,6" | "6-7" => return Some("Weekends".to_owned()),
        _ => {}
    }
    let names: Option<Vec<String>> = dow
        .split(',')
        .map(|d| match d.split_once('-') {
            Some((from, to)) => Some(format!("{}-{}", day_name(from)?, day_name(to)?)),
            None => day_name(d).map(str::to_owned),
        })
        .collect();
    names.map(|names| names.join(", "))
}

/// `*/step` as the step, when it divides `cycle` evenly: only then is it "every
/// `step`" (`*/7` minutes is not every 7 minutes).
fn even_step(field: &str, cycle: f64) -> Option<&str> {
    star_step(field).filter(|step| {
        let value = js_number(step);
        value >= 1.0 && cycle % value == 0.0
    })
}

/// Human-readable summary of `expr`, or `expr` unchanged.
pub fn describe_cron(expr: &str) -> String {
    let parts = split_fields(expr);
    // A reading of an expression that never runs would not be true.
    if parts.len() != 5 || check_fields(expr).is_err() {
        return expr.to_owned();
    }
    let dow_names = with_names(parts[4], false);
    let [min, hour, dom, month, dow] = [parts[0], parts[1], parts[2], parts[3], dow_names.as_str()];
    let rest_star = dom == "*" && month == "*" && dow == "*";

    if min == "*" && hour == "*" && rest_star {
        return "Every minute".to_owned();
    }
    if let Some(step) = even_step(min, 60.0) {
        if hour == "*" && rest_star {
            return format!("Every {step} minutes");
        }
    }
    if let Some(step) = even_step(hour, 24.0) {
        if min == "0" && rest_star {
            return format!("Every {step} hours");
        }
    }
    if hour == "*" && is_digits(min) && rest_star {
        if min.bytes().all(|b| b == b'0') {
            return "Every hour".to_owned();
        }
        return format!("Every hour at :{}", pad(min));
    }
    if is_digits(hour) && is_digits(min) && dom == "*" && month == "*" {
        let time = format!("{}:{}", pad(hour), pad(min));
        if dow == "*" {
            return format!("Every day at {time}");
        }
        return match day_names(dow) {
            Some(days) => format!("{days} at {time}"),
            None => expr.to_owned(),
        };
    }
    if hour.contains(',')
        && hour.split(',').all(is_digits)
        && is_digits(min)
        && dom == "*"
        && month == "*"
    {
        let mut hours: Vec<f64> = hour.split(',').map(js_number).collect();
        // `sort((a, b) => a - b)`; digits never give NaN.
        hours.sort_by(f64::total_cmp);
        let times = hours
            .into_iter()
            .map(|h| format!("{}:{}", pad(&js_number_string(h)), pad(min)))
            .collect::<Vec<_>>()
            .join(", ");
        if dow == "*" {
            return format!("Every day at {times}");
        }
        return match day_names(dow) {
            Some(days) => format!("{days} at {times}"),
            None => expr.to_owned(),
        };
    }
    expr.to_owned()
}
