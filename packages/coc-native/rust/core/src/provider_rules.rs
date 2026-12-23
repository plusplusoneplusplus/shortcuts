//! What coc's `server/agent-providers` decides about the AI providers: when a
//! low quota pauses the queue, when a chat that hit a usage limit or was cut
//! off by a restart continues, and which model settings are valid.
//!
//! The caller keeps the timers, wakeups, stores and provider calls. Times are
//! Unix milliseconds.

use crate::ralph::json::Js;
use crate::schedules::js_trim;
use crate::shared_models::{
    get_supported_reasoning_efforts, ReasoningModelMetadata, ReasoningSelectionModel,
};

const MINUTE: f64 = 60_000.0;

/// A pending "continue" due within this time started the turn itself; a turn
/// that starts earlier is the user's.
const OWN_FIRE_TOLERANCE: f64 = 5_000.0;

/// Whether a planned wakeup is still further away than its own turn could be.
/// An unreadable time is not.
fn fires_later(fires_at: Option<f64>, now: f64) -> bool {
    fires_at.is_some_and(|at| at > now + OWN_FIRE_TOLERANCE)
}

// ---------------------------------------------------------------- quota pause

/// Pause length when the quota names no future reset.
const FALLBACK_PAUSE: f64 = 60.0 * MINUTE;

/// The enabled provider quota with the least left.
#[derive(Clone, Copy, Debug)]
pub struct TightestQuota {
    /// Fraction left, 0 to 1.
    pub remaining: Option<f64>,
    pub allowed_when_exhausted: bool,
    pub resets_at: Option<f64>,
}

#[derive(Clone, Copy, Debug)]
pub struct PauseRule {
    /// Pause at or below this fraction left.
    pub threshold: f64,
    /// Don't pause when the plan allows use past the quota.
    pub respect_overage: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PauseChange {
    None,
    PauseUntil(f64),
    Resume,
}

/// `paused_by_quota` is `None` when the queue runs, else whether this rule
/// paused it. Someone else's pause is never touched.
pub fn quota_pause(
    quota: Option<TightestQuota>,
    rule: PauseRule,
    paused_by_quota: Option<bool>,
    now: f64,
) -> PauseChange {
    let low = quota.filter(|quota| {
        quota.remaining.is_some_and(|left| left.is_finite() && left <= rule.threshold)
            && !(rule.respect_overage && quota.allowed_when_exhausted)
    });
    match (low, paused_by_quota) {
        (Some(quota), None | Some(true)) => PauseChange::PauseUntil(
            quota.resets_at.filter(|at| *at > now).unwrap_or(now + FALLBACK_PAUSE),
        ),
        (None, Some(true)) => PauseChange::Resume,
        _ => PauseChange::None,
    }
}

// ---------------------------------------------------------- usage-limit retry

/// Wait after the stated reset, so the provider has really reset.
const RESET_GRACE: f64 = MINUTE;
/// Random spread, so waiting chats don't all fire in the same second.
const RESET_JITTER: f64 = MINUTE;
/// Wait when no reset is known: 15 minutes, doubling up to 4 hours.
const BACKOFF_BASE: f64 = 15.0 * MINUTE;
const BACKOFF_MAX: f64 = 240.0 * MINUTE;

/// What a chat that changed does to its pending retry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RetryChange {
    None,
    /// Drop the plan and its wakeup.
    Cancel,
    /// Drop the plan; its wakeup already fired.
    Clear,
}

/// A chat with a pending retry at `fires_at` changed to `status` (any but
/// `failed`).
pub fn usage_retry_change(status: &str, fires_at: Option<f64>, now: f64) -> RetryChange {
    let later = fires_later(fires_at, now);
    match status {
        // Its turn started before the retry was due: the user went on.
        "running" | "queued" if later => RetryChange::Cancel,
        "completed" | "cancelled" if later => RetryChange::Cancel,
        "completed" | "cancelled" => RetryChange::Clear,
        _ => RetryChange::None,
    }
}

/// When a chat that hit its limit continues.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct UsageRetryPlan {
    pub fires_at: f64,
    /// The stated reset; `None` when it is a guess.
    pub resets_at: Option<f64>,
    /// `error`, `quota` or `backoff`.
    pub source: &'static str,
    pub attempt: f64,
}

