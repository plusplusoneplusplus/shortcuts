//! Chat auto-compact decisions (was the logic of coc's
//! `server/processes/auto-compact.ts`).
//!
//! State lives at `metadata.autoCompact`. These functions validate settings,
//! map an enabled threshold to provider-native options, and plan every state
//! change: saving and resuming settings, the post-response check, settling an
//! automatic attempt and the orchestrator default. Each plan returns the whole
//! next `metadata` (the old metadata with `autoCompact` replaced, keeping key
//! order the way `{ ...metadata, autoCompact }` did); the caller holds the
//! process admission lock, reads the process and writes what is returned.

use crate::canvas::js;
use crate::transcripts::json::Json;

/// Automatic attempts that fail in a row before auto-compact pauses.
pub const AUTO_COMPACT_MAX_CONSECUTIVE_FAILURES: f64 = 2.0;
pub const UNSUPPORTED_STATE_ERROR: &str =
    "Unsupported auto-compact settings. Explicitly configure enabled and thresholdTokens with PUT before resuming.";
const MIN_NATIVE_FRACTION: f64 = 0.1;
const MAX_NATIVE_FRACTION: f64 = 0.9;

fn obj(entries: Vec<(&str, Json)>) -> Json {
    Json::Obj(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

fn is_safe_integer(n: f64) -> bool {
    n.is_finite() && n.trunc() == n && n.abs() <= 9_007_199_254_740_991.0
}

/// Validated settings: `enabled` and `thresholdTokens`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AutoCompactSettings {
    pub enabled: bool,
    pub threshold_tokens: f64,
}

/// Validate a settings body; the error message when invalid.
pub fn parse_auto_compact_settings(
    body: Option<&Json>,
) -> Result<AutoCompactSettings, &'static str> {
    let Some(value @ Json::Obj(_)) = body else {
        return Err("auto-compact settings must be an object");
    };
    let Some(Json::Bool(enabled)) = value.get("enabled") else {
        return Err("enabled must be a boolean");
    };
    if value.get("thresholdPercent").is_some() {
        return Err("thresholdPercent is unsupported; explicitly configure thresholdTokens");
    }
    match value.get("thresholdTokens") {
        Some(Json::Num(tokens)) if is_safe_integer(*tokens) && *tokens > 0.0 => {
            Ok(AutoCompactSettings { enabled: *enabled, threshold_tokens: *tokens })
        }
        _ => Err("thresholdTokens must be a finite positive safe integer"),
    }
}

/// `{ enabled, thresholdTokens }` as the TypeScript returned it.
pub fn settings_json(settings: AutoCompactSettings) -> Json {
    obj(vec![
        ("enabled", Json::Bool(settings.enabled)),
        ("thresholdTokens", Json::Num(settings.threshold_tokens)),
    ])
}

/// `metadata.autoCompact` when it is a valid state.
pub fn read_auto_compact(metadata: Option<&Json>) -> Option<&Json> {
    let value = metadata?.get("autoCompact")?;
    parse_auto_compact_settings(Some(value)).ok().map(|_| value)
}

fn threshold(state: &Json) -> f64 {
    match state.get("thresholdTokens") {
        Some(Json::Num(n)) => *n,
        _ => f64::NAN,
    }
}

fn enabled(state: &Json) -> bool {
    matches!(state.get("enabled"), Some(Json::Bool(true)))
}

/// Providers that compact in the background themselves.
pub fn compacts_natively(provider: &str, codex_background_compaction: bool) -> bool {
    match provider {
        "codex" => codex_background_compaction,
        "copilot" | "claude" => true,
        _ => false,
    }
}

