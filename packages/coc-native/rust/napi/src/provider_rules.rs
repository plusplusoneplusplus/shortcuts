//! N-API bindings for `coc_native_core::provider_rules`; wrapped by
//! `src/provider-rules.ts`. Config values cross as JSON text, times as Unix
//! milliseconds.

use coc_native_core::provider_rules::{
    self as core, PauseChange, ResumeChange, ResumePlan, RetryChange,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::shared_models::ReasoningSelectionModel;
use napi::{Error, Result, Status};
use napi_derive::napi;

fn parse(json: &str) -> Result<Js> {
    Js::parse(json).ok_or_else(|| Error::new(Status::InvalidArg, "invalid provider rules JSON"))
}

fn refused(message: String) -> Error {
    Error::new(Status::InvalidArg, message)
}

/// The enabled provider quota with the least left.
#[napi(object)]
pub struct TightestProviderQuota {
    /// Fraction left, 0 to 1.
    pub remaining: Option<f64>,
    pub allowed_when_exhausted: bool,
    pub resets_at: Option<f64>,
}

/// When a low quota pauses the queue.
#[napi(object)]
pub struct ProviderQuotaPauseRule {
    /// Pause at or below this fraction left.
    pub threshold: f64,
    /// Don't pause when the plan allows use past the quota.
    pub respect_overage: bool,
}

/// What the quota rule does to the queue now; neither field when nothing.
#[napi(object)]
pub struct ProviderQuotaPauseChange {
    pub pause_until: Option<f64>,
    pub resume: bool,
}

/// `pausedByQuota` is absent when the queue runs, else whether this rule
/// paused it.
#[napi]
pub fn provider_quota_pause(
    quota: Option<TightestProviderQuota>,
    rule: ProviderQuotaPauseRule,
    paused_by_quota: Option<bool>,
    now: f64,
) -> ProviderQuotaPauseChange {
    let quota = quota.map(|quota| core::TightestQuota {
        remaining: quota.remaining,
        allowed_when_exhausted: quota.allowed_when_exhausted,
        resets_at: quota.resets_at,
    });
    let rule = core::PauseRule { threshold: rule.threshold, respect_overage: rule.respect_overage };
    match core::quota_pause(quota, rule, paused_by_quota, now) {
        PauseChange::None => ProviderQuotaPauseChange { pause_until: None, resume: false },
        PauseChange::PauseUntil(until) => {
            ProviderQuotaPauseChange { pause_until: Some(until), resume: false }
        }
        PauseChange::Resume => ProviderQuotaPauseChange { pause_until: None, resume: true },
    }
}

/// What a chat that changed (to any status but `failed`) does to its pending
/// usage-limit retry: `none`, `cancel` the plan and its wakeup, or `clear` a
/// plan whose wakeup already fired.
#[napi(ts_return_type = "'none' | 'cancel' | 'clear'")]
pub fn usage_retry_change(status: String, fires_at: Option<f64>, now: f64) -> &'static str {
    match core::usage_retry_change(&status, fires_at, now) {
        RetryChange::None => "none",
        RetryChange::Cancel => "cancel",
        RetryChange::Clear => "clear",
    }
}

/// When a chat that hit its usage limit continues.
#[napi(object)]
pub struct UsageRetryPlan {
    pub fires_at: f64,
    /// The stated reset; absent when it is a guess.
    pub resets_at: Option<f64>,
    #[napi(ts_type = "'error' | 'quota' | 'backoff'")]
    pub source: String,
    pub attempt: f64,
}

/// `null` when the provider's quota must be asked first: pass the reset it
/// names, if any, with `quotaAsked`. `random` is in 0..1.
#[napi]
pub fn usage_retry_plan(
    previous_attempt: Option<f64>,
    error_reset: Option<f64>,
    quota_asked: bool,
    quota_reset: Option<f64>,
    now: f64,
    random: f64,
) -> Option<UsageRetryPlan> {
    let quota = quota_asked.then_some(quota_reset);
    core::usage_retry_plan(previous_attempt, error_reset, quota, now, random).map(|plan| {
        UsageRetryPlan {
            fires_at: plan.fires_at,
            resets_at: plan.resets_at,
            source: plan.source.to_owned(),
            attempt: plan.attempt,
        }
    })
}