/// `quota_reset` is `None` until the provider's quota was asked. The answer is
/// `None` when it must be: the error states no reset still to come.
/// `random` is in 0..1.
pub fn usage_retry_plan(
    previous_attempt: Option<f64>,
    error_reset: Option<f64>,
    quota_reset: Option<Option<f64>>,
    now: f64,
    random: f64,
) -> Option<UsageRetryPlan> {
    let attempt = previous_attempt.unwrap_or(0.0) + 1.0;
    let (resets_at, source) = match error_reset.filter(|at| *at > now) {
        Some(at) => (Some(at), "error"),
        None => match quota_reset? {
            Some(at) => (Some(at), "quota"),
            None => (None, "backoff"),
        },
    };
    let fires_at = match resets_at {
        Some(at) => now.max(at) + RESET_GRACE + (random * RESET_JITTER).floor(),
        None => now + BACKOFF_MAX.min(BACKOFF_BASE * 2f64.powf((attempt - 1.0).min(10.0))),
    };
    Some(UsageRetryPlan { fires_at, resets_at, source, attempt })
}

// ------------------------------------------------------------- restart resume

/// Turns idle longer than this are not resumed.
const RESUME_WINDOW: f64 = 24.0 * 60.0 * MINUTE;
/// Resumes in a row before giving up: a crash loop must not spin forever.
const MAX_RESUMES: f64 = 2.0;

/// Whether a chat was active recently enough to resume, by the latest of the
/// times it names.
pub fn recently_active(times: &[f64], now: f64) -> bool {
    let latest = times.iter().copied().filter(|at| at.is_finite()).reduce(f64::max);
    latest.is_some_and(|at| now - at <= RESUME_WINDOW)
}

/// An earlier resume of the chat.
#[derive(Clone, Debug)]
pub struct EarlierResume {
    pub attempt: f64,
    pub fired: bool,
    /// Its wakeup was still waiting and is now cancelled.
    pub wakeup_cancelled: bool,
    /// The saved wakeup's status otherwise.
    pub wakeup_status: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum ResumePlan {
    /// The "continue" is already on its way, or someone stopped it.
    Skip,
    /// Schedule this attempt.
    Schedule(f64),
    /// Cut off too often: this would have been that attempt.
    GiveUp(f64),
}

pub fn resume_plan(earlier: Option<&EarlierResume>) -> ResumePlan {
    let attempt = match earlier {
        None => 1.0,
        Some(earlier) if earlier.fired => earlier.attempt + 1.0,
        Some(earlier) => {
            let gone = matches!(earlier.wakeup_status.as_deref(), Some("fired" | "cancelled"));
            if !earlier.wakeup_cancelled && gone {
                return ResumePlan::Skip;
            }
            // A resume that never fired is the same attempt planned again.
            earlier.attempt
        }
    };
    if attempt > MAX_RESUMES {
        ResumePlan::GiveUp(attempt)
    } else {
        ResumePlan::Schedule(attempt)
    }
}

/// What a chat that changed does to its resume plan.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResumeChange {
    None,
    /// Drop the plan and its wakeup.
    Cancel,
    /// Drop the plan; its wakeup already fired.
    Clear,
    /// The resume's own turn started.
    MarkFired,
}

pub fn resume_change(status: &str, fired: bool, fires_at: Option<f64>, now: f64) -> ResumeChange {
    match status {
        "running" | "queued" if fired => ResumeChange::None,
        "running" | "queued" if fires_later(fires_at, now) => ResumeChange::Cancel,
        "running" | "queued" => ResumeChange::MarkFired,
        "completed" | "cancelled" if fired => ResumeChange::Clear,
        "completed" | "cancelled" => ResumeChange::Cancel,
        // `failed` keeps the plan: a later restart counts the attempt up, and
        // any other failure leaves a fired marker the next success clears.
        _ => ResumeChange::None,
    }
}

// ------------------------------------------------------------- model settings

const PROVIDERS: [&str; 4] = ["copilot", "codex", "claude", "freehand"];
const TIERS: [&str; 4] = ["very-low", "low", "medium", "high"];

/// Refuses a name that is no provider's.
pub fn check_provider(provider: &str) -> Result<(), String> {
    if PROVIDERS.contains(&provider) {
        return Ok(());
    }
    Err(format!("Invalid provider: {provider}. Valid providers: {}", PROVIDERS.join(", ")))
}

fn or(value: Js, fallback: Js) -> Js {
    if value.is_nullish() {
        fallback
    } else {
        value
    }
}

