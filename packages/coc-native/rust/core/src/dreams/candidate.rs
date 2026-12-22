//! The deterministic candidate prefilter (`prefilterDreamCandidate`), source
//! range validation and the dedup fingerprint.

use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;

use super::{field, field_str, integer, js_trim, number, object, string, utf16_len};
use crate::transcripts::json::Json;

pub const DREAM_CARD_CATEGORIES: [&str; 3] =
    ["skill-or-prompt-improvement", "user-workflow-suggestion", "product-improvement"];

pub const DREAM_CARD_STATUSES: [&str; 6] =
    ["candidate", "visible", "approved", "dismissed", "converted", "superseded"];

pub const DREAM_REVIEW_VISIBLE_STATUSES: [&str; 1] = ["visible"];

const REQUIRED_TEXT_MIN_LENGTH: usize = 8;
const FINGERPRINT_MAX_LENGTH: usize = 200;

pub fn is_dream_category(value: Option<&Json>) -> bool {
    value.and_then(Json::as_str).is_some_and(|v| DREAM_CARD_CATEGORIES.contains(&v))
}

pub fn is_dream_status(value: &str) -> bool {
    DREAM_CARD_STATUSES.contains(&value)
}

/// JavaScript `\s`.
pub(crate) fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n'
            | '\u{0B}'
            | '\u{0C}'
            | '\r'
            | ' '
            | '\u{A0}'
            | '\u{1680}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    ) || ('\u{2000}'..='\u{200A}').contains(&c)
}

/// `normalizeSourceRanges`: valid ranges as `{ processId, startTurnIndex,
/// endTurnIndex }`, with a reason pushed for each invalid one.
pub fn normalize_source_ranges(
    value: Option<&Json>,
    reasons: &mut Vec<String>,
    label: &str,
    allow_empty: bool,
) -> Vec<Json> {
    let items = match value {
        Some(Json::Arr(items)) if !items.is_empty() => items,
        Some(Json::Arr(_)) if allow_empty => return Vec::new(),
        _ => {
            reasons.push(format!("{label} must include at least one source reference"));
            return Vec::new();
        }
    };
    let mut ranges = Vec::new();
    for (index, raw) in items.iter().enumerate() {
        if !raw.is_object() {
            reasons.push(format!("{label}[{index}] must be an object"));
            continue;
        }
        let process_id = raw.get("processId").and_then(Json::as_str).map(js_trim).unwrap_or("");
        let start = integer(raw.get("startTurnIndex"));
        let end = integer(raw.get("endTurnIndex"));
        if process_id.is_empty() {
            reasons.push(format!("{label}[{index}].processId is required"));
        }
        if !start.is_some_and(|s| s >= 0.0) {
            reasons.push(format!("{label}[{index}].startTurnIndex must be a non-negative integer"));
        }
        if !end.is_some_and(|e| e >= 0.0) {
            reasons.push(format!("{label}[{index}].endTurnIndex must be a non-negative integer"));
        }
        if let (Some(s), Some(e)) = (start, end) {
            if s > e {
                reasons.push(format!("{label}[{index}].startTurnIndex must be <= endTurnIndex"));
            }
            if !process_id.is_empty() && s >= 0.0 && e >= 0.0 && s <= e {
                ranges.push(object(vec![
                    ("processId", string(process_id)),
                    ("startTurnIndex", Json::Num(s)),
                    ("endTurnIndex", Json::Num(e)),
                ]));
            }
        }
    }
    ranges
}