/// The enabled threshold as provider-native turn options: Copilot's
/// background compaction fraction, Claude Code's auto-compact percentage, or
/// Codex thread config. `{}` when nothing applies.
pub fn native_compaction_options(
    provider: &str,
    metadata: Option<&Json>,
    token_limit: Option<&Json>,
    codex_background_compaction: bool,
) -> Json {
    let state = read_auto_compact(metadata);
    if provider == "codex" {
        if !compacts_natively(provider, codex_background_compaction) {
            return obj(vec![]);
        }
        let mut config = vec![("features", obj(vec![("async_compaction", Json::Bool(true))]))];
        if let Some(state) = state.filter(|s| enabled(s)) {
            config.push(("model_auto_compact_token_limit", Json::Num(threshold(state))));
        }
        return obj(vec![("codexThreadConfig", obj(config))]);
    }
    let limit = match token_limit {
        Some(Json::Num(n)) if *n > 0.0 => *n,
        _ => return obj(vec![]),
    };
    let Some(state) = state.filter(|s| enabled(s)) else { return obj(vec![]) };
    if !compacts_natively(provider, false) {
        return obj(vec![]);
    }
    let fraction = MAX_NATIVE_FRACTION.min(MIN_NATIVE_FRACTION.max(threshold(state) / limit));
    if provider == "copilot" {
        return obj(vec![("backgroundCompactionThreshold", Json::Num(fraction))]);
    }
    let percent = (fraction * 100.0 + 0.5).floor();
    obj(vec![(
        "environmentVariables",
        obj(vec![("CLAUDE_AUTOCOMPACT_PCT_OVERRIDE", Json::Str(js::number_string(percent)))]),
    )])
}

/// The token limit a turn's native compaction uses: the process's reported
/// `tokenLimit` when it is a positive number, else the model's known context
/// window. A first turn has no report yet, so without the window it would
/// leave out options its follow-up adds, and a live provider session whose
/// options changed would restart once.
pub fn turn_token_limit(token_limit: Option<&Json>, context_window: Option<f64>) -> Option<Json> {
    match token_limit {
        Some(Json::Num(n)) if *n > 0.0 => Some(Json::Num(*n)),
        _ => match context_window {
            Some(window) if window > 0.0 => Some(Json::Num(window)),
            _ => token_limit.cloned(),
        },
    }
}

/// Total context-token usage: a finite, non-negative `currentTokens`.
pub fn context_usage_tokens(current_tokens: Option<&Json>) -> Option<f64> {
    match current_tokens {
        Some(Json::Num(n)) if n.is_finite() && *n >= 0.0 => Some(*n),
        _ => None,
    }
}

/// `{ ...(metadata ?? { type: 'chat' }), autoCompact }`.
pub fn with_auto_compact(metadata: Option<&Json>, auto_compact: Json) -> Json {
    let mut next = match metadata {
        Some(m @ Json::Obj(_)) => m.clone(),
        _ => obj(vec![("type", Json::Str("chat".into()))]),
    };
    js::set(&mut next, "autoCompact", auto_compact);
    next
}

/// Apply a settled automatic attempt: success clears the failure streak,
/// failed or insufficient extend it and pause at the limit, unsupported
/// pauses at once, cancelled changes nothing else. `details` are spread into
/// `lastResult` after `outcome` and `at`.
pub fn settle_auto_compact_state(state: &Json, outcome: &str, details: &Json, at: &str) -> Json {
    let mut next = state.clone();
    let mut last = obj(vec![("outcome", Json::Str(outcome.into())), ("at", Json::Str(at.into()))]);
    if let Json::Obj(entries) = details {
        for (k, v) in entries {
            js::set(&mut last, k, v.clone());
        }
    }
    js::set(&mut next, "lastResult", last);
    js::remove(&mut next, "taskId");
    if outcome == "succeeded" {
        js::set(&mut next, "consecutiveFailures", Json::Num(0.0));
    }
    let paused = |reason: &str| {
        obj(vec![("reason", Json::Str(reason.into())), ("at", Json::Str(at.into()))])
    };
    if outcome == "failed" || outcome == "insufficient" {
        let failures = match state.get("consecutiveFailures") {
            None | Some(Json::Null) => Json::Num(1.0),
            other => js::plus_one(other),
        };
        let count = js::to_number(Some(&failures));
        js::set(&mut next, "consecutiveFailures", failures);
        if count >= AUTO_COMPACT_MAX_CONSECUTIVE_FAILURES {
            js::set(&mut next, "paused", paused("failures"));
        }
    }
    if outcome == "unsupported" {
        js::set(&mut next, "paused", paused("unsupported"));
    }
    next
}

