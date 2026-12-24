//! The top-level fields of a YAML mapping: only text and timestamps matter
//! to a session's metadata.

use std::collections::HashMap;

use crate::js_yaml_load::{load, Value};

/// A field's value. `Other` is anything that is neither text nor a date.
#[derive(Clone, Debug, PartialEq)]
pub enum Field {
    Text(String),
    /// Milliseconds since the epoch.
    Time(f64),
    Other,
}

/// The fields of the document's mapping, none when it holds something else.
/// `None` where js-yaml throws: broken YAML, a repeated key, two documents.
pub fn fields(text: &str) -> Option<HashMap<String, Field>> {
    let document = load(text).ok()?;
    let mapping = document.as_ref().and_then(|document| match document.root {
        Value::Map(id) => document.mappings.get(id),
        _ => None,
    });
    let entries = mapping.map_or(&[][..], |mapping| mapping.entries());
    Some(
        entries
            .iter()
            .map(|(key, value)| {
                let field = match value {
                    Value::Str(text) => Field::Text(String::from_utf16_lossy(text)),
                    Value::Date(ms) => Field::Time(*ms),
                    _ => Field::Other,
                };
                (String::from_utf16_lossy(key), field)
            })
            .collect(),
    )
}
