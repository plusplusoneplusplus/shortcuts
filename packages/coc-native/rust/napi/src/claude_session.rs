//! N-API binding for Claude session operations outside a turn
//! (`coc_native_core::claude::{fork_store, quota}`, `turn::context_snapshot`).
//!
//! `NativeClaudeForkStore` records rewinds and forks for the Claude Code CLI
//! to write on the next run (file IO on a blocking worker); the functions map
//! plan usage and `get_context_usage` replies onto CoC's shapes.

use std::path::PathBuf;

use coc_native_core::claude::{
    account_info_quota, context_snapshot, oauth_usage_quota, rate_limit_quota, ForkStore,
    PendingFork, QuotaSnapshot, ResumeOptions,
};
use coc_native_core::transcripts::json::Json;
use napi::{Error, Result, Status};
use napi_derive::napi;

/// A fork the CLI has not written yet.
#[napi(object)]
pub struct ClaudePendingFork {
    pub source_session_id: String,
    /// Keep the source history up to and including this transcript entry;
    /// absent: all of it.
    pub resume_session_at: Option<String>,
    /// ISO time; absent when recording: now.
    pub created_at: Option<String>,
}

/// How a run on a session id resumes it: `resume` alone, or the CLI's fork
/// flags (`forkSession`, `resumeSessionAt`, `sessionId`).
#[napi(object)]
pub struct ClaudeResumeOptions {
    pub resume: String,
    pub fork_session: Option<bool>,
    pub resume_session_at: Option<String>,
    pub session_id: Option<String>,
}

/// What a rewind will do: the fork to record and how many messages it drops.
#[napi(object)]
pub struct ClaudeRewindPlan {
    pub fork: ClaudePendingFork,
    pub events_removed: u32,
}

/// One quota window (`IAccountQuotaSnapshot`).
#[napi(object)]
pub struct ClaudeQuotaSnapshot {
    pub is_unlimited_entitlement: bool,
    pub entitlement_requests: f64,
    pub used_requests: f64,
    pub usage_allowed_with_exhausted_quota: bool,
    pub remaining_percentage: f64,
    pub overage: f64,
    pub reset_date: Option<String>,
}

/// A quota window and the key it goes under in `quotaSnapshots`.
#[napi(object)]
pub struct ClaudeQuotaEntry {
    pub key: String,
    pub snapshot: ClaudeQuotaSnapshot,
}

/// The context fields of `TokenUsage` a `get_context_usage` reply carries.
#[napi(object)]
pub struct ClaudeContextSnapshot {
    pub token_limit: Option<f64>,
    pub current_tokens: Option<f64>,
    pub system_tokens: Option<f64>,
    pub tool_definitions_tokens: Option<f64>,
    pub conversation_tokens: Option<f64>,
}

impl From<PendingFork> for ClaudePendingFork {
    fn from(fork: PendingFork) -> Self {
        Self {
            source_session_id: fork.source_session_id,
            resume_session_at: fork.resume_session_at,
            created_at: Some(fork.created_at).filter(|at| !at.is_empty()),
        }
    }
}

impl From<ResumeOptions> for ClaudeResumeOptions {
    fn from(options: ResumeOptions) -> Self {
        Self {
            resume: options.resume,
            fork_session: options.fork_session.then_some(true),
            resume_session_at: options.resume_session_at,
            session_id: options.session_id,
        }
    }
}

fn entries(snapshots: Vec<(String, QuotaSnapshot)>) -> Vec<ClaudeQuotaEntry> {
    snapshots
        .into_iter()
        .map(|(key, snap)| ClaudeQuotaEntry {
            key,
            snapshot: ClaudeQuotaSnapshot {
                is_unlimited_entitlement: false,
                entitlement_requests: QuotaSnapshot::ENTITLEMENT_REQUESTS,
                used_requests: snap.used_requests,
                usage_allowed_with_exhausted_quota: snap.usage_allowed_with_exhausted_quota,
                remaining_percentage: snap.remaining_percentage,
                overage: snap.overage,
                reset_date: snap.reset_date,
            },
        })
        .collect()
}

