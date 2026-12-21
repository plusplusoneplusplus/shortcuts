//! Copilot CLI quota and compaction numbers as CoC stores them (layer 5
//! step 8 slice 7c).
//!
//! Ported from `normalizeCopilotAccountQuota` and
//! `mapCopilotCompactContextWindow` (`copilot-sdk-service.ts`). Values use
//! [`Json`] so key order survives.

use crate::transcripts::json::Json;

/// `account.getQuota`'s `{ quotaSnapshots }` with each snapshot's
/// `remainingPercentage` (0-100 from the CLI) as a 0-1 fraction, clamped.
/// Other fields keep their place. A value `Number()` can't read (`NaN`) is
/// `null`, as `JSON.stringify` writes it; a snapshot without the field gains
/// it as `null`.
pub fn normalize_account_quota(raw: &Json) -> Json {
    let snapshots = raw
        .get("quotaSnapshots")
        .and_then(|snapshots| match snapshots {
            Json::Obj(entries) => Some(entries.as_slice()),
            _ => None,
        })
        .unwrap_or(&[]);
    let normalized = snapshots
        .iter()
        .map(|(kind, snapshot)| (kind.clone(), normalize_snapshot(snapshot)))
        .collect();
    Json::Obj(vec![("quotaSnapshots".into(), Json::Obj(normalized))])
}

fn normalize_snapshot(snapshot: &Json) -> Json {
    let mut fields = match snapshot {
        Json::Obj(fields) => fields.clone(),
        _ => Vec::new(),
    };
    let pct =
        js_number(fields.iter().find(|(key, _)| key == "remainingPercentage").map(|(_, v)| v));
    let fraction =
        if pct.is_finite() { Json::Num((pct / 100.0).clamp(0.0, 1.0)) } else { Json::Null };
    match fields.iter_mut().find(|(key, _)| key == "remainingPercentage") {
        Some((_, value)) => *value = fraction,
        None => fields.push(("remainingPercentage".into(), fraction)),
    }
    Json::Obj(fields)
}

/// JavaScript `Number(value)` for the shapes a quota field takes; arrays and
/// objects are `NaN`.
fn js_number(value: Option<&Json>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Json::Null) => 0.0,
        Some(Json::Bool(flag)) => f64::from(u8::from(*flag)),
        Some(Json::Num(number)) => *number,
        Some(Json::Str(text)) => {
            let text = text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
            if text.is_empty() {
                0.0
            } else if text
                .chars()
                .all(|c| c.is_ascii_digit() || matches!(c, '.' | '-' | '+' | 'e' | 'E'))
            {
                text.parse().unwrap_or(f64::NAN)
            } else {
                f64::NAN
            }
        }
        Some(_) => f64::NAN,
    }
}

/// The context fields a compaction reply's `contextWindow` carries, in
/// CoC's order; only finite non-negative numbers count. `None` when there
/// are none (the caller then subtracts instead).
pub fn compact_context_usage(context_window: Option<&Json>) -> Option<Json> {
    let window = context_window.filter(|window| window.is_object())?;
    let fields: Vec<(String, Json)> = [
        "tokenLimit",
        "currentTokens",
        "systemTokens",
        "toolDefinitionsTokens",
        "conversationTokens",
    ]
    .into_iter()
    .filter_map(|key| match window.get(key) {
        Some(Json::Num(n)) if n.is_finite() && *n >= 0.0 => Some((key.to_owned(), Json::Num(*n))),
        _ => None,
    })
    .collect();
    (!fields.is_empty()).then_some(Json::Obj(fields))
}

#[cfg(test)]
mod tests;
