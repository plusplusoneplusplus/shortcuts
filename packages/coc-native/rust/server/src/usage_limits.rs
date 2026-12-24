//! What the plans' limits do to the chats and the queues, when no Node server
//! runs (`without_node`): a chat whose provider hit a limit continues when that
//! resets (coc's `agent-providers/usage-limit-retry.ts`), and with
//! `queue.quotaAutoPause` on, the queues pause while little is left
//! (`quota-pause-watcher.ts`).
//!
//! A chat waits without an end: when its next turn hits the limit too, that
//! failure plans the next try, and any other end is the last.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use chrono::{Local, NaiveDateTime};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::processes::chat_rules;
use coc_native_core::provider_rules::{
    quota_pause, usage_retry_change, usage_retry_plan, PauseChange, PauseRule, RetryChange,
    TightestQuota,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file::read as read_group;
use coc_native_core::repo_groups::values::date_parse;
use coc_native_core::shared_helpers;
use coc_native_core::sqlite::{Database, Error as SqliteError};
use serde_json::{json, Value};

use crate::agent_catalog::{ProviderQuota, Quota};
use crate::chat_plans::{text, time, ChatPlans, Kind};
use crate::own_providers::OwnProviders;
use crate::own_queues::OwnQueues;
use crate::services::project_notifications::owning_project;
use crate::stores::Stores;

const PLANS: Kind = Kind {
    key: "usageLimitRetry",
    prefix: "usage-retry_",
    message: "Continue where you left off. Your last turn stopped because the usage limit was reached, and it has now reset.",
};
/// How often the plans' usage is read.
const READ_EVERY: Duration = Duration::from_secs(5 * 60);

#[derive(Clone)]
pub struct UsageLimits(Arc<Inner>);

struct Inner {
    plans: ChatPlans,
    providers: Arc<OwnProviders>,
    data_dir: String,
    /// The failures that a next try is being planned for: `<chat>@<when>`.
    planning: Mutex<HashSet<String>>,
}

impl UsageLimits {
    pub fn new(stores: &Stores, providers: Arc<OwnProviders>, data_dir: &str) -> Option<Self> {
        Some(Self(Arc::new(Inner {
            plans: ChatPlans::new(stores, PLANS)?,
            providers,
            data_dir: data_dir.to_owned(),
            planning: Mutex::default(),
        })))
    }

    /// `chat` changed: it may have hit a limit, or its plan may be over. Asking
    /// the provider when its limit resets takes a while, so that goes on by
    /// itself.
    pub async fn changed(&self, chat: &str) {
        match self.0.follow(chat).await {
            Ok(None) => {}
            Ok(Some(failure)) => {
                let (inner, chat) = (Arc::clone(&self.0), chat.to_owned());
                tokio::spawn(async move {
                    if let Err(error) = inner.plan(&chat, &failure).await {
                        failed(&chat, &error);
                    }
                    inner.planning().remove(&failure.key(&chat));
                });
            }
            Err(error) => failed(chat, &error),
        }
    }

    /// `chat-act` for the next try of a chat; `None`: it is about something
    /// else.
    pub async fn act(&self, body: &Value) -> Option<Result<Value, String>> {
        let chat = body["chatId"].as_str()?;
        let done = match body["act"].as_str()? {
            "retry-usage-limit" => self.0.try_now(chat).await,
            "cancel-usage-limit-retry" => self.0.cancel(chat).await,
            _ => return None,
        };
        Some(done.map(|done| json!({ "done": done })))
    }

    /// Read the plans' usage from time to time, and pause or resume the queues
    /// by it.
    pub async fn watch(self, queues: OwnQueues, changed: impl Fn() + Send) {
        let mut every = tokio::time::interval(READ_EVERY);
        every.tick().await;
        loop {
            every.tick().await;
            let quota = match self.0.providers.usage().await {
                Ok(quota) => quota,
                Err(error) => {
                    eprintln!("[coc-server] cannot read the usage of the AI plans: {error}");
                    continue;
                }
            };
            match self.0.pause(&quota, &queues).await {
                Ok(true) => changed(),
                Ok(false) => {}
                Err(error) => eprintln!("[Queue] cannot pause by the usage of the plans: {error}"),
            }
        }
    }
}

/// A turn that ended because its provider hit a limit.
struct Failure {
    at: String,
    error: Js,
    provider: String,
    /// The plan that led to this turn.
    earlier: Option<Js>,
}

impl Failure {
    fn key(&self, chat: &str) -> String {
        format!("{chat}@{}", self.at)
    }
}

impl Inner {
    fn planning(&self) -> std::sync::MutexGuard<'_, HashSet<String>> {
        self.planning.lock().unwrap_or_else(PoisonError::into_inner)
    }

    async fn follow(&self, chat: &str) -> Result<Option<Failure>, String> {
        let Some(head) = self.plans.head(chat).await? else { return Ok(None) };
        let (plan, status) = (self.plans.of(&head), text(&head, "status").unwrap_or_default());
        if status == "failed" {
            return self.failed(chat, &head, plan).await;
        }
        let Some(plan) = plan else { return Ok(None) };
        match usage_retry_change(status, time(&plan.prop("firesAt")), now_millis() as f64) {
            RetryChange::None => {}
            RetryChange::Cancel => self.plans.cancel(chat, &plan).await?,
            RetryChange::Clear => drop(self.plans.write(chat, None).await?),
        }
        Ok(None)
    }

    /// The failure of `chat` when a next try is to be planned for it.
    async fn failed(
        &self,
        chat: &str,
        head: &Js,
        plan: Option<Js>,
    ) -> Result<Option<Failure>, String> {
        let Some(at) = text(head, "endTime") else { return Ok(None) };
        let kind = head.prop("metadata").prop("type");
        let known = plan.as_ref().and_then(|plan| text(plan, "failedAt")) == Some(at);
        if known || !(kind.is_nullish() || kind == Js::str("chat")) {
            return Ok(None);
        }
        let error = head.prop("error");
        let limit = helper("isUsageLimitError", json!([text(head, "error")]))? == json!(true);
        if !limit || self.plans.timers().is_none() || !self.enabled(head).await? {
            if let Some(plan) = plan {
                self.plans.cancel(chat, &plan).await?;
            }
            return Ok(None);
        }
        let session = chat_rules::run(&Js::obj(vec![
            ("op", Js::str("activeSession")),
            ("stored", head.prop("activeProviderSession")),
            ("provider", head.prop("metadata").prop("provider")),
            ("sessionId", head.prop("sdkSessionId")),
        ]))?;
        let failure = Failure {
            at: at.to_owned(),
            error,
            provider: session.prop("provider").js_string(),
            earlier: plan,
        };
        Ok(self.planning().insert(failure.key(chat)).then_some(failure))
    }

    /// Whether chats like this one try again: their project says, or else the
    /// settings.
    async fn enabled(&self, head: &Js) -> Result<bool, String> {
        let workspace = text(&head.prop("metadata"), "workspaceId").unwrap_or_default().to_owned();
        let read = move |database: &Database| {
            owning_project(database, &workspace).map_err(SqliteError::InvalidArgument)
        };
        let project = self.plans.chats.transaction(read).await?;
        let project = match project.is_empty() {
            true => None,
            false => read_group(&self.data_dir, &project, false),
        };
        let own = project.map_or(Js::Undef, |project| project.prop("usageLimitAutoRetry"));
        let all = self.plans.setting("chat", "usageLimitAutoRetry");
        Ok([own, all].into_iter().find(|on| !on.is_nullish()).is_none_or(|on| on.truthy()))
    }

    async fn plan(&self, chat: &str, failure: &Failure) -> Result<(), String> {
        let Some(timers) = self.plans.timers() else { return Ok(()) };
        let now = now_millis() as f64;
        let attempt = failure.earlier.as_ref().and_then(|plan| match plan.prop("attempt") {
            Js::Num(attempt) => Some(attempt),
            _ => None,
        });
        let stated = stated_reset(&failure.error, now)?;
        let random = f64::from(uuid::Uuid::new_v4().as_fields().0) / 2f64.powi(32);
        let plan = |quota| usage_retry_plan(attempt, stated, quota, now, random);
        let next = match plan(None) {
            Some(next) => next,
            // Only then is the provider asked.
            None => plan(Some(self.reset_of(&failure.provider, now).await))
                .ok_or("there is no time for the next try")?,
        };
        if let Some(earlier) = &failure.earlier {
            self.plans.cancel_message(earlier).await?;
        }
        let iso = |at: f64| Js::str(iso_from_millis(at as i64));
        let mut plan =
            vec![("provider", Js::str(&*failure.provider)), ("failedAt", Js::str(&*failure.at))];
        plan.extend(next.resets_at.map(|at| ("resetsAt", iso(at))));
        plan.push(("resetSource", Js::str(next.source)));
        plan.push(("attempt", Js::Num(next.attempt)));
        let delay = (next.fires_at - now).max(0.0);
        self.plans.make(timers, chat, Js::obj(plan), delay).await?;
        eprintln!(
            "[coc-server] the chat {chat} hit the usage limit of {}: try {} is at {}",
            failure.provider,
            next.attempt,
            iso_from_millis(next.fires_at as i64)
        );
        Ok(())
    }

    /// When the used up limits of `provider` reset, if it says so.
    async fn reset_of(&self, provider: &str, now: f64) -> Option<f64> {
        let quota = match self.providers.usage().await {
            Ok(quota) => quota,
            Err(error) => {
                eprintln!("[coc-server] cannot read the usage of {provider}: {error}");
                return None;
            }
        };
        exhausted_reset(quota.providers.iter().find(|quota| quota.id == provider)?, now)
    }

    async fn try_now(&self, chat: &str) -> Result<bool, String> {
        let head = self.plans.head(chat).await?;
        let plan = head.and_then(|head| self.plans.of(&head));
        let (Some(plan), Some(timers)) = (plan, self.plans.timers()) else { return Ok(false) };
        self.plans.cancel_message(&plan).await?;
        self.plans.make(timers, chat, plan, 0.0).await?;
        Ok(true)
    }

    async fn cancel(&self, chat: &str) -> Result<bool, String> {
        let head = self.plans.head(chat).await?;
        let Some(plan) = head.and_then(|head| self.plans.of(&head)) else { return Ok(false) };
        self.plans.cancel(chat, &plan).await?;
        Ok(true)
    }

    /// Pause the queues when little of a plan is left, and resume those that
    /// this paused; whether it changed anything.
    async fn pause(&self, quota: &Quota, queues: &OwnQueues) -> Result<bool, String> {
        let rule = self.plans.setting("queue", "quotaAutoPause");
        if !rule.prop("enabled").truthy() {
            return Ok(false);
        }
        let threshold = match rule.prop("threshold") {
            Js::Num(threshold) => threshold,
            _ => 0.15,
        };
        let respect_overage = rule.prop("respectOverage") != Js::Bool(false);
        let all = text(&rule, "action") == Some("all");
        let (pause, resume, paused, until, source) = match all {
            true => ("pause", "resume", "globalPaused", "globalPausedUntil", "globalPauseSource"),
            false => (
                "pauseAutopilot",
                "resumeAutopilot",
                "globalAutopilotPaused",
                "globalAutopilotPausedUntil",
                "globalAutopilotPauseSource",
            ),
        };
        let global = queues.global();
        let by_quota = (global.get(paused) == Some(&json!(true)))
            .then(|| global.get(source) == Some(&json!("quota")));
        let rule = PauseRule { threshold, respect_overage };
        let change = match quota_pause(tightest(quota)?, rule, by_quota, now_millis() as f64) {
            PauseChange::None => return Ok(false),
            PauseChange::PauseUntil(at) => {
                eprintln!(
                    "[Queue] little of an AI plan is left: paused until {}",
                    iso_from_millis(at as i64)
                );
                json!({
                    "queue": null, "op": pause, "args": json!([at]).to_string(),
                    "global": { paused: true, until: at, source: "quota" },
                })
            }
            PauseChange::Resume => {
                eprintln!("[Queue] enough of the AI plans is left: resumed");
                json!({
                    "queue": null, "op": resume, "args": "[]",
                    "global": { paused: false, until: null, source: null },
                })
            }
        };
        queues.answer("queue-change", &change).await.ok_or("not a change of a queue")??;
        Ok(true)
    }
}

