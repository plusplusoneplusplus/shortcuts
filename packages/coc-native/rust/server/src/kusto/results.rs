//! What a Kusto cluster answers, as the rows CoC keeps: the first primary
//! table of a V2 (query) or V1 (command) response, read as Microsoft's
//! `azure-kusto-data` reads it, with every cell a JSON scalar. Kept within
//! [`MAX_KUSTO_ROWS`] and [`MAX_BYTES`]; `row_count` is the whole count.

use std::sync::LazyLock;

use coc_native_core::canvas::js;
use coc_native_core::canvas::kusto::MAX_KUSTO_ROWS;
use coc_native_core::repos::pr_review_state::date_parse;
use coc_native_core::terminal_sessions::iso_string;
use coc_native_core::transcripts::json::Json;
use regex::Regex;

/// A stored result's JSON, at most.
const MAX_BYTES: usize = 8 * 1024 * 1024;
/// `Number.MAX_SAFE_INTEGER`: as long as a row count gets.
const LONGEST_COUNT: f64 = 9_007_199_254_740_991.0;
/// The level of a status row up to which it is an error.
const ERROR_LEVEL: f64 = 2.0;

static TIMESPAN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(-?)(?:([0-9]+).)?([0-9]{2}):([0-9]{2}):([0-9]{2}(?:\.[0-9]+)?)$")
        .expect("a valid pattern")
});
static MOCK_ERROR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?is)^error\b:?\s*(.*)$").expect("a valid pattern"));
static MOCK_BIG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^big\b:?\s*([0-9]+)?$").expect("a valid pattern"));

#[derive(Clone, Debug, PartialEq)]
pub struct Results {
    pub columns: Vec<(String, String)>,
    pub rows: Vec<Json>,
    pub row_count: usize,
    pub truncated: bool,
}

fn text(value: &str) -> Json {
    Json::Str(value.to_owned())
}

fn columns_json(columns: &[(String, String)]) -> Json {
    let column = |(name, kind): &(String, String)| {
        Json::Obj(vec![("name".into(), text(name)), ("type".into(), text(kind))])
    };
    Json::Arr(columns.iter().map(column).collect())
}

impl Results {
    /// `{ columns, rows, rowCount, truncated }`.
    pub fn into_json(self) -> Json {
        Json::Obj(vec![
            ("columns".into(), self.columns_json()),
            ("rows".into(), Json::Arr(self.rows)),
            ("rowCount".into(), Json::Num(self.row_count as f64)),
            ("truncated".into(), Json::Bool(self.truncated)),
        ])
    }

    pub fn columns_json(&self) -> Json {
        columns_json(&self.columns)
    }

    /// Keeps the first rows that fit. The others are counted, not read.
    fn keep<R>(
        columns: Vec<(String, String)>,
        rows: impl Iterator<Item = R>,
        mut cells: impl FnMut(R) -> Result<Vec<Json>, String>,
    ) -> Result<Self, String> {
        let empty = Json::Obj(vec![
            ("columns".into(), columns_json(&columns)),
            ("rows".into(), Json::Arr(Vec::new())),
            ("rowCount".into(), Json::Num(LONGEST_COUNT)),
            ("truncated".into(), Json::Bool(false)),
        ]);
        let mut bytes = empty.stringify().len();
        if bytes > MAX_BYTES {
            return Err("Kusto result column metadata exceeds the byte limit.".to_owned());
        }
        let mut kept = Self { columns, rows: Vec::new(), row_count: 0, truncated: false };
        for row in rows {
            kept.row_count += 1;
            if kept.truncated || kept.rows.len() >= MAX_KUSTO_ROWS {
                kept.truncated = true;
                continue;
            }
            let row = Json::Arr(cells(row)?.into_iter().map(scalar).collect());
            let size = row.stringify().len() + usize::from(!kept.rows.is_empty());
            if bytes + size > MAX_BYTES {
                kept.truncated = true;
                continue;
            }
            bytes += size;
            kept.rows.push(row);
        }
        Ok(kept)
    }