/// Whether a chat was active recently enough to resume after a restart, by the
/// latest of the times it names.
#[napi]
pub fn restart_resume_recent(times: Vec<f64>, now: f64) -> bool {
    core::recently_active(&times, now)
}

/// An earlier resume of the chat.
#[napi(object)]
pub struct EarlierRestartResume {
    pub attempt: f64,
    pub fired: bool,
    /// Its wakeup was still waiting and is now cancelled.
    pub wakeup_cancelled: bool,
    /// The saved wakeup's status otherwise.
    pub wakeup_status: Option<String>,
}

/// Whether to resume a chat, and as which attempt.
#[napi(object)]
pub struct RestartResumePlan {
    /// `skip`: the "continue" is already on its way, or someone stopped it.
    #[napi(ts_type = "'skip' | 'schedule' | 'giveUp'")]
    pub action: String,
    pub attempt: f64,
}

#[napi]
pub fn restart_resume_plan(earlier: Option<EarlierRestartResume>) -> RestartResumePlan {
    let earlier = earlier.map(|earlier| core::EarlierResume {
        attempt: earlier.attempt,
        fired: earlier.fired,
        wakeup_cancelled: earlier.wakeup_cancelled,
        wakeup_status: earlier.wakeup_status,
    });
    let (action, attempt) = match core::resume_plan(earlier.as_ref()) {
        ResumePlan::Skip => ("skip", 0.0),
        ResumePlan::Schedule(attempt) => ("schedule", attempt),
        ResumePlan::GiveUp(attempt) => ("giveUp", attempt),
    };
    RestartResumePlan { action: action.to_owned(), attempt }
}

/// What a chat that changed does to its resume plan: `none`, `cancel` it and
/// its wakeup, `clear` a plan whose wakeup fired, or `markFired`.
#[napi(ts_return_type = "'none' | 'cancel' | 'clear' | 'markFired'")]
pub fn restart_resume_change(
    status: String,
    fired: bool,
    fires_at: Option<f64>,
    now: f64,
) -> &'static str {
    match core::resume_change(&status, fired, fires_at, now) {
        ResumeChange::None => "none",
        ResumeChange::Cancel => "cancel",
        ResumeChange::Clear => "clear",
        ResumeChange::MarkFired => "markFired",
    }
}

/// Refuses a name that is no provider's.
#[napi]
pub fn check_agent_provider(provider: String) -> Result<()> {
    core::check_provider(&provider).map_err(refused)
}

/// `{ enabled, reasoningEfforts, effortTiers }` of a provider, from the config
/// file's `models`.
#[napi]
pub fn provider_model_settings_json(models_json: String, provider: String) -> Result<String> {
    Ok(core::model_settings(&parse(&models_json)?, &provider).to_json())
}

/// The config file's `models` with `update` applied to a provider's settings.
#[napi]
pub fn update_provider_model_settings_json(
    models_json: String,
    provider: String,
    update_json: String,
) -> Result<String> {
    let next = core::update_model_settings(&parse(&models_json)?, &provider, &parse(&update_json)?);
    Ok(next.to_json())
}

/// The default efforts to save: those that name a model and an effort.
#[napi]
pub fn clean_model_efforts_json(efforts_json: String) -> Result<String> {
    Ok(core::clean_efforts(&parse(&efforts_json)?).to_json())
}

/// The effort tiers to save; throws why they can't be.
#[napi]
pub fn check_effort_tiers_json(tiers_json: String) -> Result<String> {
    core::check_tiers(&parse(&tiers_json)?).map(|tiers| tiers.to_json()).map_err(refused)
}

/// Throws when a checked tier names a model or effort the provider doesn't
/// offer. An empty catalog could not be read and refuses nothing.
#[napi]
pub fn check_effort_tiers_offered(
    provider: String,
    tiers_json: String,
    #[napi(ts_arg_type = "Array<{ id: string }>")] catalog: Vec<ReasoningSelectionModel>,
) -> Result<()> {
    core::check_tiers_offered(&provider, &parse(&tiers_json)?, &catalog).map_err(refused)
}

/// The text to show for a provider's failed answer.
#[napi]
pub fn model_query_error(error: Option<String>) -> String {
    core::model_query_error(error.as_deref())
}

/// How long a one-off model query may take, in milliseconds.
#[napi]
pub fn model_query_timeout(requested: Option<f64>) -> f64 {
    core::model_query_timeout(requested)
}
