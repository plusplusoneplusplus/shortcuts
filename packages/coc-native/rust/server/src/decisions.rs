//! Bounded yes/no, choice and score questions about a text, answered by a small
//! Copilot model (coc's `server/decisions`): the `system_one` tool. The request
//! and the answers are checked by [`coc_native_core::decisions`]; an answer that
//! does not fit is asked for once more. Always this one model and never the
//! chat's own provider. It runs here with [`Transforms`].

use std::time::{Duration, Instant};

use coc_native_core::decisions;
use coc_native_core::executors::tool_ledger;
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::Json;

use crate::rpc::Upstream;
use crate::transforms::{Failure, Transform, Transforms};

const MODEL: &str = "gpt-6-luna";
const LIMIT: Duration = Duration::from_secs(120);
/// Why there is no decision: a code of the decision API, the message, and
/// details for the caller.
pub(crate) struct Refusal {
    code: &'static str,
    message: String,
    details: Js,
}

impl Refusal {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), details: Js::Undef }
    }

    fn into_js(self) -> Js {
        Js::obj(vec![
            ("code", Js::str(self.code)),
            ("message", Js::Str(self.message)),
            ("details", self.details),
        ])
    }
}

fn run(op: &str, fields: Vec<(&str, Js)>) -> Js {
    let mut request = Js::obj(vec![("op", Js::str(op))]);
    for (name, value) in fields {
        request.set(name, value);
    }
    // Only an unknown operation fails.
    decisions::run(&request).unwrap_or(Js::Undef)
}

fn refused(failure: Failure) -> Refusal {
    let code = |code: Option<String>| Js::opt_str(code.as_deref());
    match failure {
        Failure::Unavailable { error, code: provider } => Refusal {
            details: match provider {
                Some(_) => Js::obj(vec![("providerErrorCode", code(provider))]),
                None => Js::Undef,
            },
            ..Refusal::new(
                "DECISION_BACKEND_UNAVAILABLE",
                match error {
                    Some(error) => format!("Copilot is unavailable: {error}"),
                    None => "Copilot is unavailable.".to_owned(),
                },
            )
        },
        Failure::TimedOut => Refusal::new(
            "DECISION_TIMEOUT",
            format!("Copilot decision call timed out after {}ms.", LIMIT.as_millis()),
        ),
        Failure::Failed { error, code: provider, request, sent } => Refusal {
            details: Js::obj(vec![
                ("providerErrorCode", code(provider)),
                ("requestId", code(request)),
                ("inferenceDispatched", sent.map_or(Js::Undef, Js::Bool)),
            ]),
            ..Refusal::new(
                "DECISION_UPSTREAM_FAILED",
                format!("Copilot decision call failed: {error}"),
            )
        },
    }
}

/// `total` and one more answer's usage.
fn add_usage(total: Js, usage: &Js) -> Js {
    if !usage.truthy() {
        return total;
    }
    let count = |value: &Js| if value.is_nullish() { 0.0 } else { value.to_number() };
    let sum = |key| (key, Js::Num(count(&total.prop(key)) + count(&usage.prop(key))));
    Js::obj(["inputTokens", "outputTokens", "totalTokens"].map(sum).into())
}

/// The chat's tool calls, oldest first, for `query` (`{excludeId?, scope}`): of
/// the turn that runs (`live`) and, unless only those are asked for, of the
/// `stored` ones. Coc's `createToolCallLedger`.
pub(crate) fn tool_calls(live: &Js, stored: &Js, query: &Js) -> Js {
    let json = |value: &Js| value.stringify().and_then(|text| Json::parse(&text));
    let timeline = |turn: &Js| {
        let timeline = turn.prop("timeline");
        let calls = match &timeline {
            Js::Arr(items) => items.iter().filter(|item| item.prop("toolCall").truthy()).collect(),
            _ => Vec::new(),
        };
        calls.into_iter().filter_map(json).collect::<Vec<_>>()
    };
    let stored = match stored {
        Js::Arr(turns) if query.prop("scope") == Js::str("any") => {
            Some(turns.iter().map(|turn| Json::Arr(timeline(turn))).collect::<Vec<_>>())
        }
        _ => None,
    };
    let exclude = json(&query.prop("excludeId"));
    let calls = tool_ledger::list(&timeline(live), stored.as_deref(), exclude.as_ref());
    Js::parse(&Json::Arr(calls).stringify()).unwrap_or(Js::Undef)
}

