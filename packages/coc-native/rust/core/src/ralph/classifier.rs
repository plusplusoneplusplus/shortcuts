//! Conservative progress stagnation classification (was `portable/progress-classifier.ts`).

use std::sync::LazyLock;

use regress::Regex;

use super::progress::ProgressSection;
use super::text::{js_trim, normalize_newlines};

fn all(patterns: &[&str]) -> Vec<Regex> {
    patterns.iter().map(|p| Regex::new(p).expect("valid classifier pattern")).collect()
}

static MANUAL_ONLY: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    all(&[
        r"\bmanual(?:[-\s]+only)?\s+(?:verification|validation|demo|demos|review|qa|sign[-\s]?off)\b",
        r"\b(?:verification|validation|demo|demos|review|qa|sign[-\s]?off)\s+(?:is|are|remains?|left|needed|pending)?\s*manual(?:[-\s]+only)?\b",
        r"\b(?:user|human|product|stakeholder)[-\s]+(?:verification|validation|review|approval|sign[-\s]?off|demo)\b",
        r"\b(?:requires?|needs?)\s+(?:user|human|manual|external)\s+(?:verification|validation|review|approval|credentials?|access|demo)\b",
        r"\b(?:unavailable|missing|external)\s+(?:credentials?|account|access|environment|service)\b",
        r"\b(?:credentials?|account|access|environment|service)\s+(?:is|are)\s+(?:unavailable|missing|external)\b",
        r"\bno\s+(?:autonomous|automatable)\s+(?:work|tasks?|validation|checks?)\s+(?:remains?|left)\b",
        r"\b(?:final[-\s]?check|final validation)\s+only\b",
        r"\bonly\s+(?:the\s+)?(?:final[-\s]?check|final validation|manual verification|manual validation|manual demo|product review)\s+(?:remains?|left|pending|needed)\b",
    ])
});

static AUTONOMOUS_WORK: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    all(&[
        r"\b(?:implement|fix|add|update|create|modify|refactor|debug|investigate|wire|persist|migrate)\b",
        r"\b(?:failing|broken)\s+(?:test|tests|build|lint|type[-\s]?check)\b",
        r"\b(?:run|rerun)\s+(?:unit\s+)?(?:tests?|build|lint|type[-\s]?check|validation)\b",
        r"\b(?:source|production|test|tests|build|lint|type[-\s]?check|validation|docs|documentation)\s+(?:fix|fixes|work|updates?|coverage)\b",
    ])
});

static NEGATED_AUTONOMOUS_WORK: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    all(&[
        r"\bno\s+(?:autonomous|automatable|implementation|source|production|code|test|validation)\s+(?:work|tasks?|changes?|fixes?|checks?)\s+(?:remains?|left|needed|pending)\b",
        r"\b(?:implementation|source|production|code|tests?|validation|build|lint|type[-\s]?check)\s+(?:is|are)\s+(?:complete|done|finished|covered|passing)\b",
        r"\b(?:nothing|no\s+more)\s+(?:to\s+)?(?:implement|fix|add|update|change|test|validate)\b",
    ])
});

static FINAL_VALIDATION: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    all(&[
        r"\bfinal\s+validation\b",
        r"\bfinal[-\s]?check\b",
        r"\blast\s+(?:verification|validation)\b",
    ])
});

static LABEL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\s*([A-Za-z][A-Za-z -]{0,40}):\s*(.*)$").expect("valid label"));
static WHITESPACE_RUN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\s+").expect("valid whitespace"));
static EMPTY_REMAINING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^(?:none|nothing|n\/a|no remaining work|no work remains|complete|done|all done)[.!]*$",
    )
    .expect("valid empty remaining")
});

/// `continue`, `warn` or `manualVerificationOnly`.
pub fn classify_ralph_progress_stagnation(
    progress: &str,
    recent_sections: Option<&[ProgressSection]>,
) -> &'static str {
    if classify_progress(progress) == "manualVerificationOnly" {
        return "manualVerificationOnly";
    }
    if recent_sections.is_some_and(should_warn_for_repeated_final_validation) {
        return "warn";
    }
    "continue"
}

fn any(patterns: &[Regex], text: &str) -> bool {
    patterns.iter().any(|p| p.find(text).is_some())
}

fn classify_progress(progress: &str) -> &'static str {
    let remaining = extract_remaining_text(progress);
    if remaining.is_empty() {
        return "continue";
    }
    let normalized = normalize_text(&remaining);
    if EMPTY_REMAINING.find(&normalized).is_some() || !any(&MANUAL_ONLY, &normalized) {
        return "continue";
    }
    if has_concrete_autonomous_work(&normalized) {
        "continue"
    } else {
        "manualVerificationOnly"
    }
}

fn extract_remaining_text(progress: &str) -> String {
    let text = normalize_newlines(progress);
    let mut lines: Vec<&str> = Vec::new();
    let mut capturing = false;
    for line in text.split('\n') {
        if let Some(m) = LABEL.find(line) {
            let label = m.group(1).map_or("", |r| &line[r]);
            if js_trim(label).to_lowercase() == "remaining" {
                capturing = true;
                lines.push(m.group(2).map_or("", |r| &line[r]));
                continue;
            }
            if capturing {
                break;
            }
        }
        if capturing {
            lines.push(line);
        }
    }
    js_trim(&lines.join("\n")).to_owned()
}

fn has_concrete_autonomous_work(text: &str) -> bool {
    !any(&NEGATED_AUTONOMOUS_WORK, text) && any(&AUTONOMOUS_WORK, text)
}

fn should_warn_for_repeated_final_validation(sections: &[ProgressSection]) -> bool {
    let next: Vec<&ProgressSection> =
        sections.iter().filter(|s| s.signal == "RALPH_NEXT").collect();
    let recent: Vec<String> = next[next.len().saturating_sub(3)..]
        .iter()
        .map(|s| normalize_text(&extract_remaining_text(&s.body)))
        .filter(|t| !t.is_empty())
        .collect();
    if recent.len() < 2 {
        return false;
    }
    recent.iter().all(|t| any(&FINAL_VALIDATION, t) && !has_concrete_autonomous_work(t))
}

fn normalize_text(text: &str) -> String {
    let lowered = text
        .to_lowercase()
        .replace(['\u{201C}', '\u{201D}'], "\"")
        .replace(['\u{2018}', '\u{2019}'], "'");
    let mut out = String::new();
    let mut last = 0;
    for m in WHITESPACE_RUN.find_iter(&lowered) {
        out.push_str(&lowered[last..m.start()]);
        out.push(' ');
        last = m.end();
    }
    out.push_str(&lowered[last..]);
    js_trim(&out).to_owned()
}
