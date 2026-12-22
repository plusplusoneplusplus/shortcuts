//! The Ralph loop signal and `RALPH_PROGRESS:` block (was `portable/signal-parser.ts`).

use std::sync::LazyLock;

use regress::Regex;

use super::text::{is_identifier_byte, js_trim, normalize_newlines};

/// `RALPH_NEEDS_INPUT` ends a progress block but is never the parsed signal:
/// the decision honours it only when the question block is valid.
const SIGNAL_TOKENS: [&str; 3] = ["RALPH_COMPLETE", "RALPH_NEXT", "RALPH_NEEDS_INPUT"];

static PROGRESS_MARKER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"RALPH_PROGRESS:\s*\n?").expect("valid progress marker"));

/// The parsed signal (`RALPH_COMPLETE`, `RALPH_NEXT` or `NONE`) and the trimmed progress block.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedSignal {
    pub signal: &'static str,
    pub progress: String,
}

pub fn parse_ralph_signal(response: &str) -> ParsedSignal {
    let text = normalize_newlines(response);
    let mut complete = false;
    let mut next = false;
    let bytes = text.as_bytes();
    let mut index = 0usize;
    while index < bytes.len() {
        if has_prefix_boundary(bytes, index) {
            if let Some((signals, end)) = parse_signal_run(&text, index) {
                for signal in signals {
                    match signal {
                        "RALPH_COMPLETE" => complete = true,
                        "RALPH_NEXT" => next = true,
                        _ => {}
                    }
                }
                index = index.max(end - 1);
            }
        }
        index += 1;
    }
    let signal = if complete {
        "RALPH_COMPLETE"
    } else if next {
        "RALPH_NEXT"
    } else {
        "NONE"
    };
    ParsedSignal { signal, progress: extract_progress(&text) }
}

fn extract_progress(text: &str) -> String {
    let Some(m) = PROGRESS_MARKER.find(text) else {
        return String::new();
    };
    let start = m.end();
    let bytes = text.as_bytes();
    let end = (start..bytes.len())
        .find(|&i| has_prefix_boundary(bytes, i) && parse_signal_run(text, i).is_some())
        .unwrap_or(text.len());
    js_trim(&text[start..end]).to_owned()
}

fn parse_signal_run(text: &str, start: usize) -> Option<(Vec<&'static str>, usize)> {
    let bytes = text.as_bytes();
    let mut signals = Vec::new();
    let mut cursor = start;
    while cursor < bytes.len() {
        let signal = SIGNAL_TOKENS.iter().find(|t| bytes[cursor..].starts_with(t.as_bytes()))?;
        signals.push(*signal);
        cursor += signal.len();
        if cursor >= bytes.len() || !is_identifier_byte(Some(bytes[cursor])) {
            return Some((signals, cursor));
        }
    }
    (!signals.is_empty()).then_some((signals, cursor))
}

fn has_prefix_boundary(bytes: &[u8], index: usize) -> bool {
    index == 0 || !is_identifier_byte(Some(bytes[index - 1]))
}
