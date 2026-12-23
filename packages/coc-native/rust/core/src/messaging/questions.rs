//! Relayed `ask_user` questions: the layout each connector renders, and how a
//! chat reply answers one.

use super::teams::Question as Layout;
use crate::connector::js::{is_js_whitespace, trim};
use crate::ralph::json::Js;

/// One option of a select or multi-select question.
#[derive(Clone, Debug, Default)]
pub struct QuestionOption {
    pub value: String,
    pub label: String,
    pub description: Option<String>,
}

/// The parts of a question a reply is read against.
#[derive(Clone, Debug, Default)]
pub struct QuestionShape {
    /// `select`, `multi-select`, `yes-no`, `confirm`, `text`, `textarea`, …
    pub kind: String,
    pub options: Vec<QuestionOption>,
    /// The draft of a textarea question; other defaults are not used.
    pub default_text: Option<String>,
    /// The index of the recommended option.
    pub recommended: Option<f64>,
}

impl QuestionShape {
    /// The shape of a question as its chat has it.
    pub fn read(question: &Js) -> Self {
        let text = |of: &Js, key: &str| match of.get(key) {
            Some(Js::Str(text)) => Some(text.clone()),
            _ => None,
        };
        let options = match question.get("options") {
            Some(Js::Arr(options)) => options.as_slice(),
            _ => &[],
        };
        let options = options.iter().map(|option| QuestionOption {
            value: text(option, "value").unwrap_or_default(),
            label: text(option, "label").unwrap_or_default(),
            description: text(option, "description"),
        });
        Self {
            kind: text(question, "type").unwrap_or_default(),
            options: options.collect(),
            default_text: text(question, "defaultValue"),
            recommended: match question.get("recommended") {
                Some(Js::Num(index)) => Some(*index),
                _ => None,
            },
        }
    }

    fn has_options(&self) -> bool {
        matches!(self.kind.as_str(), "select" | "multi-select") && !self.options.is_empty()
    }

    fn is_yes_no(&self) -> bool {
        matches!(self.kind.as_str(), "yes-no" | "confirm")
    }

    fn option_by_text(&self, text: &str) -> Option<&QuestionOption> {
        let needle = text.to_lowercase();
        self.options.iter().find(|option| {
            option.label.to_lowercase() == needle || option.value.to_lowercase() == needle
        })
    }

    /// The option a 1-based number names.
    fn option_by_number(&self, text: &str) -> Option<&QuestionOption> {
        self.options.get(text.parse::<usize>().ok()?.checked_sub(1)?)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum AnswerValue {
    Flag(bool),
    Text(String),
    List(Vec<String>),
}

#[derive(Clone, Debug, PartialEq)]
pub enum QuestionReply {
    Answer {
        value: AnswerValue,
        /// Textarea answers only: whether the draft was changed.
        edited: Option<bool>,
    },
    Skip,
    Invalid(&'static str),
}

const MAX_TEXTAREA_BYTES: usize = 32 * 1024;

fn is_number(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())
}

/// `/^word$/i`; the words hold no letter with a non-ASCII case pair the
/// pattern would match without the `u` flag.
fn is_word(text: &str, word: &str) -> bool {
    text.eq_ignore_ascii_case(word)
}

/// Read a chat reply as an answer to `question`.
pub fn parse_reply(question: &QuestionShape, text: &str) -> QuestionReply {
    let answer = |value| QuestionReply::Answer { value, edited: None };
    if question.kind == "textarea" {
        if is_word(text, "skip") {
            return QuestionReply::Skip;
        }
        let draft = question.default_text.as_deref();
        let value = draft.filter(|_| is_word(text, "send")).unwrap_or(text);
        if value.is_empty() {
            return QuestionReply::Invalid(
                "Textarea answers must be non-empty strings. Use Skip to discard a draft.",
            );
        }
        if value.len() > MAX_TEXTAREA_BYTES {
            return QuestionReply::Invalid(
                "Textarea answers must be at most 32 KiB of UTF-8 text.",
            );
        }
        let edited = value.replace("\r\n", "\n") != draft.unwrap_or("").replace("\r\n", "\n");
        return QuestionReply::Answer {
            value: AnswerValue::Text(value.to_owned()),
            edited: Some(edited),
        };
    }
    let reply = trim(text);
    if reply.is_empty() {
        return QuestionReply::Invalid("Please reply with your answer.");
    }
    if is_word(reply, "skip") {
        return QuestionReply::Skip;
    }
    if question.is_yes_no() {
        if is_word(reply, "y") || is_word(reply, "yes") {
            return answer(AnswerValue::Flag(true));
        }
        if is_word(reply, "n") || is_word(reply, "no") {
            return answer(AnswerValue::Flag(false));
        }
    }
    if question.has_options() {
        if question.kind == "select" {
            let option = if is_number(reply) {
                question.option_by_number(reply)
            } else {
                question.option_by_text(reply)
            };
            if let Some(option) = option {
                return answer(AnswerValue::Text(option.value.clone()));
            }
        } else if let Some(option) = question.option_by_text(reply) {
            return answer(AnswerValue::List(vec![option.value.clone()]));
        } else {
            let numbers = reply
                .split(|c| c == ',' || is_js_whitespace(c))
                .filter(|part| !part.is_empty())
                .map(|part| if is_number(part) { question.option_by_number(part) } else { None })
                .collect::<Option<Vec<_>>>();
            if let Some(options) = numbers.filter(|options| !options.is_empty()) {
                let mut values: Vec<String> = Vec::new();
                for option in options {
                    if !values.contains(&option.value) {
                        values.push(option.value.clone());
                    }
                }
                return answer(AnswerValue::List(values));
            }
        }
    }
    answer(AnswerValue::Text(reply.to_owned()))
}

/// The one-line reply hint, e.g. `Reply: 1-3, your own answer, or "skip"`.
pub fn question_hint(question: &QuestionShape) -> String {
    if question.kind == "textarea" {
        return if question.default_text.is_some() {
            "Reply \"send\" to use this draft, reply with your full edited text, or \"skip\""
        } else {
            "Reply with your full text, or \"skip\""
        }
        .into();
    }
    let count = question.options.len();
    let example = if question.is_yes_no() {
        "yes / no".into()
    } else if !question.has_options() {
        return "Reply: your answer or \"skip\"".into();
    } else if count == 1 {
        "1".into()
    } else if question.kind == "multi-select" {
        "1,2".into()
    } else {
        format!("1-{count}")
    };
    format!("Reply: {example}, your own answer, or \"skip\"")
}

/// How a bridge shows `question`, whose text is `text`: the one at `index` of
/// `total` asked together.
pub fn layout(question: &QuestionShape, text: &str, index: usize, total: usize) -> Layout {
    Layout {
        progress: (total > 1).then(|| format!("(Question {} of {total})", index + 1)),
        question: trim(text).to_owned(),
        options: option_lines(question),
        draft: question.default_text.clone().filter(|_| question.kind == "textarea"),
        hint: question_hint(question),
    }
}

/// The numbered option lines of `question`, e.g. `2. Files (recommended)`.
pub fn option_lines(question: &QuestionShape) -> Vec<String> {
    if !question.has_options() {
        return Vec::new();
    }
    question
        .options
        .iter()
        .enumerate()
        .map(|(index, option)| {
            let recommended = question.recommended == Some(index as f64);
            let description = option.description.as_deref().filter(|d| !d.is_empty());
            format!(
                "{}. {}{}{}",
                index + 1,
                option.label,
                if recommended { " (recommended)" } else { "" },
                description.map(|d| format!(" — {d}")).unwrap_or_default(),
            )
        })
        .collect()
}