/// `{ enabled, reasoningEfforts, effortTiers }` of a provider, from the config
/// file's `models`. Copilot falls back to the older settings beside
/// `providers`.
pub fn model_settings(models: &Js, provider: &str) -> Js {
    let own = models.prop("providers").prop(provider);
    let (source, tiers) = if own.truthy() {
        (own.clone(), own.prop("effortTiers"))
    } else if provider == "copilot" {
        (models.clone(), Js::Undef)
    } else {
        (Js::Undef, Js::Undef)
    };
    Js::obj(vec![
        ("enabled", or(source.prop("enabled"), Js::Arr(Vec::new()))),
        ("reasoningEfforts", or(source.prop("reasoningEfforts"), Js::obj(Vec::new()))),
        ("effortTiers", or(tiers, Js::obj(Vec::new()))),
    ])
}

/// The config file's `models` with `update` applied to a provider's settings.
pub fn update_model_settings(models: &Js, provider: &str, update: &Js) -> Js {
    let mut own = Js::Obj(models.prop("providers").prop(provider).spread_entries());
    for (key, value) in update.spread_entries() {
        own.set(&key, value);
    }
    let mut providers = Js::Obj(models.prop("providers").spread_entries());
    providers.set(provider, own);
    let mut next = Js::Obj(models.spread_entries());
    next.set("providers", providers);
    next
}

/// The efforts to save: those that name a model and an effort.
pub fn clean_efforts(efforts: &Js) -> Js {
    let kept = |(model, effort): &(String, Js)| !model.is_empty() && effort.truthy();
    Js::Obj(efforts.spread_entries().into_iter().filter(kept).collect())
}

/// The effort tiers to save, or why they can't be.
pub fn check_tiers(tiers: &Js) -> Result<Js, String> {
    let mut checked = Vec::new();
    for (key, entry) in tiers.spread_entries() {
        if !TIERS.contains(&key.as_str()) {
            return Err(format!("Invalid tier key: {key}. Valid tiers: {}", TIERS.join(", ")));
        }
        let model = entry.prop("model");
        if !matches!(&model, Js::Str(model) if !model.is_empty()) {
            return Err(format!("model is required for tier: {key}"));
        }
        let effort = or(entry.prop("reasoningEffort"), Js::Null);
        checked.push((key, Js::obj(vec![("model", model), ("reasoningEffort", effort)])));
    }
    Ok(Js::Obj(checked))
}

/// Checks tiers from [`check_tiers`] against the models the provider offers.
/// An empty catalog could not be read and refuses nothing.
pub fn check_tiers_offered(
    provider: &str,
    tiers: &Js,
    catalog: &[ReasoningSelectionModel],
) -> Result<(), String> {
    if catalog.is_empty() {
        return Ok(());
    }
    for (tier, entry) in tiers.spread_entries() {
        let id = entry.prop("model").js_string();
        // The last of two entries with one id wins.
        let Some(model) = catalog.iter().rev().find(|model| model.id.as_deref() == Some(&id))
        else {
            return Err(format!("Model \"{id}\" is not in the {provider} catalog"));
        };
        let effort = entry.prop("reasoningEffort");
        let reasoning = ReasoningModelMetadata {
            capabilities: model.capabilities.clone(),
            supported_reasoning_efforts: model.supported_reasoning_efforts.clone(),
        };
        let Some(supported) = get_supported_reasoning_efforts(Some(&reasoning)) else {
            continue;
        };
        if effort.is_nullish() {
            continue;
        }
        let effort = effort.js_string();
        let supported: Vec<&str> = supported.iter().map(|effort| effort.as_str()).collect();
        if !supported.contains(&effort.as_str()) {
            let list = if supported.is_empty() { "none".into() } else { supported.join(", ") };
            return Err(format!(
                "Reasoning effort \"{effort}\" is not supported by model \"{id}\" for tier \"{tier}\". Supported: {list}"
            ));
        }
    }
    Ok(())
}

/// The text to show for a provider's failed answer: the message inside a JSON
/// error, else the error as it is.
pub fn model_query_error(error: Option<&str>) -> String {
    let Some(error) = error.filter(|error| !error.is_empty()) else {
        return "Model query failed".into();
    };
    let parsed = Js::parse(error).unwrap_or(Js::Null);
    let message = |value: Js| match value.prop("message") {
        Js::Str(message) if !js_trim(&message).is_empty() => Some(message),
        _ => None,
    };
    let nested = parsed.prop("error");
    message(nested).or_else(|| message(parsed)).unwrap_or_else(|| error.to_owned())
}

/// How long a one-off model query may take: 1 s to 2 min, 1 min by default.
pub fn model_query_timeout(requested: Option<f64>) -> f64 {
    requested
        .filter(|ms| *ms != 0.0 && ms.is_finite())
        .map_or(MINUTE, |ms| ms.clamp(1_000.0, 2.0 * MINUTE))
}

#[cfg(test)]
mod tests;