fn normalize_fingerprint_text(value: &str) -> String {
    let decomposed: String =
        value.to_lowercase().nfkd().filter(|c| !('\u{0300}'..='\u{036F}').contains(c)).collect();
    decomposed
        .split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit()))
        .filter(|token| !token.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// `buildDreamDedupFingerprint`: `dream:<category>:<32 hex of sha256>` over
/// the category and the normalized pattern and recommendation.
pub fn build_dedup_fingerprint(
    category: &str,
    observed_pattern: &str,
    recommendation: &str,
) -> String {
    let signal = [
        category.to_owned(),
        normalize_fingerprint_text(observed_pattern),
        normalize_fingerprint_text(recommendation),
    ]
    .join("\n");
    let digest = Sha256::digest(signal.as_bytes());
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    format!("dream:{category}:{}", &hex[..32])
}

/// `normalizeProvidedFingerprint`: trimmed, lower-cased, white space runs as
/// `-`; `None` for an absent or empty one.
pub fn normalize_provided_fingerprint(
    value: Option<&Json>,
    reasons: &mut Vec<String>,
) -> Option<String> {
    let text = match value {
        None | Some(Json::Null) => return None,
        Some(Json::Str(s)) if s.is_empty() => return None,
        Some(Json::Str(s)) => s,
        Some(_) => {
            reasons.push("dedupFingerprint must be a string".into());
            return None;
        }
    };
    let lower = js_trim(text).to_lowercase();
    let mut normalized = String::with_capacity(lower.len());
    let mut in_space = false;
    for c in lower.chars() {
        if is_js_space(c) {
            if !in_space {
                normalized.push('-');
            }
            in_space = true;
        } else {
            normalized.push(c);
            in_space = false;
        }
    }
    if normalized.is_empty() {
        return None;
    }
    if utf16_len(&normalized) > FINGERPRINT_MAX_LENGTH {
        reasons
            .push(format!("dedupFingerprint must be {FINGERPRINT_MAX_LENGTH} characters or fewer"));
        return None;
    }
    Some(normalized)
}

fn required_text(value: Option<&Json>, label: &str, reasons: &mut Vec<String>) -> String {
    let Some(text) = value.and_then(Json::as_str) else {
        reasons.push(format!("{label} is required"));
        return String::new();
    };
    let trimmed = js_trim(text);
    if utf16_len(trimmed) < REQUIRED_TEXT_MIN_LENGTH {
        reasons.push(format!("{label} must contain actionable detail"));
    }
    trimmed.to_owned()
}

fn optional_text(value: Option<&Json>, label: &str, reasons: &mut Vec<String>) -> Option<String> {
    match value {
        None => None,
        Some(Json::Str(text)) => Some(js_trim(text)).filter(|t| !t.is_empty()).map(str::to_owned),
        Some(_) => {
            reasons.push(format!("{label} must be a string"));
            None
        }
    }
}

/// `prefilterDreamCandidate`: the normalized candidate, or every reason it
/// was rejected.
pub fn prefilter_candidate(input: &Json) -> Result<Json, Vec<String>> {
    let raw = Some(input);
    let mut reasons = Vec::new();
    let workspace_id = field_str(raw, "workspaceId").map(js_trim).unwrap_or("");
    if workspace_id.is_empty() {
        reasons.push("workspaceId is required".into());
    }
    let category = field(raw, "category");
    if !is_dream_category(category) {
        reasons.push(format!("category must be one of: {}", DREAM_CARD_CATEGORIES.join(", ")));
    }
    let source_ranges =
        normalize_source_ranges(field(raw, "sourceRanges"), &mut reasons, "sourceRanges", false);
    let observed_pattern =
        required_text(field(raw, "observedPattern"), "observedPattern", &mut reasons);
    let why_it_matters = required_text(field(raw, "whyItMatters"), "whyItMatters", &mut reasons);
    let recommendation =
        required_text(field(raw, "recommendation"), "recommendation", &mut reasons);
    let expected_impact =
        required_text(field(raw, "expectedImpact"), "expectedImpact", &mut reasons);
    let not_covered = required_text(
        field(raw, "notAlreadyCoveredRationale"),
        "notAlreadyCoveredRationale",
        &mut reasons,
    );
    let critic_rationale =
        optional_text(field(raw, "criticRationale"), "criticRationale", &mut reasons);
    let dedup_rationale =
        optional_text(field(raw, "dedupRationale"), "dedupRationale", &mut reasons);
    let confidence = number(field(raw, "confidence"));
    if !confidence.is_some_and(|c| c.is_finite() && (0.0..=1.0).contains(&c)) {
        reasons.push("confidence must be a number between 0 and 1".into());
    }
    let provided = normalize_provided_fingerprint(field(raw, "dedupFingerprint"), &mut reasons);
    if !reasons.is_empty() {
        return Err(reasons);
    }
    let (Some(category), Some(confidence)) = (category.and_then(Json::as_str), confidence) else {
        return Err(reasons);
    };

    let mut entries = vec![("workspaceId", string(workspace_id))];
    if let Some(run_id) = field_str(raw, "runId").map(js_trim).filter(|r| !r.is_empty()) {
        entries.push(("runId", string(run_id)));
    }
    let fingerprint = provided
        .unwrap_or_else(|| build_dedup_fingerprint(category, &observed_pattern, &recommendation));
    entries.extend([
        ("category", string(category)),
        ("sourceRanges", Json::Arr(source_ranges)),
        ("observedPattern", Json::Str(observed_pattern)),
        ("whyItMatters", Json::Str(why_it_matters)),
        ("recommendation", Json::Str(recommendation)),
        ("expectedImpact", Json::Str(expected_impact)),
        ("confidence", Json::Num(confidence)),
        ("dedupFingerprint", Json::Str(fingerprint)),
        ("notAlreadyCoveredRationale", Json::Str(not_covered)),
    ]);
    if let Some(text) = critic_rationale {
        entries.push(("criticRationale", Json::Str(text)));
    }
    if let Some(text) = dedup_rationale {
        entries.push(("dedupRationale", Json::Str(text)));
    }
    Ok(object(entries))
}

/// The message of `DreamCandidatePrefilterError`.
pub fn prefilter_error_message(reasons: &[String]) -> String {
    format!("Dream candidate rejected: {}", reasons.join("; "))
}