fn failed(chat: &str, error: &str) {
    eprintln!("[coc-server] cannot plan the next try of the chat {chat}: {error}");
}

fn helper(rule: &str, args: Value) -> Result<Value, String> {
    shared_helpers::call(rule, &args)
}

/// When the limit resets by the words of `error`.
fn stated_reset(error: &Js, now: f64) -> Result<Option<f64>, String> {
    let Js::Str(error) = error else { return Ok(None) };
    let stated = helper("usageResetAt", json!([error, now]))?;
    // As in `Dec 5, 2026 3:00 PM`.
    let local = |text: &str| {
        let formats = ["%b %d, %Y %I:%M %p", "%b %d, %Y %I:%M:%S %p"];
        let time = formats.iter().find_map(|f| NaiveDateTime::parse_from_str(text, f).ok())?;
        Some(time.and_local_timezone(Local).earliest()?.timestamp_millis() as f64)
    };
    let iso = stated["iso"].as_str().map(date_parse).filter(|at| at.is_finite());
    let date = iso.or_else(|| stated["local"].as_str().and_then(local));
    Ok(date.or_else(|| stated["at"].as_f64()))
}

/// When every used up limit of `provider` has reset.
fn exhausted_reset(provider: &ProviderQuota, now: f64) -> Option<f64> {
    // One that doesn't say how much is left isn't used up.
    let limits = provider.quota_types.iter().filter(|limit| limit.remaining_percentage.is_some());
    let limits = limits.map(|limit| {
        let mut pool = serde_json::to_value(limit).unwrap_or_default();
        let at = limit.reset_date.as_deref().map(date_parse).filter(|at| at.is_finite());
        pool["parsedResetAt"] = json!(at);
        pool
    });
    helper("exhaustedQuotaResetAt", json!([limits.collect::<Vec<_>>(), now])).ok()?.as_f64()
}

/// The limit with the least left of all providers.
fn tightest(quota: &Quota) -> Result<Option<TightestQuota>, String> {
    let whole = serde_json::to_value(quota).map_err(|error| error.to_string())?;
    let found = helper("mostConstrainedQuota", json!([whole, null]))?;
    let (Some(provider), Some(pool)) = (found["provider"].as_u64(), found["pool"].as_u64()) else {
        return Ok(None);
    };
    let limit = &quota.providers[provider as usize].quota_types[pool as usize];
    Ok(Some(TightestQuota {
        remaining: limit.remaining_percentage,
        allowed_when_exhausted: limit.usage_allowed_with_exhausted_quota == Some(true),
        resets_at: limit.reset_date.as_deref().map(date_parse),
    }))
}

#[cfg(test)]
mod tests;
