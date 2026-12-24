//! Parameter and row helpers shared by the typed stores.

use crate::sqlite::{Parameters, Row, Value};

pub(super) fn text(value: &str) -> Value {
    Value::Text(value.to_owned())
}

/// `Some` binds the text, `None` binds NULL.
pub(super) fn optional_text(value: Option<&str>) -> Value {
    value.map_or(Value::Null, text)
}

pub(super) fn positional(values: Vec<Value>) -> Parameters {
    Parameters::Positional(values)
}

pub(super) fn placeholders(count: usize) -> String {
    vec!["?"; count].join(", ")
}

/// Bind each listed column from `row` by name; a missing column binds NULL.
pub(super) fn named(columns: &[&str], row: &Row) -> Parameters {
    Parameters::Named(
        columns
            .iter()
            .map(|column| ((*column).to_owned(), row.get(*column).cloned().unwrap_or(Value::Null)))
            .collect(),
    )
}

/// `INSERT INTO table (a, b) VALUES (@a, @b)`.
pub(super) fn insert_sql(table: &str, columns: &[&str]) -> String {
    let values = columns.iter().map(|column| format!("@{column}")).collect::<Vec<_>>();
    format!("INSERT INTO {table} ({}) VALUES ({})", columns.join(", "), values.join(", "))
}

/// [`insert_sql`] that replaces the listed columns of a row with the same `key`.
pub(super) fn upsert_sql(table: &str, columns: &[&str], key: &[&str]) -> String {
    let updates: Vec<String> = columns
        .iter()
        .filter(|column| !key.contains(column))
        .map(|column| format!("{column} = excluded.{column}"))
        .collect();
    format!(
        "{} ON CONFLICT ({}) DO UPDATE SET {}",
        insert_sql(table, columns),
        key.join(", "),
        updates.join(", ")
    )
}

pub(super) fn integer(row: &Row, column: &str) -> Option<i64> {
    match row.get(column) {
        Some(Value::Integer(value)) => Some(*value),
        Some(Value::Real(value)) => Some(*value as i64),
        _ => None,
    }
}

pub(super) fn text_column<'a>(row: &'a Row, column: &str) -> Option<&'a str> {
    match row.get(column) {
        Some(Value::Text(value)) => Some(value),
        _ => None,
    }
}

/// JavaScript truthiness of a SQLite value read back as a number or text.
pub(super) fn truthy(row: &Row, column: &str) -> bool {
    match row.get(column) {
        Some(Value::Integer(value)) => *value != 0,
        Some(Value::Real(value)) => *value != 0.0 && !value.is_nan(),
        Some(Value::Text(value)) => !value.is_empty(),
        Some(Value::Blob(_)) => true,
        Some(Value::Null) | None => false,
    }
}

/// Validate each assignment's column against a whitelist and build
/// `a = ?, b = ?` with its values.
pub(super) fn assignments(
    allowed: &[&str],
    what: &str,
    assignments: &[(String, Value)],
) -> crate::sqlite::Result<(Vec<String>, Vec<Value>)> {
    let mut clauses = Vec::new();
    let mut values = Vec::new();
    for (column, value) in assignments {
        if !allowed.contains(&column.as_str()) {
            return Err(crate::sqlite::Error::InvalidArgument(format!(
                "{what} column `{column}` cannot be updated"
            )));
        }
        clauses.push(format!("{column} = ?"));
        values.push(value.clone());
    }
    Ok((clauses, values))
}
