//! Small features around a chat: Quick Ask side notes, prompt autocomplete,
//! the ids of a user's images, and project threads that resolve themselves.
//!
//! [`run`] answers the pure rules; [`side_notes`] also owns the note files and
//! [`thread_resolve`] the request table. The caller keeps the AI calls, the
//! chat reads and the pull request reads.

mod autocomplete;
mod images;
pub mod side_notes;
pub mod thread_resolve;

use crate::ralph::json::Js;

/// Runs one operation; `op` names it. An error is the message to throw.
pub fn run(op: &Js) -> Result<Js, String> {
    let input = op.prop("input");
    Ok(match text(&op.prop("op")) {
        "sideNotePrompt" => Js::Str(side_notes::prompt(&input)),
        "regionPrompt" => Js::Str(side_notes::region_prompt(&input)),
        "sideNoteLabel" => Js::Str(side_notes::label(text(&op.prop("text")))),
        "fingerprint" => Js::Str(side_notes::fingerprint(text(&op.prop("text")))),
        "autocompleteSettings" => autocomplete::settings(&op.prop("ai"), op.prop("force").truthy()),
        "autocompleteModel" => {
            autocomplete::model(&op.prop("models"), &op.prop("requested"), &op.prop("failures"))
        }
        "completionPrompt" => {
            Js::Str(autocomplete::prompt(text(&op.prop("prefix")), &op.prop("context")))
        }
        "completion" => autocomplete::completion(
            text(&op.prop("response")),
            text(&op.prop("prefix")),
            op.prop("maxChars").to_number() as usize,
        )
        .ok()
        .flatten()
        .map_or(Js::Null, Js::Str),
        "completionResult" => match autocomplete::completion(
            text(&op.prop("response")),
            text(&op.prop("prefix")),
            op.prop("maxChars").to_number() as usize,
        ) {
            Ok(Some(completion)) => {
                Js::obj(vec![("kind", Js::str("suggestion")), ("completion", Js::Str(completion))])
            }
            Ok(None) => Js::obj(vec![("kind", Js::str("empty"))]),
            Err(()) => Js::obj(vec![("kind", Js::str("invalid"))]),
        },
        "threadVerdict" => Js::str(thread_resolve::verdict(op)),
        "pullRequestVerdict" => {
            let states = op.prop("states");
            let states: Vec<&str> = items(&states).iter().map(text).collect();
            Js::str(thread_resolve::pull_request_verdict(&states))
        }
        other => return Err(format!("unknown chat tool operation {other}")),
    })
}

pub use images::{chat_image_attachments, image_ids_block};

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