fn turn_index_details(state: &Json) -> Vec<(String, Json)> {
    match state.get("lastEvaluatedTurnIndex") {
        Some(v) => vec![("turnIndex".to_owned(), v.clone())],
        None => vec![],
    }
}

/// The metadata after a queued compaction `task_id` was cancelled: settled
/// as cancelled when it was the automatic task, `None` when nothing changes.
pub fn auto_compact_cancelled_metadata(metadata: &Json, task_id: &str, at: &str) -> Option<Json> {
    let state = read_auto_compact(Some(metadata))?;
    if js::str_of(state.get("taskId")) != Some(task_id) {
        return None;
    }
    let next =
        settle_auto_compact_state(state, "cancelled", &Json::Obj(turn_index_details(state)), at);
    Some(with_auto_compact(Some(metadata), next))
}

/// A planned settings write: the next state and the metadata to store.
#[derive(Clone, Debug, PartialEq)]
pub struct StateWrite {
    pub state: Json,
    pub metadata: Json,
}

fn write(metadata: Option<&Json>, state: Json) -> StateWrite {
    StateWrite { metadata: with_auto_compact(metadata, state.clone()), state }
}

/// Saving the user's setting: any change re-arms a paused or failing state.
pub fn plan_save_auto_compact(
    metadata: Option<&Json>,
    settings: AutoCompactSettings,
    now: &str,
) -> StateWrite {
    let prior = read_auto_compact(metadata);
    let changed = match prior {
        None => true,
        Some(p) => {
            !matches!(p.get("enabled"), Some(Json::Bool(b)) if *b == settings.enabled)
                || threshold(p) != settings.threshold_tokens
        }
    };
    let mut next = prior.cloned().unwrap_or_else(|| obj(vec![]));
    js::set(&mut next, "enabled", Json::Bool(settings.enabled));
    js::set(&mut next, "thresholdTokens", Json::Num(settings.threshold_tokens));
    js::set(&mut next, "updatedAt", Json::Str(now.into()));
    if changed {
        js::set(&mut next, "consecutiveFailures", Json::Num(0.0));
        js::remove(&mut next, "paused");
    }
    write(metadata, next)
}

/// Resuming: clears a pause and its failure streak. `Err` when the stored
/// state is present but invalid; `Ok(None)` when there is nothing to resume.
pub fn plan_resume_auto_compact(
    metadata: Option<&Json>,
) -> Result<Option<StateWrite>, &'static str> {
    let present = metadata.and_then(|m| m.get("autoCompact")).is_some();
    let Some(prior) = read_auto_compact(metadata) else {
        return if present { Err(UNSUPPORTED_STATE_ERROR) } else { Ok(None) };
    };
    let mut next = prior.clone();
    js::set(&mut next, "consecutiveFailures", Json::Num(0.0));
    js::remove(&mut next, "paused");
    Ok(Some(write(metadata, next)))
}

/// The orchestrator default: an orchestrator chat that never had a setting
/// gets `thresholdTokens`. `None` when nothing is written.
pub fn plan_orchestrator_auto_compact(
    metadata: Option<&Json>,
    threshold_tokens: f64,
    now: &str,
) -> Option<Json> {
    let m = metadata?;
    if !matches!(m.get("orchestrator"), Some(Json::Bool(true))) || m.get("autoCompact").is_some() {
        return None;
    }
    if !is_safe_integer(threshold_tokens) || threshold_tokens <= 0.0 {
        return None;
    }
    let state = obj(vec![
        ("enabled", Json::Bool(true)),
        ("thresholdTokens", Json::Num(threshold_tokens)),
        ("updatedAt", Json::Str(now.into())),
    ]);
    Some(with_auto_compact(Some(m), state))
}