/// Answer `questions` about `state` for a chat that works in `folder`:
/// `{ model, backend, answers, usage?, metadata }`, or `{ refused }`. An answer
/// that does not fit is asked for once more only if `repair`.
pub(crate) async fn evaluate(
    transforms: &Transforms,
    node: &Upstream,
    state: Js,
    questions: Js,
    folder: &str,
    repair: bool,
) -> Js {
    let started = Instant::now();
    let answer = decide(transforms, node, state, questions, folder, repair).await;
    let ms = started.elapsed().as_millis();
    match answer {
        Ok((answers, usage, attempts)) => Js::obj(vec![
            ("model", Js::str(MODEL)),
            ("backend", Js::str("copilot")),
            ("answers", answers),
            ("usage", usage),
            (
                "metadata",
                Js::obj(vec![
                    ("confidenceKind", Js::str("self_reported")),
                    ("attempts", Js::Num(f64::from(attempts))),
                    ("durationMs", Js::Num(ms as f64)),
                ]),
            ),
        ]),
        Err(refusal) => {
            eprintln!("[coc-server] a decision failed after {ms} ms: {}", refusal.code);
            Js::obj(vec![("refused", refusal.into_js())])
        }
    }
}

async fn decide(
    transforms: &Transforms,
    node: &Upstream,
    state: Js,
    questions: Js,
    folder: &str,
    repair: bool,
) -> Result<(Js, Js, u32), Refusal> {
    let body =
        Js::obj(vec![("backend", Js::str("copilot")), ("state", state), ("questions", questions)]);
    let checked = run("validate", vec![("body", body)]);
    let Some(request) = checked.get("request") else {
        let errors = checked.prop("errors");
        let first = match &errors {
            Js::Arr(errors) => errors.first().map_or_else(String::new, Js::js_string),
            _ => String::new(),
        };
        return Err(Refusal {
            details: Js::obj(vec![("errors", errors)]),
            ..Refusal::new("DECISION_INVALID_REQUEST", format!("Invalid decision request: {first}"))
        });
    };
    let mut prompt = run("prompt", vec![("request", request.clone())]);
    let mut usage = Js::Undef;
    let mut attempt = 1;
    loop {
        let asked = Transform {
            prompt: prompt.js_string(),
            model: MODEL.to_owned(),
            folder: Some(folder.to_owned()),
            limit: LIMIT,
        };
        let said = transforms.run(node, asked).await.map_err(refused)?;
        if let Some(other) = said.model.filter(|model| !model.is_empty() && model != MODEL) {
            return Err(Refusal::new(
                "DECISION_MODEL_MISMATCH",
                format!("Copilot used unexpected model '{other}' (expected '{MODEL}')."),
            ));
        }
        usage = add_usage(usage, &said.usage);
        let given = Js::str(said.text.as_str());
        let parsed =
            run("parseOutput", vec![("text", given.clone()), ("request", request.clone())]);
        if let Some(answers) = parsed.get("answers") {
            return Ok((answers.clone(), usage, attempt));
        }
        let errors = match parsed.get("notJson") {
            Some(text) => {
                let error = serde_json::from_str::<serde::de::IgnoredAny>(&text.js_string()).err();
                let why = error.map_or_else(|| "unreadable".to_owned(), |error| error.to_string());
                Js::Arr(vec![Js::Str(format!("output is not valid JSON: {why}"))])
            }
            None => parsed.prop("errors"),
        };
        if attempt == 2 || !repair {
            return Err(Refusal {
                details: Js::obj(vec![("errors", errors)]),
                ..Refusal::new(
                    "DECISION_INVALID_OUTPUT",
                    format!("Copilot returned invalid decision output after {attempt} attempts."),
                )
            });
        }
        prompt = run(
            "repairPrompt",
            vec![("request", request.clone()), ("invalid", given), ("errors", errors)],
        );
        attempt += 1;
    }
}
