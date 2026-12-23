//! The decision API: bounded yes/no, choice and score questions about a state
//! the caller supplies, answered by a model.
//!
//! [`request`] checks what a caller sends, [`prompt`] words it for the model,
//! and [`output`] turns the model's text into answers. Code, not the model,
//! derives every choice, score, legend and confidence.

mod output;
mod prompt;
mod request;

use crate::ralph::json::Js;

/// At most this many problems are reported at once.
const MAX_REPORTED_ERRORS: usize = 20;
const DANGEROUS_KEYS: [&str; 3] = ["__proto__", "prototype", "constructor"];

/// Runs one operation; `op` names it. An error is the message to throw.
pub fn run(op: &Js) -> Result<Js, String> {
    let request = op.prop("request");
    Ok(match text(&op.prop("op")) {
        "validate" => match request::validate(&op.prop("body")) {
            Ok(request) => Js::obj(vec![("request", request)]),
            Err(errors) => reported(errors),
        },
        "parseOutput" => output::parse(text(&op.prop("text")), &request),
        "confidence" => {
            let odds: Vec<f64> = items(&op.prop("odds")).iter().map(Js::to_number).collect();
            Js::Num(output::confidence(&odds))
        }
        "prompt" => Js::Str(prompt::decision(&request)),
        "repairPrompt" => {
            let errors = op.prop("errors");
            let errors: Vec<&str> = items(&errors).iter().map(text).collect();
            Js::Str(prompt::repair(&request, text(&op.prop("invalid")), &errors))
        }
        "expectedShape" => prompt::expected_shape(&request),
        other => return Err(format!("unknown decision operation {other}")),
    })
}

fn reported(mut errors: Vec<String>) -> Js {
    errors.truncate(MAX_REPORTED_ERRORS);
    Js::obj(vec![("errors", Js::Arr(errors.into_iter().map(Js::Str).collect()))])
}

fn text(value: &Js) -> &str {
    match value {
        Js::Str(text) => text,
        _ => "",
    }
}

fn items(value: &Js) -> &[Js] {
    match value {
        Js::Arr(items) => items,
        _ => &[],
    }
}

/// A question's option or level keys, in request order.
fn answer_keys(question: &Js) -> Vec<String> {
    match text(&question.prop("type")) {
        "choice" => items(&question.prop("options")).iter().map(Js::js_string).collect(),
        "score" => (0..items(&question.prop("criteria")).len()).map(|n| n.to_string()).collect(),
        _ => Vec::new(),
    }
}
