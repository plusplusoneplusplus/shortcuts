//! The analyzer and critic prompts, and their JSON answers turned into
//! accepted and rejected candidates (`dream-analyzer.ts`'s pure half).

use std::collections::HashMap;

use super::candidate::{is_js_space, prefilter_candidate};
use super::{
    field, field_str, integer, js_number, js_string, js_trim, number, object, string, truthy,
    utf16_len, utf16_prefix,
};
use crate::transcripts::json::Json;

pub const DEFAULT_DREAM_CONFIDENCE_THRESHOLD: f64 = 0.85;
pub const DEFAULT_DREAM_MAX_CANDIDATES: f64 = 8.0;

/// `clampConfidenceThreshold`.
pub fn clamp_confidence_threshold(value: Option<&Json>) -> f64 {
    match number(value) {
        Some(n) if n.is_finite() => n.clamp(0.0, 1.0),
        _ => DEFAULT_DREAM_CONFIDENCE_THRESHOLD,
    }
}

/// `clampMaxCandidates`.
pub fn clamp_max_candidates(value: Option<&Json>) -> f64 {
    match number(value) {
        Some(n) if n.is_finite() => n.trunc().max(1.0),
        _ => DEFAULT_DREAM_MAX_CANDIDATES,
    }
}

/// `stripAiCodeFences`: the body of a ```` ```json ```` fence around the whole
/// answer, else the trimmed answer.
pub fn strip_ai_code_fences(raw: &str) -> &str {
    let trimmed = js_trim(raw);
    let Some(body) = trimmed.strip_prefix("```") else {
        return trimmed;
    };
    if !body.ends_with("```") || body.len() < 3 {
        return trimmed;
    }
    let body = body.strip_prefix("json").filter(|rest| rest.len() >= 3).unwrap_or(body);
    let rest = body.trim_start_matches(is_js_space);
    let Some(inner) = rest.strip_suffix("```") else {
        return trimmed;
    };
    js_trim(inner.strip_suffix('\n').unwrap_or(inner))
}

/// `parseAiJsonObject`.
pub fn parse_ai_json_object(raw: &str, label: &str) -> Result<Json, String> {
    match Json::parse(strip_ai_code_fences(raw)) {
        None => Err(format!("AI returned non-JSON {label}: {}", utf16_prefix(raw, 200))),
        Some(value @ Json::Obj(_)) => Ok(value),
        Some(_) => Err(format!("AI {label} response must be a JSON object")),
    }
}

fn truncate_for_prompt(value: &str) -> String {
    const MAX_CHARS: usize = 2_000;
    if utf16_len(value) <= MAX_CHARS {
        return value.to_owned();
    }
    format!("{}\n[truncated]", utf16_prefix(value, MAX_CHARS - 16))
}

fn items(value: Option<&Json>) -> &[Json] {
    value.and_then(Json::as_array).unwrap_or(&[])
}