fn value(text: &str, what: &str) -> Result<serde_json::Value> {
    serde_json::from_str(text)
        .map_err(|_| Error::new(Status::InvalidArg, format!("{what} is not JSON")))
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T> {
    napi::tokio::task::spawn_blocking(work)
        .await
        .map_err(|error| Error::from_reason(format!("Claude fork store worker failed: {error}")))
}

/// Pending Claude forks under `<cocHome>/claude/forks`, transcripts under
/// `<claudeConfigDir>/projects`.
#[napi]
pub struct NativeClaudeForkStore {
    inner: ForkStore,
}

#[napi]
impl NativeClaudeForkStore {
    #[napi(constructor)]
    pub fn new(coc_home: String, claude_config_dir: String) -> Self {
        Self { inner: ForkStore::new(PathBuf::from(coc_home), PathBuf::from(claude_config_dir)) }
    }

    /// The session's transcript in any project folder, or `null`.
    #[napi]
    pub async fn transcript_path(&self, session_id: String) -> Result<Option<String>> {
        let store = self.inner.clone();
        let path = blocking(move || store.transcript_path(&session_id)).await?;
        Ok(path.map(|path| path.to_string_lossy().into_owned()))
    }

    /// The fork still to be written for the session; a record whose
    /// transcript now exists is removed.
    #[napi]
    pub async fn pending(&self, session_id: String) -> Result<Option<ClaudePendingFork>> {
        let store = self.inner.clone();
        Ok(blocking(move || store.pending(&session_id)).await?.map(Into::into))
    }

    /// How a run on the session resumes it.
    #[napi]
    pub async fn resume_options(&self, session_id: String) -> Result<ClaudeResumeOptions> {
        let store = self.inner.clone();
        Ok(blocking(move || store.resume_options(&session_id)).await?.into())
    }

    /// Record a fork of the session (all of it, or up to `resumeSessionAt`)
    /// and return the new id.
    #[napi]
    pub async fn fork(
        &self,
        session_id: String,
        resume_session_at: Option<String>,
    ) -> Result<String> {
        let store = self.inner.clone();
        blocking(move || store.fork(&session_id, resume_session_at.as_deref()))
            .await?
            .map_err(Error::from_reason)
    }

    /// Plan a rewind that drops `eventId` (a user message) and what follows.
    #[napi]
    pub async fn plan_rewind(
        &self,
        session_id: String,
        event_id: String,
    ) -> Result<ClaudeRewindPlan> {
        let store = self.inner.clone();
        let plan = blocking(move || store.plan_rewind(&session_id, &event_id))
            .await?
            .map_err(Error::from_reason)?;
        Ok(ClaudeRewindPlan { fork: plan.fork.into(), events_removed: plan.events_removed })
    }

    /// Store a fork under a new session id and return that id.
    #[napi]
    pub async fn record(&self, fork: ClaudePendingFork) -> Result<String> {
        let store = self.inner.clone();
        let fork = PendingFork {
            source_session_id: fork.source_session_id,
            resume_session_at: fork.resume_session_at,
            created_at: fork.created_at.unwrap_or_default(),
        };
        blocking(move || store.record(fork)).await?.map_err(Error::from_reason)
    }
}

/// A `rate_limit_event`'s `rate_limit_info` (JSON text) as one quota window.
#[napi]
pub fn claude_rate_limit_quota(info_json: String) -> Result<Vec<ClaudeQuotaEntry>> {
    Ok(entries(rate_limit_quota(&value(&info_json, "rate limit info")?)))
}

/// The account info (JSON text) as a full, unused quota window.
#[napi]
pub fn claude_account_info_quota(info_json: String) -> Result<Vec<ClaudeQuotaEntry>> {
    Ok(entries(account_info_quota(&value(&info_json, "account info")?)))
}

/// The OAuth usage endpoint's reply (JSON text) as its `five_hour` and
/// `seven_day` windows.
#[napi]
pub fn claude_oauth_usage_quota(usage_json: String) -> Result<Vec<ClaudeQuotaEntry>> {
    Ok(entries(oauth_usage_quota(&value(&usage_json, "OAuth usage")?)))
}

/// The context fields of a `get_context_usage` reply (JSON text), or `null`
/// when it carries none.
#[napi]
pub fn claude_context_snapshot(context_json: String) -> Result<Option<ClaudeContextSnapshot>> {
    let context = Json::parse(&context_json)
        .ok_or_else(|| Error::new(Status::InvalidArg, "context usage is not JSON".to_string()))?;
    Ok(context_snapshot(&context).map(|fields| {
        let get = |key: &str| fields.iter().find(|(name, _)| name == key).map(|(_, value)| *value);
        ClaudeContextSnapshot {
            token_limit: get("tokenLimit"),
            current_tokens: get("currentTokens"),
            system_tokens: get("systemTokens"),
            tool_definitions_tokens: get("toolDefinitionsTokens"),
            conversation_tokens: get("conversationTokens"),
        }
    }))
}