/// One turn as the check reads it.
#[derive(Clone, Debug)]
pub struct CheckTurn {
    pub role: String,
    pub display_only: bool,
    pub streaming: bool,
    pub turn_index: f64,
}

/// What the post-response check knows about the process and the queue.
pub struct CheckInput<'a> {
    pub metadata: Option<&'a Json>,
    /// The provider that owns the conversation now.
    pub provider: &'a str,
    pub codex_background_compaction: bool,
    pub current_tokens: Option<&'a Json>,
    pub turns: &'a [CheckTurn],
    /// `Some(status)` when the queue bridge can look tasks up: the recorded
    /// automatic task's status there (`None` inside when it is gone).
    pub bridge_task_status: Option<Option<String>>,
    /// The bridge already holds a compaction task for this process.
    pub bridge_has_compaction_task: bool,
    pub now: &'a str,
}

/// The check's decision.
#[derive(Clone, Debug, PartialEq)]
pub enum CheckOutcome {
    Skip {
        reason: &'static str,
        write: Option<Json>,
    },
    Failed {
        error: &'static str,
    },
    /// Write the claim, then queue a compaction.
    Claim {
        metadata: Json,
    },
}

/// The planned post-response check: an optional reconciliation write (a
/// recorded automatic task that is no longer queued or running settles from
/// its compaction record), then the outcome.
#[derive(Clone, Debug, PartialEq)]
pub struct CheckPlan {
    pub reconciled: Option<Json>,
    pub outcome: CheckOutcome,
}

fn latest_response(turns: &[CheckTurn]) -> Option<&CheckTurn> {
    for turn in turns.iter().rev() {
        if turn.role == "assistant" && !turn.display_only {
            return if turn.streaming { None } else { Some(turn) };
        }
    }
    None
}

fn reconcile_stale_attempt(
    metadata: Option<&Json>,
    state: &Json,
    input: &CheckInput,
) -> Option<Json> {
    let task_id = state.get("taskId").filter(|t| js::truthy(Some(t)))?;
    let compaction = metadata.and_then(|m| m.get("compaction"));
    let own = compaction.filter(|c| c.get("taskId").is_some_and(|t| js::strict_eq(t, task_id)));
    let status = match &input.bridge_task_status {
        Some(status) => status.clone(),
        None => own.and_then(|c| js::str_of(c.get("state"))).map(str::to_owned),
    };
    if matches!(status.as_deref(), Some("queued" | "running")) {
        return None;
    }
    let own_state = own.and_then(|c| js::str_of(c.get("state")));
    let outcome = match own_state {
        Some("completed") => "succeeded",
        Some("cancelled") => "cancelled",
        _ => "failed",
    };
    let mut details = turn_index_details(state);
    if let Some(error) = own.and_then(|c| c.get("error")).filter(|e| js::truthy(Some(e))) {
        details.push(("error".to_owned(), error.clone()));
    }
    Some(settle_auto_compact_state(state, outcome, &Json::Obj(details), input.now))
}

