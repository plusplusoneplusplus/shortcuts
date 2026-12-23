//! A request a rule refuses, in the shape of coc's `APIError`.

use crate::ralph::json::Js;

/// Crosses as `{ error: { status, message, code, fields? } }`;
/// `src/rules.ts` throws it as a `RuleError`.
#[derive(Clone, Debug, PartialEq)]
pub struct Refusal {
    pub status: u16,
    pub message: String,
    pub code: Option<&'static str>,
    fields: Vec<String>,
}

pub(crate) fn refuse(
    status: u16,
    code: Option<&'static str>,
    message: impl Into<String>,
) -> Refusal {
    Refusal { status, message: message.into(), code, fields: Vec::new() }
}

pub(crate) fn bad_request(message: impl Into<String>) -> Refusal {
    refuse(400, Some("BAD_REQUEST"), message)
}

pub(crate) fn missing(field: &str) -> Refusal {
    let message = format!("Missing required fields: {field}");
    Refusal { fields: vec![field.to_owned()], ..refuse(400, Some("MISSING_FIELDS"), message) }
}

impl From<Refusal> for Js {
    fn from(refusal: Refusal) -> Js {
        let mut error = vec![
            ("status", Js::Num(f64::from(refusal.status))),
            ("message", Js::Str(refusal.message)),
            ("code", refusal.code.map_or(Js::Null, Js::str)),
        ];
        if !refusal.fields.is_empty() {
            error.push(("fields", Js::Arr(refusal.fields.into_iter().map(Js::Str).collect())));
        }
        Js::obj(vec![("error", Js::obj(error))])
    }
}