    /// The first primary table of the answer to a query.
    pub fn of_query(body: &str) -> Result<Self, String> {
        let frames = parsed(body)?;
        let frames = frames.as_array().ok_or_else(|| unreadable("not a list of frames"))?;
        let kind = |frame: &Json| js::str_of(js::get(frame, "FrameType")).map(str::to_owned);
        let tables = || frames.iter().filter(|frame| kind(frame).as_deref() == Some("DataTable"));
        let of_kind = |name: &'static str| {
            tables().filter(move |table| js::str_of(js::get(table, "TableKind")) == Some(name))
        };
        let completion =
            frames.iter().rfind(|frame| kind(frame).as_deref() == Some("DataSetCompletion"));
        if let Some(errors) = errors(of_kind("QueryCompletionInformation").next_back(), completion)
        {
            return Err(format!("Kusto request had errors. {}", errors.join(",")));
        }
        Self::of_table(of_kind("PrimaryResult").next())
    }

    /// The first primary table of the answer to a management command. Of more
    /// than two tables the last one says what each of the others is.
    pub fn of_command(body: &str) -> Result<Self, String> {
        let answer = parsed(body)?;
        let tables = js::get(&answer, "Tables").and_then(Json::as_array).unwrap_or_default();
        let primary = match tables {
            [] => return Err(unreadable("no tables")),
            [first] | [first, _] => Some(first),
            [tables @ .., contents] => {
                let at = |row: usize, name: &str| {
                    let column = columns(contents).iter().position(|(column, _)| column == name)?;
                    let rows = js::get(contents, "Rows")?.as_array()?;
                    js::str_of(rows.get(row)?.as_array()?.get(column)).map(str::to_owned)
                };
                let primary = |row: usize| {
                    matches!(at(row, "Kind").as_deref(), Some("QueryResult" | "PrimaryResult"))
                };
                tables.iter().enumerate().find(|(row, _)| primary(*row)).map(|(_, table)| table)
            }
        };
        Self::of_table(primary)
    }

    fn of_table(table: Option<&Json>) -> Result<Self, String> {
        let Some(table) = table else { return Self::keep(Vec::new(), std::iter::empty(), Ok) };
        let columns = columns(table);
        let kinds: Vec<String> =
            columns.iter().map(|(_, kind)| kind.to_ascii_lowercase()).collect();
        let rows = js::get(table, "Rows").and_then(Json::as_array).unwrap_or_default();
        Self::keep(columns, rows.iter(), |row| {
            let row = row.as_array().unwrap_or_default();
            let cell = |(at, kind): (usize, &String)| {
                let value = row.get(at).cloned().unwrap_or(Json::Null);
                match kind.as_str() {
                    "datetime" => Ok(datetime(value)),
                    "timespan" => timespan(value),
                    _ => Ok(value),
                }
            };
            kinds.iter().enumerate().map(cell).collect()
        })
    }

    /// The answer to a `mock:` query, which holds its own data and reaches no
    /// cluster; `None` for any other. `mock: error: <message>` fails, `mock:
    /// big: <rows>` makes rows up, and the rest is `{ columns, rows }`.
    pub fn of_mock(query: &str) -> Option<Result<Self, String>> {
        let query = query.trim();
        let head = query.get(..5).filter(|head| head.eq_ignore_ascii_case("mock:"))?;
        let rest = query[head.len()..].trim();
        if let Some(error) = MOCK_ERROR.captures(rest) {
            let message = error[1].trim();
            let message = if message.is_empty() { "Mock Kusto error" } else { message };
            return Some(Err(message.to_owned()));
        }
        if let Some(big) = MOCK_BIG.captures(rest) {
            let rows = big.get(1).map_or(Ok(MAX_KUSTO_ROWS as u32 + 50), |rows| {
                rows.as_str().parse::<u32>().map_err(|_| "Invalid array length".to_owned())
            });
            let columns = [("Index", "long"), ("Value", "real"), ("Label", "string")];
            let columns = columns.map(|(name, kind)| (name.to_owned(), kind.to_owned()));
            return Some(rows.and_then(|rows| {
                Self::keep(columns.to_vec(), 0..rows, |row| {
                    let index = f64::from(row);
                    Ok(vec![
                        Json::Num(index),
                        Json::Num(index * 1.5),
                        Json::Str(format!("row-{row}")),
                    ])
                })
            }));
        }
        Some(Self::of_mock_table(rest))
    }

    fn of_mock_table(rest: &str) -> Result<Self, String> {
        let table: Json = serde_json::from_str(rest).map_err(|error| error.to_string())?;
        let list = |key: &str| {
            let list = js::get(&table, key).and_then(Json::as_array);
            list.ok_or_else(|| format!("a mock Kusto result needs a list of {key}"))
        };
        let columns = list("columns")?.iter().enumerate();
        let columns = columns.map(|(at, column)| named(at, column, "name", &["type"])).collect();
        let width = list("columns")?.len();
        Self::keep(columns, list("rows")?.iter(), |row| {
            let row = row.as_array().unwrap_or_default();
            Ok((0..width).map(|at| row.get(at).cloned().unwrap_or(Json::Null)).collect())
        })
    }
}