fn format_source_ranges(ranges: &[Json]) -> String {
    ranges
        .iter()
        .map(|range| {
            let r = Some(range);
            format!(
                "{}:{}-{}",
                js_string(field(r, "processId")),
                js_string(field(r, "startTurnIndex")),
                js_string(field(r, "endTurnIndex"))
            )
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn format_selection(selection: Option<&Json>) -> String {
    items(field(selection, "conversations"))
        .iter()
        .enumerate()
        .map(|(index, conversation)| {
            let c = Some(conversation);
            let title = match field_str(c, "title").map(js_trim).filter(|t| !t.is_empty()) {
                Some(title) => title.to_owned(),
                None if truthy(field(c, "promptPreview")) => js_string(field(c, "promptPreview")),
                None => js_string(field(c, "processId")),
            };
            let turns = items(field(c, "turns"))
                .iter()
                .map(|turn| {
                    let t = Some(turn);
                    format!(
                        "  - turn {} ({}, {}): {}",
                        js_string(field(t, "turnIndex")),
                        js_string(field(t, "role")),
                        js_string(field(t, "timestamp")),
                        truncate_for_prompt(&js_string(field(t, "content")))
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            [
                format!("Conversation {}", index + 1),
                format!("processId: {}", js_string(field(c, "processId"))),
                format!("title: {title}"),
                format!("activityAt: {}", js_string(field(c, "activityAt"))),
                format!(
                    "eligibleSourceRanges: {}",
                    format_source_ranges(items(field(c, "sourceRanges")))
                ),
                "visibleUncoveredTurns:".to_owned(),
                turns,
            ]
            .join("\n")
        })
        .collect::<Vec<_>>()
        .join("\n\n---\n\n")
}

/// `buildDreamAnalysisPrompt({ workspaceId, runId?, selection, policy? })`.
pub fn build_analysis_prompt(options: &Json) -> String {
    let o = Some(options);
    let selection = field(o, "selection");
    let policy = field(o, "policy");
    let mut lines = vec![format!("Workspace ID: {}", js_string(field(o, "workspaceId")))];
    if truthy(field(o, "runId")) {
        lines.push(format!("Dream run ID: {}", js_string(field(o, "runId"))));
    }
    lines.push(format!(
        "Minimum confidence for candidates: {}",
        js_number(clamp_confidence_threshold(field(policy, "confidenceThreshold")))
    ));
    lines.push(format!(
        "Maximum candidates to return: {}",
        js_number(clamp_max_candidates(field(policy, "maxCandidates")))
    ));
    lines.push(format!(
        "Scanned completed processes: {}",
        js_string(field(selection, "scannedProcessCount"))
    ));
    lines.push(format!(
        "Skipped selection counts: {}",
        field(selection, "skipped").map_or_else(|| "undefined".to_owned(), Json::stringify)
    ));
    lines.push(String::new());
    lines.push("Eligible source conversations:".to_owned());
    lines.push(format_selection(selection));
    lines.join("\n")
}

fn format_related_records(records: &[Json]) -> String {
    if records.is_empty() {
        return "None provided.".to_owned();
    }
    records
        .iter()
        .enumerate()
        .map(|(index, record)| {
            let r = Some(record);
            let mut fields = vec![
                format!("Record {}", index + 1),
                format!("kind: {}", js_string(field(r, "kind"))),
                format!("id: {}", js_string(field(r, "id"))),
            ];
            for key in ["status", "title", "dedupFingerprint"] {
                if truthy(field(r, key)) {
                    fields.push(format!("{key}: {}", js_string(field(r, key))));
                }
            }
            fields.push(format!("summary: {}", js_string(field(r, "summary"))));
            if truthy(field(r, "recommendation")) {
                fields.push(format!("recommendation: {}", js_string(field(r, "recommendation"))));
            }
            fields.join("\n")
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// `buildDreamCriticPrompt({ candidates, existingCards?, relatedRecords? })`.
pub fn build_critic_prompt(options: &Json) -> String {
    let o = Some(options);
    let mut records: Vec<Json> = items(field(o, "existingCards"))
        .iter()
        .map(|card| {
            let c = Some(card);
            let copy = |key: &str| field(c, key).cloned();
            let mut entries = vec![("kind", string("dream-card"))];
            for (to, from) in [
                ("id", "id"),
                ("status", "status"),
                ("title", "observedPattern"),
                ("summary", "whyItMatters"),
                ("recommendation", "recommendation"),
                ("dedupFingerprint", "dedupFingerprint"),
            ] {
                if let Some(value) = copy(from) {
                    entries.push((to, value));
                }
            }
            object(entries)
        })
        .collect();
    records.extend(items(field(o, "relatedRecords")).iter().cloned());
    let candidate_block = items(field(o, "candidates"))
        .iter()
        .map(|entry| {
            let c = field(Some(entry), "candidate");
            let line = |key: &str| format!("{key}: {}", js_string(field(c, key)));
            [
                format!("Candidate index: {}", js_string(field(Some(entry), "originalIndex"))),
                line("category"),
                line("dedupFingerprint"),
                format!("sourceRanges: {}", format_source_ranges(items(field(c, "sourceRanges")))),
                line("observedPattern"),
                line("whyItMatters"),
                line("recommendation"),
                line("expectedImpact"),
                line("confidence"),
                line("notAlreadyCoveredRationale"),
            ]
            .join("\n")
        })
        .collect::<Vec<_>>()
        .join("\n\n---\n\n");
    [
        "Candidate dream cards to validate:".to_owned(),
        candidate_block,
        String::new(),
        "Existing dream cards, active work items, and skill-hardening records to deduplicate against:"
            .to_owned(),
        format_related_records(&records),
    ]
    .join("\n")
}

fn rejection(stage: &str, index: usize, reason: String, fingerprint: Option<&Json>) -> Json {
    let mut entries = vec![
        ("stage", string(stage)),
        ("candidateIndex", Json::Num(index as f64)),
        ("reason", Json::Str(reason)),
    ];
    if let Some(fingerprint) = fingerprint {
        entries.push(("dedupFingerprint", fingerprint.clone()));
    }
    object(entries)
}

fn range_contained(range: &Json, allowed: &Json) -> bool {
    let n = |v: &Json, k: &str| number(v.get(k)).unwrap_or(f64::NAN);
    field_str(Some(range), "processId") == field_str(Some(allowed), "processId")
        && n(range, "startTurnIndex") >= n(allowed, "startTurnIndex")
        && n(range, "endTurnIndex") <= n(allowed, "endTurnIndex")
}

/// `normalizeDreamAnalysisCandidates(raw, { workspaceId, runId?,
/// allowedSourceRanges, confidenceThreshold?, maxCandidates? })`:
/// `{ candidates, rejected, rawCandidateCount }`.
pub fn normalize_analysis_candidates(raw: &str, options: &Json) -> Result<Json, String> {
    let obj = parse_ai_json_object(raw, "Dream analysis response")?;
    let Some(Json::Arr(raw_candidates)) = obj.get("candidates") else {
        return Err("AI Dream analysis response must include a candidates array".to_owned());
    };
    let o = Some(options);
    let threshold = clamp_confidence_threshold(field(o, "confidenceThreshold"));
    let max_candidates = clamp_max_candidates(field(o, "maxCandidates"));
    let allowed = items(field(o, "allowedSourceRanges"));
    let mut candidates = Vec::new();
    let mut rejected = Vec::new();

    for (index, raw_candidate) in raw_candidates.iter().enumerate() {
        if !raw_candidate.is_object() {
            rejected.push(rejection(
                "prefilter",
                index,
                "candidate must be an object".into(),
                None,
            ));
            continue;
        }
        let mut entries =
            vec![("workspaceId", field(o, "workspaceId").cloned().unwrap_or(Json::Null))];
        if truthy(field(o, "runId")) {
            entries.push(("runId", field(o, "runId").cloned().unwrap_or(Json::Null)));
        }
        for key in [
            "category",
            "sourceRanges",
            "observedPattern",
            "whyItMatters",
            "recommendation",
            "expectedImpact",
            "confidence",
            "dedupFingerprint",
            "notAlreadyCoveredRationale",
        ] {
            if let Some(value) = raw_candidate.get(key) {
                entries.push((key, value.clone()));
            }
        }
        let candidate = match prefilter_candidate(&object(entries)) {
            Ok(candidate) => candidate,
            Err(reasons) => {
                rejected.push(rejection("prefilter", index, reasons.join("; "), None));
                continue;
            }
        };
        let fingerprint = candidate.get("dedupFingerprint");
        let confidence = number(candidate.get("confidence")).unwrap_or(f64::NAN);
        if confidence < threshold {
            rejected.push(rejection(
                "prefilter",
                index,
                format!(
                    "confidence {} is below threshold {}",
                    js_number(confidence),
                    js_number(threshold)
                ),
                fingerprint,
            ));
            continue;
        }
        let invalid = items(candidate.get("sourceRanges"))
            .iter()
            .find(|range| !allowed.iter().any(|a| range_contained(range, a)));
        if let Some(range) = invalid {
            let reason = format!(
                "source range {} was not in the eligible source selection",
                format_source_ranges(std::slice::from_ref(range))
            );
            rejected.push(rejection("prefilter", index, reason, fingerprint));
            continue;
        }
        if candidates.len() as f64 >= max_candidates {
            rejected.push(rejection(
                "prefilter",
                index,
                format!("candidate limit {} already reached", js_number(max_candidates)),
                fingerprint,
            ));
            continue;
        }
        candidates.push(object(vec![
            ("candidate", candidate),
            ("originalIndex", Json::Num(index as f64)),
        ]));
    }

    Ok(object(vec![
        ("candidates", Json::Arr(candidates)),
        ("rejected", Json::Arr(rejected)),
        ("rawCandidateCount", Json::Num(raw_candidates.len() as f64)),
    ]))
}

/// `parseDreamCriticResponse`.
pub fn parse_critic_response(raw: &str) -> Result<Vec<Json>, String> {
    let obj = parse_ai_json_object(raw, "Dream critic response")?;
    let Some(Json::Arr(decisions)) = obj.get("decisions") else {
        return Err("AI Dream critic response must include a decisions array".to_owned());
    };
    decisions
        .iter()
        .enumerate()
        .map(|(index, decision)| {
            if !decision.is_object() {
                return Err(format!("critic decisions[{index}] must be an object"));
            }
            let d = Some(decision);
            let Some(candidate_index) = integer(field(d, "candidateIndex")).filter(|i| *i >= 0.0)
            else {
                return Err(format!(
                    "critic decisions[{index}].candidateIndex must be a non-negative integer"
                ));
            };
            let verdict = match field_str(d, "verdict") {
                Some(v @ ("accept" | "reject" | "duplicate")) => v,
                _ => {
                    return Err(format!(
                        "critic decisions[{index}].verdict must be accept, reject, or duplicate"
                    ))
                }
            };
            let rationale = field_str(d, "rationale").map(js_trim).unwrap_or("");
            if rationale.is_empty() {
                return Err(format!("critic decisions[{index}].rationale is required"));
            }
            let trimmed = |key: &str| field_str(d, key).map(js_trim).filter(|t| !t.is_empty());
            let dedup_rationale = trimmed("dedupRationale");
            let duplicate_of = trimmed("duplicateOfCardId");
            if verdict == "duplicate" && dedup_rationale.is_none() {
                return Err(format!(
                    "critic decisions[{index}].dedupRationale is required for duplicate verdicts"
                ));
            }
            let mut entries = vec![
                ("candidateIndex", Json::Num(candidate_index)),
                ("verdict", string(verdict)),
                ("rationale", string(rationale)),
            ];
            if let Some(text) = dedup_rationale {
                entries.push(("dedupRationale", string(text)));
            }
            if let Some(text) = duplicate_of {
                entries.push(("duplicateOfCardId", string(text)));
            }
            Ok(object(entries))
        })
        .collect()
}

/// `applyCriticDecisions`: `{ accepted, rejected }`.
pub fn apply_critic_decisions(candidates: &[Json], decisions: &[Json]) -> Json {
    let mut by_index: HashMap<u64, &Json> = HashMap::new();
    for decision in decisions {
        if let Some(index) = number(decision.get("candidateIndex")) {
            by_index.insert(index.to_bits(), decision);
        }
    }
    let mut accepted = Vec::new();
    let mut rejected = Vec::new();
    for candidate in candidates {
        let original_index = number(candidate.get("originalIndex")).unwrap_or(f64::NAN);
        let fingerprint = field(candidate.get("candidate"), "dedupFingerprint");
        let Some(decision) = by_index.get(&(original_index + 0.0).to_bits()) else {
            let mut entries = vec![
                ("stage", string("critic")),
                ("candidateIndex", Json::Num(original_index)),
                ("reason", string("critic omitted a decision for this candidate")),
            ];
            entries.push(("dedupFingerprint", fingerprint.cloned().unwrap_or(Json::Null)));
            rejected.push(object(entries));
            continue;
        };
        let d = Some(*decision);
        let rationale = field(d, "rationale").cloned().unwrap_or(Json::Null);
        let dedup_rationale = field(d, "dedupRationale").filter(|v| truthy(Some(v))).cloned();
        if field_str(d, "verdict") == Some("accept") {
            let mut inner = candidate.get("candidate").cloned().unwrap_or(Json::Null);
            super::set(&mut inner, "criticRationale", rationale.clone());
            if let Some(text) = &dedup_rationale {
                super::set(&mut inner, "dedupRationale", text.clone());
            }
            let mut next = candidate.clone();
            super::set(&mut next, "candidate", inner);
            super::set(&mut next, "criticRationale", rationale);
            if let Some(text) = dedup_rationale {
                super::set(&mut next, "dedupRationale", text);
            }
            accepted.push(next);
            continue;
        }
        let mut entries = vec![
            ("stage", string("critic")),
            ("candidateIndex", Json::Num(original_index)),
            ("reason", rationale),
            ("dedupFingerprint", fingerprint.cloned().unwrap_or(Json::Null)),
        ];
        if let Some(duplicate_of) = field(d, "duplicateOfCardId").filter(|v| truthy(Some(v))) {
            entries.push(("duplicateOfCardId", duplicate_of.clone()));
        }
        rejected.push(object(entries));
    }
    object(vec![("accepted", Json::Arr(accepted)), ("rejected", Json::Arr(rejected))])
}

/// `parseDreamCriticResponse` then `applyCriticDecisions`.
pub fn apply_critic_response(candidates: &[Json], raw: &str) -> Result<Json, String> {
    let decisions = parse_critic_response(raw)?;
    Ok(apply_critic_decisions(candidates, &decisions))
}
