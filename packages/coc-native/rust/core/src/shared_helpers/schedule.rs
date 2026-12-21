use super::{number, text};
use crate::{cron, transcripts::js_trim};
use serde_json::{json, Value};

fn scrub(expression: &str, now: i64, name: &str) -> Option<String> {
    let expression = js_trim(expression);
    if regex::Regex::new(r"/0+(?:\s|,|$)").unwrap().is_match(expression) {
        return Some("Invalid cron expression: step must be positive".into());
    }
    let parts: Vec<_> = expression
        .split(|ch: char| js_trim(&ch.to_string()).is_empty())
        .filter(|part| !part.is_empty())
        .collect();
    let bounds = [(0, 59), (0, 23), (1, 31), (1, 12), (0, 6)];
    let range = regex::Regex::new(r"^(\d+)-(\d+)(?:/\d+)?$").unwrap();
    if parts.len() == 5
        && parts.iter().enumerate().any(|(index, field)| {
            field.split(',').any(|part| {
                range.captures(part).is_some_and(|hit| {
                    hit[1].parse::<f64>().unwrap_or(f64::INFINITY) < bounds[index].0 as f64
                        || hit[2].parse::<f64>().unwrap_or(f64::INFINITY) > bounds[index].1 as f64
                })
            })
        })
    {
        return Some("Invalid cron expression: a field is out of range".into());
    }
    let fields = match cron::parse_cron(expression) {
        Ok(fields) => fields,
        Err(error) => return Some(error.to_string()),
    };
    // The core cron parser drops impossible values; reject them here before that projection.
    if parts.iter().enumerate().any(|(index, field)| {
        field.split(',').any(|part| {
            let range = part.split('/').next().unwrap_or("");
            if range == "*" || range.contains('-') && range.as_bytes()[0] != b'-' {
                return false;
            }
            let signed = range.trim_start_matches('+');
            let digits: String =
                signed.chars().take_while(|ch| ch.is_ascii_digit() || *ch == '-').collect();
            let value = digits.parse::<i64>();
            value.is_err()
                || value.is_ok_and(|value| value < bounds[index].0 || value > bounds[index].1)
        })
    }) {
        return Some("Invalid cron expression: a field is out of range".into());
    }
    if [fields.minutes, fields.hours, fields.days_of_month, fields.months, fields.days_of_week]
        .contains(&0)
    {
        return Some("Invalid cron expression: a field is out of range".into());
    }
    if fields.minutes.count_ones() > 1 {
        return Some("The schedule must run at most once an hour".into());
    }
    let tz = cron::resolve_time_zone(name);
    let mut previous = match cron::next_cron_time(expression, now, &tz) {
        Ok(Some(time)) => time,
        Ok(None) => return Some("This schedule never runs".into()),
        Err(error) => return Some(error.to_string()),
    };
    let horizon = now.saturating_add(8 * 86400000);
    while previous < horizon {
        let next = match cron::next_cron_time(expression, previous, &tz) {
            Ok(Some(time)) => time,
            Ok(None) => break,
            Err(error) => return Some(error.to_string()),
        };
        if next - previous < 3600000 {
            return Some("The schedule must run at most once an hour".into());
        }
        previous = next;
    }
    None
}

pub(super) fn call(operation: &str, args: &Value) -> Result<Value, String> {
    Ok(match operation {
        "validateScrubCron" => {
            if number(&args[1]).is_finite() {
                json!(scrub(&text(&args[0]), number(&args[1]) as i64, &text(&args[2])))
            } else {
                json!("This schedule never runs")
            }
        }
        "slugifyName" => {
            let slug = regex::Regex::new("[^a-z0-9]+")
                .unwrap()
                .replace_all(&text(&args[0]).to_lowercase(), "-")
                .trim_matches('-')
                .to_string();
            json!(if slug.is_empty() { "schedule".into() } else { slug })
        }
        _ => return Err(format!("Unknown schedule helper: {operation}")),
    })
}
