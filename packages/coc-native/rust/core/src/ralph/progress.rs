//! The progress.md journal grammar and the human-input blocks (was
//! `portable/progress-section.ts` and `portable/human-input.ts`).

use std::sync::LazyLock;

use regress::Regex;
use serde::Deserialize;

use super::json::Js;
use super::text::{js_trim, normalize_newlines};
use crate::devtunnel::js::number_string;

static SECTION_HEADER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^##\s+Iteration\s+(\d+)\s+[—\-]\s+(RALPH_NEXT|RALPH_COMPLETE|RALPH_NEEDS_INPUT|NONE)\s+[—\-]\s+(\S+?)\s*$")
        .expect("valid section header")
});

/// One `## Iteration N — SIGNAL — TIMESTAMP` section.
#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct ProgressSection {
    pub iteration: f64,
    pub signal: String,
    #[serde(default)]
    pub timestamp: String,
    pub body: String,
}

impl ProgressSection {
    pub fn to_js(&self) -> Js {
        Js::obj(vec![
            ("iteration", Js::Num(self.iteration)),
            ("signal", Js::str(self.signal.clone())),
            ("timestamp", Js::str(self.timestamp.clone())),
            ("body", Js::str(self.body.clone())),
        ])
    }
}

/// One progress.md iteration block with the canonical heading.
pub fn format_progress_section(
    iteration: f64,
    signal: &str,
    timestamp: &str,
    body: Option<&str>,
) -> String {
    let body = js_trim(body.unwrap_or(""));
    let header = format!("## Iteration {} — {signal} — {timestamp}", number_string(iteration));
    let newline = if body.ends_with('\n') { "" } else { "\n" };
    format!("{header}\n{body}{newline}")
}

/// The iteration sections of a progress.md journal; accepts the em dash and
/// the legacy ASCII hyphen.
pub fn parse_progress_sections(progress_md: &str) -> Vec<ProgressSection> {
    let text = normalize_newlines(progress_md);
    let mut sections = Vec::new();
    let mut current: Option<ProgressSection> = None;
    let mut body: Vec<&str> = Vec::new();
    for line in text.split('\n') {
        if let Some(m) = SECTION_HEADER.find(line) {
            if let Some(mut section) = current.take() {
                section.body = js_trim(&body.join("\n")).to_owned();
                sections.push(section);
            }
            body.clear();
            let group = |i| m.group(i).map_or("", |r| &line[r]);
            current = Some(ProgressSection {
                iteration: group(1).parse().unwrap_or(f64::NAN),
                signal: group(2).to_owned(),
                timestamp: group(3).to_owned(),
                body: String::new(),
            });
            continue;
        }
        if current.is_some() {
            body.push(line);
        }
    }
    if let Some(mut section) = current {
        section.body = js_trim(&body.join("\n")).to_owned();
        sections.push(section);
    }
    sections
}

/// A human answer: one string or a list.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum Answer {
    One(String),
    Many(Vec<String>),
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
pub struct HumanAnswer {
    pub question: String,
    pub answer: Answer,
}

/// The user's reply to a `RALPH_NEEDS_INPUT` batch.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HumanInput {
    pub iteration: f64,
    pub answered_at: String,
    pub answers: Vec<HumanAnswer>,
    pub note: Option<String>,
}

fn format_answer(answer: &Answer) -> String {
    match answer {
        Answer::Many(items) if items.is_empty() => "(none)".into(),
        Answer::Many(items) => items.join(", "),
        Answer::One(text) => {
            let trimmed = js_trim(text);
            if trimmed.is_empty() {
                "(empty)".into()
            } else {
                trimmed.to_owned()
            }
        }
    }
}

fn answer_lines(input: &HumanInput) -> Vec<String> {
    let mut lines = Vec::new();
    for (index, entry) in input.answers.iter().enumerate() {
        lines.push(format!("{}. Q: {}", index + 1, entry.question));
        lines.push(format!("   A: {}", format_answer(&entry.answer)));
    }
    if let Some(note) = input.note.as_deref().map(js_trim).filter(|n| !n.is_empty()) {
        lines.push(format!("Note: {note}"));
    }
    lines
}

/// The `## Human input — <ts>` section appended when the user answers. Its
/// header does not match the iteration grammar, so signal recovery skips it.
pub fn format_human_input_section(input: &HumanInput, request_context: Option<&str>) -> String {
    let mut lines = vec![
        format!("## Human input — {}", input.answered_at),
        format!("Asked by: iteration {}", number_string(input.iteration)),
    ];
    if let Some(context) = request_context.map(js_trim).filter(|c| !c.is_empty()) {
        lines.push(format!("Context: {context}"));
    }
    lines.extend(answer_lines(input));
    format!("{}\n", lines.join("\n"))
}

/// The `<human_answers>` block of the iteration prompt that resumes a session.
pub fn format_human_answers_block(input: &HumanInput) -> String {
    let mut lines = vec![
        "<human_answers>".to_owned(),
        format!(
            "Human answers to the questions raised in iteration {} (answered {}).",
            number_string(input.iteration),
            input.answered_at
        ),
        "Treat these as binding decisions for this iteration; they are also recorded in the progress journal.".to_owned(),
    ];
    lines.extend(answer_lines(input));
    lines.push("</human_answers>".to_owned());
    lines.join("\n")
}