/// Plan the post-response check. Called only after a completed, persisted
/// assistant response; claims the response (`lastEvaluatedTurnIndex`) so
/// each response gets at most one automatic attempt.
pub fn plan_auto_compact_check(input: &CheckInput) -> CheckPlan {
    let skip = |reason| CheckPlan {
        reconciled: None,
        outcome: CheckOutcome::Skip { reason, write: None },
    };
    let metadata = input.metadata;
    let Some(stored) = read_auto_compact(metadata) else {
        if metadata.and_then(|m| m.get("autoCompact")).is_some() {
            return CheckPlan {
                reconciled: None,
                outcome: CheckOutcome::Failed { error: UNSUPPORTED_STATE_ERROR },
            };
        }
        return skip("disabled");
    };
    if !enabled(stored) {
        return skip("disabled");
    }
    if compacts_natively(input.provider, input.codex_background_compaction) {
        return skip("provider-native");
    }
    let reconciled = reconcile_stale_attempt(metadata, stored, input);
    let state = reconciled.as_ref().unwrap_or(stored);
    let plan = |outcome| CheckPlan {
        reconciled: reconciled.as_ref().map(|s| with_auto_compact(metadata, s.clone())),
        outcome,
    };
    let skip = |reason| plan(CheckOutcome::Skip { reason, write: None });
    if js::truthy(state.get("paused")) {
        return skip("paused");
    }
    let Some(response) = latest_response(input.turns) else { return skip("no-response") };
    let evaluated = match state.get("lastEvaluatedTurnIndex") {
        None | Some(Json::Null) => -1.0,
        other => js::to_number(other),
    };
    if evaluated >= response.turn_index {
        return skip("already-evaluated");
    }
    let Some(tokens) = context_usage_tokens(input.current_tokens) else {
        return skip("unknown-usage");
    };
    if tokens <= threshold(state) {
        return skip("below-threshold");
    }
    let mut claimed = state.clone();
    js::set(&mut claimed, "lastEvaluatedTurnIndex", Json::Num(response.turn_index));
    let claimed = with_auto_compact(metadata, claimed);
    let compaction_state =
        metadata.and_then(|m| m.get("compaction")).and_then(|c| js::str_of(c.get("state")));
    if js::truthy(state.get("taskId"))
        || matches!(compaction_state, Some("queued" | "running"))
        || input.bridge_has_compaction_task
    {
        return plan(CheckOutcome::Skip { reason: "already-compacting", write: Some(claimed) });
    }
    plan(CheckOutcome::Claim { metadata: claimed })
}

/// How an automatic compaction ended, as its executor reports it.
#[derive(Clone, Debug, Default)]
pub struct SettleResult {
    pub unsupported: bool,
    pub error: Option<String>,
    pub tokens_before: Option<f64>,
}

/// Settle an automatic compaction from its compaction record and refreshed
/// usage. `task_id` must match the recorded automatic task (`None` only when
/// admission itself failed). `None` when nothing is written.
pub fn plan_settle_auto_compaction(
    metadata: Option<&Json>,
    task_id: Option<&str>,
    result: &SettleResult,
    current_tokens: Option<&Json>,
    token_limit: Option<&Json>,
    now: &str,
) -> Option<StateWrite> {
    let state = read_auto_compact(metadata)?;
    if let Some(task_id) = task_id {
        if js::str_of(state.get("taskId")) != Some(task_id) {
            return None;
        }
    }
    let compaction = metadata.and_then(|m| m.get("compaction"));
    let compaction_task = compaction.and_then(|c| c.get("taskId"));
    let task_matches = match (compaction_task, task_id) {
        (None, None) => compaction.is_some(),
        (Some(Json::Str(a)), Some(b)) => a == b,
        _ => false,
    };
    let tokens = context_usage_tokens(current_tokens);
    let given_error = result.error.as_deref().filter(|e| !e.is_empty());
    let succeeded = !result.unsupported
        && given_error.is_none()
        && task_matches
        && compaction.and_then(|c| js::str_of(c.get("state"))) == Some("completed");
    let outcome = if result.unsupported {
        "unsupported"
    } else if !succeeded {
        "failed"
    } else if tokens.is_some_and(|t| t > threshold(state)) {
        "insufficient"
    } else {
        "succeeded"
    };
    let error = match &result.error {
        Some(e) => Some(Json::Str(e.clone())),
        None if outcome == "failed" => compaction.and_then(|c| c.get("error")).cloned(),
        None => None,
    };
    let mut details = turn_index_details(state);
    if let Some(before) = result.tokens_before {
        details.push(("tokensBefore".into(), Json::Num(before)));
    }
    if succeeded {
        if let Some(Json::Num(n)) = current_tokens {
            details.push(("tokensAfter".into(), Json::Num(*n)));
        }
    }
    if let Some(Json::Num(n)) = token_limit {
        details.push(("tokenLimit".into(), Json::Num(*n)));
    }
    if let Some(error) = error.filter(|e| js::truthy(Some(e))) {
        details.push(("error".into(), error));
    }
    let next = settle_auto_compact_state(state, outcome, &Json::Obj(details), now);
    Some(write(metadata, next))
}