fn parsed(body: &str) -> Result<Json, String> {
    Json::parse(body).ok_or_else(|| unreadable("not JSON"))
}

fn unreadable(why: &str) -> String {
    format!("Failed to parse response ({{200}}) with the following error [{why}].")
}

/// A column's name and type. One without a name is called by its place.
fn named(at: usize, column: &Json, name: &str, kinds: &[&str]) -> (String, String) {
    let field = |key: &str| js::str_of(js::get(column, key)).map(str::to_owned);
    let kind = kinds.iter().find_map(|key| field(key).filter(|kind| !kind.is_empty()));
    (
        field(name).unwrap_or_else(|| format!("Column{}", at + 1)),
        kind.unwrap_or_else(|| "string".to_owned()),
    )
}

fn columns(table: &Json) -> Vec<(String, String)> {
    let columns = js::get(table, "Columns").and_then(Json::as_array).unwrap_or_default();
    let columns = columns.iter().enumerate();
    columns
        .map(|(at, column)| named(at, column, "ColumnName", &["ColumnType", "DateType"]))
        .collect()
}

/// What the status rows and the last frame say went wrong; `None` for a
/// query that worked.
fn errors(status: Option<&Json>, completion: Option<&Json>) -> Option<Vec<String>> {
    let mut errors = Vec::new();
    if let Some(status) = status {
        let columns = columns(status);
        let rows = js::get(status, "Rows").and_then(Json::as_array).unwrap_or_default();
        for row in rows {
            let value = |name: &str| {
                let at = columns.iter().position(|(column, _)| column == name)?;
                row.as_array()?.get(at)
            };
            let shown = |name: &str| value(name).map_or("undefined".to_owned(), js::to_js_string);
            if matches!(value("Level"), Some(Json::Num(level)) if *level <= ERROR_LEVEL) {
                errors.push(format!(
                    "Please provide the following data to Kusto: CRID={} Description: {}",
                    shown("ClientRequestId"),
                    shown("Payload")
                ));
            }
        }
    }
    let failed = completion.filter(|frame| js::truthy(js::get(frame, "HasErrors")));
    if let Some(frame) = failed {
        let listed = js::get(frame, "OneApiErrors").and_then(Json::as_array).unwrap_or_default();
        errors.extend(listed.iter().filter_map(|error| {
            let message = js::get(js::get(error, "error")?, "@message")?;
            js::str_of(Some(message)).map(str::to_owned)
        }));
    }
    (failed.is_some() || !errors.is_empty()).then_some(errors)
}

