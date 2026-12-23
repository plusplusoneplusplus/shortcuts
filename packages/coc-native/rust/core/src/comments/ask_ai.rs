//! Ask AI prompts (coc's `task-comments-ai.ts` and `diff-comments-ai.ts`,
//! forge's `ai/prompt-builder.ts` and default commands): the Clarify, Go
//! Deeper and Custom commands, and a plain question about a comment.

use std::collections::HashMap;

use super::{is_str, JsJson};
use crate::forge_utils::template::{substitute, Missing, Options};

/// What the comment is on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AskAiSubject {
    /// A task file, a note or an artifact.
    Document,
    Diff,
}

const CLARIFY: &str = "Please clarify the following snippet with more depth.

- Explain what it does in plain language.
- Walk through the key steps, including control flow and data flow.
- State any assumptions you are making from limited context.
- Call out ambiguities and ask up to 3 targeted questions.
- Suggest 2 to 3 concrete next checks, such as what to inspect or test next.

Snippet";

const GO_DEEPER: &str =
    "Please provide an in-depth explanation and analysis of the following snippet.

Go beyond a summary and explore the surrounding implications.

- Intent and responsibilities in the broader system.
- Step-by-step control flow and data flow.
- Edge cases and failure modes, including correctness, security, and performance.
- Likely dependencies and impacts, and what else to inspect.
- Concrete improvements or refactors with tradeoffs.
- How to validate, including focused tests, repro steps, or logs.

Snippet";

const CUSTOM: &str = "Please explain the following snippet";

/// `value ?? undefined` as text.
fn text(value: Option<&JsJson>) -> Option<String> {
    value.filter(|v| **v != JsJson::Null).map(JsJson::to_js_string)
}

fn truthy_text(value: Option<&JsJson>) -> Option<String> {
    value.filter(|v| v.truthy()).map(JsJson::to_js_string)
}

/// The prompt template of a named command; `None` for an unknown one.
fn command_template(id: Option<&JsJson>, custom_question: Option<&str>) -> Option<String> {
    if is_str(id, "clarify") {
        Some(CLARIFY.to_owned())
    } else if is_str(id, "go-deeper") {
        Some(GO_DEEPER.to_owned())
    } else if is_str(id, "custom") {
        Some(custom_question.unwrap_or(CUSTOM).to_owned())
    } else {
        None
    }
}

/// Fill `{{selection}}`, `{{file}}`, `{{heading}}`, `{{context}}` and
/// `{{headings}}` (any other name becomes empty), then append the selection
/// and file unless a `{{` is left.
fn fill(template: &str, values: HashMap<String, String>) -> String {
    let options = Options { strict: false, missing: Missing::Empty, preserve_special: false };
    let prompt = substitute(template, &values, options).unwrap_or_else(|_| template.to_owned());
    if prompt.contains("{{") {
        return prompt;
    }
    format!("{prompt} \"{}\" in the file {}", values["selection"], values["file"])
}

fn command_prompt(
    subject: AskAiSubject,
    template: &str,
    comment: &JsJson,
    body: &JsJson,
) -> String {
    let context = comment.get("context");
    let document = body.get("documentContext").filter(|_| subject == AskAiSubject::Document);
    let of_document = |key| text(document.and_then(|d| d.get(key)));
    let file = match subject {
        AskAiSubject::Document => {
            of_document("filePath").or_else(|| text(comment.get("filePath"))).unwrap_or_default()
        }
        AskAiSubject::Diff => context_text(context, "filePath"),
    };
    let headings = document
        .and_then(|d| d.get("allHeadings"))
        .and_then(JsJson::as_array)
        .map(|all| all.iter().map(|h| text(Some(h)).unwrap_or_default()).collect::<Vec<_>>());
    let values = [
        ("selection", text(comment.get("selectedText")).unwrap_or_default()),
        ("file", file),
        ("heading", of_document("nearestHeading").unwrap_or_default()),
        ("context", of_document("surroundingLines").unwrap_or_default()),
        ("headings", headings.unwrap_or_default().join(", ")),
    ];
    let mut prompt = fill(template, values.into_iter().map(|(k, v)| (k.to_owned(), v)).collect());
    if subject == AskAiSubject::Diff {
        prompt.push_str(&format!(
            "\n\nDiff context: {} ({} → {})",
            context_text(context, "filePath"),
            context_text(context, "oldRef"),
            context_text(context, "newRef"),
        ));
        if let Some(written) = truthy_text(comment.get("comment")) {
            prompt.push_str(&format!("\nUser comment: \"{written}\""));
        }
    }
    prompt
}

fn context_text(context: Option<&JsJson>, key: &str) -> String {
    text(context.and_then(|c| c.get(key))).unwrap_or_default()
}

fn question_prompt(subject: AskAiSubject, comment: &JsJson, question: &str) -> String {
    let context = comment.get("context");
    let (mut prompt, source) = match subject {
        AskAiSubject::Document => (
            "Context: The user is reviewing a markdown task document.\n".to_owned(),
            "They selected the following text:",
        ),
        AskAiSubject::Diff => (
            format!(
                "Context: The user is reviewing a git diff.\nFile: {}\nDiff range: {} → {}\n\n",
                context_text(context, "filePath"),
                context_text(context, "oldRef"),
                context_text(context, "newRef"),
            ),
            "They selected the following text from the diff:",
        ),
    };
    if let Some(selected) = truthy_text(comment.get("selectedText")) {
        prompt.push_str(&format!("{source}\n---\n{selected}\n---\n\n"));
    }
    if let Some(written) = truthy_text(comment.get("comment")) {
        prompt.push_str(&format!("Their comment says: \"{written}\"\n\n"));
    }
    prompt.push_str(&format!("Question: {question}\n\nProvide a clear, actionable response."));
    prompt
}

/// The prompt of an Ask AI request: `commandId` (`clarify`, `go-deeper`,
/// `custom`) with `customQuestion` and, for a document, `documentContext`;
/// without a known command, `customQuestion` or `question`.
pub fn ask_ai_prompt(subject: AskAiSubject, comment: &JsJson, body: &JsJson) -> String {
    let custom = truthy_text(body.get("customQuestion"));
    match command_template(body.get("commandId"), custom.as_deref()) {
        Some(template) => command_prompt(subject, &template, comment, body),
        None => {
            let question = custom.unwrap_or_else(|| {
                body.get("question").map_or_else(|| "undefined".to_owned(), JsJson::to_js_string)
            });
            question_prompt(subject, comment, &question)
        }
    }
}
