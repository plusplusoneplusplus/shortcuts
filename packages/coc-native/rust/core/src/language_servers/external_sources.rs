//! The pure rules of coc's external definition sources (was part of
//! `server/language-servers/external-sources.ts`): which semantic-tokens
//! request a session can answer for a whole external file, and the words for
//! a failed read. The capability registry and the reads stay with the caller.

use crate::transcripts::json::Json;

/// Why reading an external source failed, in words the editor can show.
pub fn describe_failure(reason: &str) -> &'static str {
    match reason {
        "unknown-resource" => "That definition source is no longer available.",
        "expired" => "That definition source expired. Run Go to Definition again.",
        "moved" => "That definition source moved or was replaced.",
        "not-a-file" => "That definition source is missing.",
        "too-large" => "That definition source is too large to display.",
        "binary" => "That definition source is not a text file.",
        "cancelled" => "Reading the definition source was cancelled.",
        _ => "Failed to read the definition source.",
    }
}

/// `value === true || (typeof value === 'object' && value !== null)`.
fn offered(value: Option<&Json>) -> bool {
    matches!(value, Some(Json::Bool(true) | Json::Obj(_) | Json::Arr(_)))
}

/// The request for a whole file: `full` when the server advertises it
/// (initialize capabilities first, then dynamic registrations), otherwise
/// `range` over every line; `None` when it offers neither.
pub fn semantic_tokens_request(
    capabilities: Option<&Json>,
    dynamic_registrations: Option<&Json>,
    content: &str,
) -> Option<Json> {
    let mut options: Vec<Option<&Json>> =
        vec![capabilities.and_then(|c| c.get("semanticTokensProvider"))];
    if let Some(registrations) = dynamic_registrations.and_then(Json::as_array) {
        for registration in registrations {
            if registration.get("method").and_then(Json::as_str)
                == Some("textDocument/semanticTokens")
            {
                options.push(registration.get("registerOptions"));
            }
        }
    }
    let mut range = false;
    for option in options.into_iter().flatten() {
        if !matches!(option, Json::Obj(_) | Json::Arr(_)) {
            continue;
        }
        if offered(option.get("full")) {
            return Some(obj(vec![
                ("method", Json::Str("textDocument/semanticTokens/full".into())),
                ("params", obj(vec![])),
            ]));
        }
        range = range || offered(option.get("range"));
    }
    if !range {
        return None;
    }
    let lines: Vec<&str> = content.split('\n').collect();
    let last = lines[lines.len() - 1];
    let position = |line: usize, character: usize| {
        obj(vec![("line", Json::Num(line as f64)), ("character", Json::Num(character as f64))])
    };
    Some(obj(vec![
        ("method", Json::Str("textDocument/semanticTokens/range".into())),
        (
            "params",
            obj(vec![(
                "range",
                obj(vec![
                    ("start", position(0, 0)),
                    ("end", position(lines.len() - 1, last.encode_utf16().count())),
                ]),
            )]),
        ),
    ]))
}

fn obj(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}