/// A date and time in ISO form with milliseconds.
fn datetime(value: Json) -> Json {
    match value {
        Json::Str(raw) if raw.is_empty() => Json::Null,
        Json::Str(raw) => match date_parse(&raw) {
            ms if ms.is_finite() => Json::Str(iso_string(ms)),
            _ => text("Invalid Date"),
        },
        other => other,
    }
}

/// A length of time (`[-][d.]hh:mm:ss[.fffffff]`) in milliseconds.
fn timespan(value: Json) -> Result<Json, String> {
    let raw = match value {
        Json::Null => return Ok(Json::Null),
        Json::Str(raw) if raw.is_empty() => return Ok(Json::Null),
        value => js::to_js_string(&value),
    };
    let parts =
        TIMESPAN.captures(&raw).ok_or(format!("Timespan value '{raw}' cannot be decoded"))?;
    let part = |at: usize| parts.get(at).map_or(0.0, |part| part.as_str().parse().unwrap_or(0.0));
    let sign = if parts[1].is_empty() { 1.0 } else { -1.0 };
    let seconds = part(2) * 86_400.0 + part(3) * 3_600.0 + part(4) * 60.0 + part(5);
    Ok(Json::Num(sign * 1000.0 * seconds))
}

/// A list or an object (a `dynamic` value) as its JSON text.
fn scalar(value: Json) -> Json {
    match value {
        value @ (Json::Arr(_) | Json::Obj(_)) => Json::Str(value.stringify()),
        value => value,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;

    fn value(results: Results) -> Value {
        serde_json::from_str(&results.into_json().stringify()).unwrap()
    }

    fn table(kind: &str, columns: Value, rows: Value) -> Value {
        json!({ "FrameType": "DataTable", "TableKind": kind, "Columns": columns, "Rows": rows })
    }

    #[test]
    fn a_query_answers_its_first_primary_table_as_scalars() {
        let columns = json!([
            { "ColumnName": "At", "ColumnType": "datetime" },
            { "ColumnName": "For", "ColumnType": "timespan" },
            { "ColumnName": "Bag", "ColumnType": "dynamic" },
            { "ColumnName": null },
        ]);
        let rows = json!([
            ["2026-01-02T03:04:05.1234567Z", "-1.02:03:04.5", { "a": null, "b": [1] }, 7],
            ["", null, null],
            [null, "", "text", true],
        ]);
        let frames = json!([
            { "FrameType": "DataSetHeader" },
            table("QueryProperties", json!([]), json!([])),
            table("PrimaryResult", columns, rows),
            table("PrimaryResult", json!([]), json!([])),
            table("QueryCompletionInformation", json!([{ "ColumnName": "Level" }]), json!([[4]])),
            { "FrameType": "DataSetCompletion", "HasErrors": false },
        ]);
        let answer = value(Results::of_query(&frames.to_string()).unwrap());
        assert_eq!(
            answer,
            json!({
                "columns": [
                    { "name": "At", "type": "datetime" },
                    { "name": "For", "type": "timespan" },
                    { "name": "Bag", "type": "dynamic" },
                    { "name": "Column4", "type": "string" },
                ],
                "rows": [
                    ["2026-01-02T03:04:05.123Z", -93784500, "{\"a\":null,\"b\":[1]}", 7],
                    [null, null, null, null],
                    [null, null, "text", true],
                ],
                "rowCount": 3,
                "truncated": false,
            })
        );
    }

    #[test]
    fn errors_in_a_response_fail_the_query() {
        let status = json!([
            { "ColumnName": "Level" }, { "ColumnName": "ClientRequestId" }, { "ColumnName": "Payload" },
        ]);
        let frames = json!([
            table("PrimaryResult", json!([]), json!([])),
            table("QueryCompletionInformation", status, json!([[2, "KNC;1", "too big"], [4, "", "fine"]])),
            { "FrameType": "DataSetCompletion", "HasErrors": true,
              "OneApiErrors": [{ "error": { "@message": "cut off" } }] },
        ]);
        assert_eq!(
            Results::of_query(&frames.to_string()).unwrap_err(),
            "Kusto request had errors. Please provide the following data to Kusto: CRID=KNC;1 Description: too big,cut off"
        );
        for body in ["<html>", "{}"] {
            let error = Results::of_query(body).unwrap_err();
            assert!(error.starts_with("Failed to parse response ({200})"), "{error}");
        }
        let frames = json!([table(
            "PrimaryResult",
            json!([{ "ColumnName": "T", "ColumnType": "timespan" }]),
            json!([["soon"]]),
        )]);
        let error = Results::of_query(&frames.to_string()).unwrap_err();
        assert_eq!(error, "Timespan value 'soon' cannot be decoded");
    }

    #[test]
    fn a_command_answers_the_table_its_contents_name() {
        let table = |name: &str| json!({ "TableName": name, "Columns": [{ "ColumnName": name, "ColumnType": "string" }], "Rows": [["x"]] });
        let first = |tables: Value| {
            let answer = Results::of_command(&json!({ "Tables": tables }).to_string()).unwrap();
            answer.columns.first().map(|(name, _)| name.clone())
        };
        assert_eq!(first(json!([table("A")])).as_deref(), Some("A"));
        assert_eq!(first(json!([table("A"), table("B")])).as_deref(), Some("A"));
        let contents = |kinds: [&str; 2]| {
            let rows: Vec<Value> = kinds.iter().map(|kind| json!([0, kind])).collect();
            json!({ "Columns": [{ "ColumnName": "Ordinal" }, { "ColumnName": "Kind" }], "Rows": rows })
        };
        let tables = |kinds| json!([table("A"), table("B"), contents(kinds)]);
        assert_eq!(first(tables(["QueryStatus", "QueryResult"])).as_deref(), Some("B"));
        assert_eq!(first(tables(["QueryStatus", "QueryProperties"])), None);
        assert!(Results::of_command("{}").is_err());
    }

    #[test]
    fn a_mock_query_brings_its_own_answer() {
        assert_eq!(Results::of_mock("StormEvents | take 1"), None);
        assert_eq!(Results::of_mock("moçk"), None);
        let error = |query: &str| Results::of_mock(query).unwrap().unwrap_err();
        assert_eq!(error("mock: error"), "Mock Kusto error");
        assert_eq!(error(" MOCK:error: no\nluck "), "no\nluck");
        assert_eq!(error("mock: big 5000000000"), "Invalid array length");
        assert!(!error("mock: nonsense").is_empty());

        let big = Results::of_mock("mock: big").unwrap().unwrap();
        assert_eq!((big.rows.len(), big.row_count, big.truncated), (10_000, 10_050, true));
        let two = value(Results::of_mock("mock:big: 2").unwrap().unwrap());
        assert_eq!(two["rows"], json!([[0, 0, "row-0"], [1, 1.5, "row-1"]]));

        let given = r#"mock: {"columns":[{"name":"a","type":"long"}],"rows":[[{"x":1}],[]]}"#;
        let given = value(Results::of_mock(given).unwrap().unwrap());
        assert_eq!(given["rows"], json!([["{\"x\":1}"], [null]]));
        assert_eq!(given["columns"], json!([{ "name": "a", "type": "long" }]));
    }

    #[test]
    fn rows_past_the_byte_limit_are_counted_only() {
        let columns = vec![("a".to_owned(), "string".to_owned())];
        let half = Json::Str("é".repeat(MAX_BYTES / 4));
        let kept = Results::keep(columns, 0..3, |_| Ok(vec![half.clone()])).unwrap();
        assert_eq!((kept.rows.len(), kept.row_count, kept.truncated), (1, 3, true));
        let wide = vec![("a".repeat(MAX_BYTES), String::new())];
        assert!(Results::keep(wide, 0..0, |_| Ok(Vec::new())).is_err());
    }
}
