//! The TypeScript `describeCron`: a short English summary for the common
//! shapes, the expression itself for everything else.

use super::parse::{is_digits, js_parse_int, split_fields};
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

/// `dow.split(',').map(d => days[parseInt(d, 10)] || d).join(', ')`.
fn day_names(dow: &str) -> String {
    dow.split(',')
        .map(|d| {
            let index = js_parse_int(d);
            if (0.0..7.0).contains(&index) && index.fract() == 0.0 {
                DAYS[index as usize]
            } else {
                d
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// Human-readable summary of `expr`, or `expr` unchanged.
pub fn describe_cron(expr: &str) -> String {
    let parts = split_fields(expr);
    if parts.len() != 5 {
        return expr.to_owned();
    }
    let [min, hour, dom, month, dow] = [parts[0], parts[1], parts[2], parts[3], parts[4]];
    let rest_star = dom == "*" && month == "*" && dow == "*";

    if min == "*" && hour == "*" && rest_star {
        return "Every minute".to_owned();
    }
    if let Some(step) = star_step(min) {
        if hour == "*" && rest_star {
            return format!("Every {step} minutes");
        }
    }
    if let Some(step) = star_step(hour) {
        if min == "0" && rest_star {
            return format!("Every {step} hours");
        }
    }
    if is_digits(hour) && is_digits(min) && dom == "*" && month == "*" {
        let time = format!("{}:{}", pad(hour), pad(min));
        if dow == "*" {
            return format!("Every day at {time}");
        }
        return format!("{} at {time}", day_names(dow));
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
        return format!("{} at {times}", day_names(dow));
    }
    expr.to_owned()
}
