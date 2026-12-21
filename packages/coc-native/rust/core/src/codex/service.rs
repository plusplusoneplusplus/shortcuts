//! The Codex service's pure rules: which model id reaches Codex, the model
//! catalog `codex debug models` prints as CoC's `IModelInfo` list, and the
//! `account/rateLimits/read` answer as quota snapshots.
//!
//! Ported from `CodexSDKService.normalizeCodexModel`, `loadModelCatalog` /
//! `mapCatalogModel` / `normalizeReasoningLevels` and
//! `mapCodexRateLimitsToQuota` / `addCodexWindowSnapshot`
//! (`codex-sdk-service.ts`). Values use [`Json`] so key order and number
//! printing stay `JSON.stringify`'s.

use crate::providers::util::iso_from_millis;
use crate::transcripts::json::Json;

/// Low to high, as `@openai/codex-sdk`'s `ModelReasoningEffort`. The catalog
/// lists levels in any order; this sorts them and drops unknown ones.
pub const REASONING_LEVEL_ORDER: [&str; 8] =
    ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

/// The model id to send Codex, or `None` for Codex's own default: no model,
/// the `codex-default` / `provider-default` placeholders, and Claude or
/// Gemini ids (CoC's per-repo defaults are shared with Copilot, and
/// ChatGPT-backed Codex accounts reject them before the turn starts).
pub fn normalize_model(model: Option<&str>) -> Option<String> {
    let model = model.filter(|model| !model.is_empty())?;
    let lower = model.to_lowercase();
    if lower == "codex-default" || lower == "provider-default" {
        return None;
    }
    if lower.starts_with("claude") || lower.starts_with("gemini") {
        return None;
    }
    Some(model.to_owned())
}

/// `codex debug models` output as `IModelInfo[]`. `None` when it is not
/// JSON (TypeScript's `JSON.parse` threw). No `models` array is an empty
/// list; a list with nothing CoC can show is the one `codex-default` entry.
pub fn catalog_models(stdout: &str) -> Option<Json> {
    let parsed = Json::parse(stdout)?;
    let Some(models) = parsed.get("models").and_then(Json::as_array) else {
        return Some(Json::Arr(Vec::new()));
    };
    let mapped: Vec<Json> = models.iter().filter_map(catalog_model).collect();
    if !mapped.is_empty() {
        return Some(Json::Arr(mapped));
    }
    Some(Json::Arr(vec![Json::Obj(vec![
        ("id".into(), Json::Str("codex-default".into())),
        ("name".into(), Json::Str("Codex Provider Default".into())),
    ])]))
}

fn catalog_model(model: &Json) -> Option<Json> {
    let slug = model.get("slug").and_then(Json::as_str).filter(|slug| !slug.is_empty())?;
    if model.get("visibility").and_then(Json::as_str) != Some("list") {
        return None;
    }
    let efforts = reasoning_levels(model.get("supported_reasoning_levels"));
    let default_effort = model
        .get("default_reasoning_level")
        .and_then(Json::as_str)
        .filter(|level| efforts.iter().any(|effort| effort == level));
    let name = model
        .get("display_name")
        .and_then(Json::as_str)
        .filter(|name| !name.is_empty())
        .unwrap_or(slug);
    let effort_list =
        || Json::Arr(efforts.iter().map(|effort| Json::Str(effort.clone())).collect());
    let mut fields = vec![
        ("id".to_owned(), Json::Str(slug.into())),
        ("name".to_owned(), Json::Str(name.into())),
        (
            "capabilities".to_owned(),
            Json::Obj(vec![
                (
                    "supports".into(),
                    Json::Obj(vec![
                        ("vision".into(), Json::Bool(false)),
                        ("reasoningEffort".into(), Json::Bool(!efforts.is_empty())),
                        ("reasoning_effort".into(), effort_list()),
                    ]),
                ),
                (
                    "limits".into(),
                    Json::Obj(vec![("max_context_window_tokens".into(), Json::Num(0.0))]),
                ),
            ]),
        ),
        ("supportedReasoningEfforts".to_owned(), effort_list()),
    ];
    if let Some(effort) = default_effort {
        fields.push(("defaultReasoningEffort".to_owned(), Json::Str(effort.into())));
    }
    Some(Json::Obj(fields))
}

