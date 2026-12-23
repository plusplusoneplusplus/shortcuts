//! Work one chat hands to another, on this server or a remote one: the
//! workspace's job ledger, the origin's request journal and the destination's
//! admission journal, with the claims and receipts they exchange.
//!
//! Everything here is a pure step over the saved text. coc reads and writes
//! the ledger and the journals, makes the ids, the secrets and the times, and
//! calls the other server.

mod admissions;
mod claims;
mod jobs;
mod requests;
mod shapes;

use crate::js_schema::{Issue, Schema};
use crate::ralph::json::Js;

/// Why an operation was refused.
#[derive(Debug)]
pub enum Refusal {
    /// The message to throw.
    Message(String),
    /// The input or the saved rows do not have their shape.
    Invalid(Vec<Issue>),
}

impl Refusal {
    fn text<T>(message: impl Into<String>) -> Result<T, Refusal> {
        Err(Refusal::Message(message.into()))
    }

    /// `{ message }` or `{ issues }`. Issues never quote the value.
    pub fn to_js(&self) -> Js {
        match self {
            Refusal::Message(message) => Js::obj(vec![("message", Js::str(message))]),
            Refusal::Invalid(issues) => {
                Js::obj(vec![("issues", Js::Arr(issues.iter().map(Issue::to_js).collect()))])
            }
        }
    }
}

type Answer = Result<Js, Refusal>;

/// Runs one operation; `op` names it.
pub fn run(op: &Js) -> Answer {
    let name = string(&op.prop("op"));
    match name.split_once('.') {
        Some(("jobs", step)) => jobs::run(step, op),
        Some(("requests", step)) => requests::run(step, op),
        Some(("admissions", step)) => admissions::run(step, op),
        Some(("claims", step)) => claims::run(step, op),
        _ => unknown(&name),
    }
}

fn unknown(name: &str) -> Answer {
    Refusal::text(format!("unknown delegation operation {name}"))
}

fn parse(schema: &Schema, value: &Js) -> Answer {
    schema.parse(value).map_err(Refusal::Invalid)
}

/// The rows of a parsed list.
fn rows(value: Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items,
        _ => Vec::new(),
    }
}

/// The rows a journal file holds; a missing file holds none.
fn journal(schema: &Schema, raw: &Js) -> Result<Vec<Js>, Refusal> {
    let Js::Str(raw) = raw else { return Ok(Vec::new()) };
    let Some(saved) = Js::parse(raw) else { return Refusal::text("The journal is not valid JSON") };
    parse(schema, &saved).map(rows)
}

fn string(value: &Js) -> String {
    match value {
        Js::Str(text) => text.clone(),
        _ => String::new(),
    }
}

/// `value.slice(0, max)`, in the units JavaScript counts; a cut character
/// loses both halves.
fn head(value: &Js, max: usize) -> Js {
    match value {
        Js::Str(text) => {
            let mut units = 0;
            let end = text.char_indices().find(|(_, c)| {
                units += c.len_utf16();
                units > max
            });
            Js::str(end.map_or(text.as_str(), |(at, _)| &text[..at]))
        }
        Js::Arr(items) => Js::Arr(items.iter().take(max).cloned().collect()),
        other => other.clone(),
    }
}

/// Whether two values have the same JSON text.
fn same_json(a: &Js, b: &Js) -> bool {
    a.stringify() == b.stringify()
}

fn is(value: &Js, text: &str) -> bool {
    matches!(value, Js::Str(value) if value == text)
}

fn state(delivery: &Js) -> String {
    string(&delivery.prop("state"))
}

/// Keys set to `undefined` are left out.
fn object(entries: Vec<(&str, Js)>) -> Js {
    Js::obj(entries.into_iter().filter(|(_, value)| !matches!(value, Js::Undef)).collect())
}

/// A result cut to the sizes the ledger keeps.
fn cut_result(result: &Js) -> Js {
    result.spread(vec![
        ("summary", head(&result.prop("summary"), shapes::MAX_RESULT_SUMMARY)),
        ("reason", head(&result.prop("reason"), 2_000)),
        ("links", head(&result.prop("links"), 20)),
    ])
}
