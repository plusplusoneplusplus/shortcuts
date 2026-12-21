//! Matching a model name to a price row: `GPT 5.2 Codex 20260115`,
//! `claude-sonnet-4-5-20250929` and `claude-opus-5-xhigh` all find their row.

use std::sync::OnceLock;

use regex::Regex;

struct Patterns {
    brackets: Regex,
    separators: Regex,
    claude_version: Regex,
    gpt_version: Regex,
    /// Tried in order; the first that matches is stripped.
    non_pricing_suffixes: [Regex; 4],
}

fn patterns() -> &'static Patterns {
    static PATTERNS: OnceLock<Patterns> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        let re = |pattern: &str| Regex::new(pattern).expect("valid pattern");
        Patterns {
            brackets: re(r"\[[^\]]*\]"),
            separators: re(r"[^a-z0-9.]+"),
            claude_version: re(r"^claude-(sonnet|opus|haiku|fable)-([0-9]+)-([0-9]+)(.*)$"),
            gpt_version: re(r"^gpt-([0-9]+)-([0-9]+)(.*)$"),
            non_pricing_suffixes: [
                re(r"-(?:low|medium|high|xhigh)$"),
                re(r"-latest$"),
                re(r"-20[0-9]{2}-[0-9]{2}-[0-9]{2}$"),
                re(r"-20[0-9]{6}$"),
            ],
        }
    })
}

fn normalize_syntax(model_id: &str) -> String {
    let p = patterns();
    let lowered = model_id.trim().to_lowercase();
    let without_brackets = p.brackets.replace_all(&lowered, "");
    let dashed = p.separators.replace_all(&without_brackets, "-");
    dashed.trim_matches('-').to_owned()
}

fn add_candidate(candidates: &mut Vec<String>, candidate: &str) {
    let trimmed = candidate.trim_matches('-');
    if !trimmed.is_empty() && !candidates.iter().any(|c| c == trimmed) {
        candidates.push(trimmed.to_owned());
    }
}

fn add_dotted_version_candidates(candidates: &mut Vec<String>, candidate: &str) {
    let p = patterns();
    if let Some(c) = p.claude_version.captures(candidate) {
        add_candidate(candidates, &format!("claude-{}-{}.{}{}", &c[1], &c[2], &c[3], &c[4]));
    }
    if let Some(c) = p.gpt_version.captures(candidate) {
        add_candidate(candidates, &format!("gpt-{}.{}{}", &c[1], &c[2], &c[3]));
    }
}

fn without_one_non_pricing_suffix(model_id: &str) -> Option<String> {
    patterns()
        .non_pricing_suffixes
        .iter()
        .find(|pattern| pattern.is_match(model_id))
        .map(|pattern| pattern.replace(model_id, "").into_owned())
}

fn lookup_candidates(model_id: &str) -> Vec<String> {
    let mut candidates = Vec::new();
    let mut current = normalize_syntax(model_id);
    while !current.is_empty() {
        add_candidate(&mut candidates, &current);
        add_dotted_version_candidates(&mut candidates, &current);
        match without_one_non_pricing_suffix(&current) {
            Some(stripped) if stripped != current => current = stripped,
            _ => break,
        }
    }
    candidates
}

/// The price-table id for a model name: the first lookup candidate that has
/// a price, else the plainly normalized name (`""` for a blank one).
pub fn normalize_copilot_model_id(model_id: &str) -> String {
    let candidates = lookup_candidates(model_id);
    candidates
        .iter()
        .find(|candidate| super::pricing::is_priced(candidate))
        .or_else(|| candidates.first())
        .cloned()
        .unwrap_or_default()
}