fn reasoning_levels(value: Option<&Json>) -> Vec<String> {
    let Some(levels) = value.and_then(Json::as_array) else {
        return Vec::new();
    };
    let named: Vec<&str> = levels
        .iter()
        .filter_map(|level| level.get("effort").and_then(Json::as_str))
        .filter(|effort| !effort.is_empty())
        .collect();
    REASONING_LEVEL_ORDER
        .iter()
        .filter(|effort| named.contains(effort))
        .map(|effort| (*effort).to_owned())
        .collect()
}

/// An `account/rateLimits/read` result as `IAccountQuotaResult`
/// (`{ quotaSnapshots }`). Each limit's `primary` window is `five_hour` and
/// its `secondary` window `seven_day`, prefixed with the limit id when the
/// result breaks usage out over several limits. A window without a finite
/// `usedPercent` is skipped.
pub fn rate_limits_quota(result: &Json) -> Json {
    let by_id = result.get("rateLimitsByLimitId").filter(|value| is_truthy(value));
    let entries: Vec<(String, &Json)> = match by_id {
        Some(Json::Obj(entries)) => entries.iter().map(|(id, entry)| (id.clone(), entry)).collect(),
        Some(_) => Vec::new(),
        None => match result.get("rateLimits") {
            Some(entry) if entry.is_object() => {
                let id = entry
                    .get("limitId")
                    .and_then(Json::as_str)
                    .filter(|id| !id.is_empty())
                    .unwrap_or("codex");
                vec![(id.to_owned(), entry)]
            }
            _ => Vec::new(),
        },
    };
    let prefixed = entries.len() > 1;
    let mut snapshots: Vec<(String, Json)> = Vec::new();
    for (id, entry) in entries {
        let prefix = if prefixed { format!("{id}_") } else { String::new() };
        for (window, key) in [("primary", "five_hour"), ("secondary", "seven_day")] {
            if let Some(snapshot) = window_snapshot(entry, entry.get(window)) {
                let key = format!("{prefix}{key}");
                match snapshots.iter_mut().find(|(existing, _)| *existing == key) {
                    Some(slot) => slot.1 = snapshot,
                    None => snapshots.push((key, snapshot)),
                }
            }
        }
    }
    Json::Obj(vec![("quotaSnapshots".into(), Json::Obj(snapshots))])
}

fn window_snapshot(entry: &Json, window: Option<&Json>) -> Option<Json> {
    let window = window.filter(|window| window.is_object())?;
    let Some(Json::Num(used)) = window.get("usedPercent") else {
        return None;
    };
    if !used.is_finite() {
        return None;
    }
    let remaining = ((100.0 - used) / 100.0).clamp(0.0, 1.0);
    let credits = entry.get("credits");
    let credit = |key: &str| {
        credits
            .and_then(|credits| credits.get(key))
            .filter(|value| !matches!(value, Json::Null))
            .cloned()
            .unwrap_or(Json::Bool(false))
    };
    let mut fields = vec![
        ("isUnlimitedEntitlement".to_owned(), credit("unlimited")),
        ("entitlementRequests".to_owned(), Json::Num(100.0)),
        ("usedRequests".to_owned(), Json::Num(*used)),
        ("remainingPercentage".to_owned(), Json::Num(remaining)),
        ("usageAllowedWithExhaustedQuota".to_owned(), credit("hasCredits")),
        ("overage".to_owned(), Json::Num(0.0)),
    ];
    if let Some(Json::Num(resets_at)) = window.get("resetsAt") {
        let millis = resets_at * 1000.0;
        // A date `toISOString` (or jiff, years -9999..=9999) can't write is
        // left out.
        let in_range = millis.is_finite()
            && millis.abs() <= 8.64e15
            && jiff::Timestamp::from_millisecond(millis.trunc() as i64).is_ok();
        if *resets_at != 0.0 && in_range {
            fields
                .push(("resetDate".to_owned(), Json::Str(iso_from_millis(millis.trunc() as i64))));
        }
    }
    Some(Json::Obj(fields))
}

fn is_truthy(value: &Json) -> bool {
    match value {
        Json::Null => false,
        Json::Bool(flag) => *flag,
        Json::Num(number) => *number != 0.0 && !number.is_nan(),
        Json::Str(text) => !text.is_empty(),
        Json::Arr(_) | Json::Obj(_) => true,
    }
}

#[cfg(test)]
mod tests;
