//! The top-level fields of a YAML mapping, with js-yaml 4's reading of plain
//! scalars: only text and timestamps matter to a session's metadata.

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::Regex;
use saphyr_parser::{Event, Parser, ScalarStyle};

/// A field's value. `Other` is anything that is neither text nor a date.
#[derive(Clone, Debug, PartialEq)]
pub enum Field {
    Text(String),
    /// Milliseconds since the epoch.
    Time(f64),
    Other,
}

static NOT_TEXT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^(?:~|null|Null|NULL|true|True|TRUE|false|False|FALSE",
        r"|[-+]?(?:0b[01]+|0o[0-7]+|0x[0-9a-fA-F]+)",
        r"|[-+]?[0-9]+(?:\.[0-9]*)?(?:[eE][-+]?[0-9]+)?|\.[0-9]+(?:[eE][-+]?[0-9]+)?",
        r"|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))?$",
    ))
    .expect("valid regex")
});

static TIMESTAMP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"^([0-9]{4})-([0-9]{1,2})-([0-9]{1,2})",
        r"(?:(?:[Tt]|[ \t]+)([0-9]{1,2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]*))?",
        r"(?:[ \t]*(?:Z|([-+])([0-9]{1,2})(?::([0-9]{2}))?))?)?$",
    ))
    .expect("valid regex")
});

/// js-yaml's `!!timestamp`: UTC without an offset, whole milliseconds.
fn timestamp(text: &str) -> Option<f64> {
    let found = TIMESTAMP.captures(text)?;
    let number = |i: usize| found.get(i).map_or(Some(0), |m| m.as_str().parse::<i16>().ok());
    let day_only = found.get(4).is_none();
    // A date alone needs both digits of its month and day.
    if day_only && text.len() != 10 {
        return None;
    }
    let small = |i: usize| number(i).and_then(|n| i8::try_from(n).ok());
    let fraction: String = found.get(7).map_or("", |m| m.as_str()).chars().take(3).collect();
    let millis: i32 = format!("{fraction:0<3}").parse().ok()?;
    let local = jiff::civil::DateTime::new(
        number(1)?,
        small(2)?,
        small(3)?,
        small(4)?,
        small(5)?,
        small(6)?,
        millis * 1_000_000,
    )
    .ok()?;
    let utc = local.to_zoned(jiff::tz::TimeZone::UTC).ok()?.timestamp().as_millisecond();
    let offset = (i64::from(number(9)?) * 60 + i64::from(number(10)?)) * 60_000;
    let ahead = found.get(8).is_none_or(|sign| sign.as_str() == "+");
    Some((if ahead { utc - offset } else { utc + offset }) as f64)
}

fn plain(text: &str) -> Field {
    if NOT_TEXT.is_match(text) {
        Field::Other
    } else {
        timestamp(text).map_or_else(|| Field::Text(text.to_owned()), Field::Time)
    }
}

/// The fields of the document's mapping, none when it holds something else.
/// `None` where js-yaml throws: broken YAML, a repeated key, two documents.
pub fn fields(text: &str) -> Option<HashMap<String, Field>> {
    let mut fields = HashMap::new();
    let mut anchors: HashMap<usize, Field> = HashMap::new();
    let mut depth = 0usize;
    let mut documents = 0usize;
    let mut in_mapping = false;
    // The key read last, waiting for its value. A key that is a collection
    // names no field.
    let mut key: Option<Option<String>> = None;
    for event in Parser::new_from_str(text) {
        let value = match event.ok()?.0 {
            Event::DocumentStart(_) => {
                documents += 1;
                if documents > 1 {
                    return None;
                }
                continue;
            }
            Event::MappingStart(..) if depth == 0 => {
                in_mapping = true;
                depth = 1;
                continue;
            }
            Event::MappingStart(..) | Event::SequenceStart(..) => {
                depth += 1;
                continue;
            }
            Event::MappingEnd | Event::SequenceEnd => {
                depth -= 1;
                Field::Other
            }
            Event::Alias(anchor) => anchors.get(&anchor).cloned().unwrap_or(Field::Other),
            Event::Scalar(text, style, anchor, tag) => {
                let value = match tag {
                    Some(tag) if tag.is_yaml_core_schema() && tag.suffix == "str" => {
                        Field::Text(text.into_owned())
                    }
                    Some(_) => Field::Other,
                    None if style == ScalarStyle::Plain => plain(&text),
                    None => Field::Text(text.into_owned()),
                };
                if anchor > 0 {
                    anchors.insert(anchor, value.clone());
                }
                value
            }
            _ => continue,
        };
        if !in_mapping || depth != 1 {
            continue;
        }
        match key.take() {
            None => {
                key = Some(match value {
                    Field::Text(name) => Some(name),
                    _ => None,
                })
            }
            Some(Some(name)) => {
                if fields.insert(name, value).is_some() {
                    return None;
                }
            }
            Some(None) => {}
        }
    }
    Some(fields)
}
