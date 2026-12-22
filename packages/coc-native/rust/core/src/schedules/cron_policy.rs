//! What a cron tick does, and how ticks and user actions change a cron.
//!
//! Ported from coc's `CronExecutor` and cron ops. Instants arrive as epoch
//! milliseconds the caller parsed with `Date` rules (`NaN` for an invalid
//! date) and leave as `toISOString` text. Timers, the queue and events stay
//! in TypeScript.

use super::iso_from_ms;
use crate::store::cron::CronRecord;

/// Failed ticks in a row before a cron pauses itself.
pub const MAX_CONSECUTIVE_FAILURES: f64 = 3.0;
/// Cron ticks a process may take in a row before its crons pause; a message
/// from the user resets the count.
pub const MAX_CONSECUTIVE_WAKEUPS_PER_PROCESS: f64 = 100.0;

/// The state a tick decides on.
#[derive(Clone, Debug, PartialEq)]
pub struct CronTickInput {
    pub status: String,
    pub expires_at_ms: f64,
    pub now_ms: f64,
    /// Ticks this process took in a row.
    pub wakeup_count: f64,
    /// Whether the process already has a cron tick queued or running.
    pub inflight: bool,
    /// The process's status, `None` when the process is unknown.
    pub process_status: Option<String>,
}

/// What a tick does, in the order the guards run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CronTickAction {
    /// The cron is not active: nothing happens.
    SkipInactive,
    /// The cron is past its expiry: mark it expired.
    Expire,
    /// Pause the cron with this reason.
    Pause(String),
    /// Skip this tick and try again after a full interval.
    Reschedule(CronSkipReason),
    /// Enqueue the follow-up turn.
    Enqueue,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CronSkipReason {
    /// The process already has a cron tick in flight.
    Inflight,
    /// The process is running a turn.
    ProcessRunning,
}

/// `Date.now() >= expiresAt`; an invalid expiry never expires.
pub fn cron_expired(expires_at_ms: f64, now_ms: f64) -> bool {
    now_ms >= expires_at_ms
}

pub fn cron_tick_action(input: &CronTickInput) -> CronTickAction {
    if input.status != "active" {
        return CronTickAction::SkipInactive;
    }
    if cron_expired(input.expires_at_ms, input.now_ms) {
        return CronTickAction::Expire;
    }
    if input.wakeup_count >= MAX_CONSECUTIVE_WAKEUPS_PER_PROCESS {
        return CronTickAction::Pause(format!(
            "auto-paused: {MAX_CONSECUTIVE_WAKEUPS_PER_PROCESS} consecutive wakeups on process"
        ));
    }
    if input.inflight {
        return CronTickAction::Reschedule(CronSkipReason::Inflight);
    }
    match input.process_status.as_deref() {
        Some(status @ ("cancelled" | "failed")) => {
            CronTickAction::Pause(format!("auto-paused: process {status}"))
        }
        Some("running") => CronTickAction::Reschedule(CronSkipReason::ProcessRunning),
        _ => CronTickAction::Enqueue,
    }
}

/// Pause a cron: no next tick until it resumes.
pub fn pause_cron(cron: &mut CronRecord, reason: &str) {
    cron.status = "paused".to_owned();
    cron.paused_reason = Some(reason.to_owned());
    cron.next_tick_at = None;
}

/// Pause a cron the user asked to pause; only an active cron can.
pub fn pause_active_cron(cron: &mut CronRecord, reason: &str) -> Result<(), String> {
    if cron.status != "active" {
        return Err(format!("Cannot pause cron in status: {}", cron.status));
    }
    pause_cron(cron, reason);
    Ok(())
}

pub fn expire_cron(cron: &mut CronRecord) {
    cron.status = "expired".to_owned();
    cron.next_tick_at = None;
}

pub fn cancel_cron(cron: &mut CronRecord) {
    cron.status = "cancelled".to_owned();
    cron.next_tick_at = None;
}

/// What happened when a tick finished.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CronTickOutcome {
    /// The cron stopped being active meanwhile: nothing changes.
    Ignored,
    /// Too many failures in a row: the cron is now paused.
    Paused,
    /// Schedule the next tick.
    Reschedule,
}

/// Count a finished tick: a success resets the failure streak and records the
/// tick at `now_ms`; the third failure in a row pauses the cron.
pub fn complete_cron_tick(
    cron: &mut CronRecord,
    success: bool,
    now_ms: f64,
) -> Result<CronTickOutcome, String> {
    if cron.status != "active" {
        return Ok(CronTickOutcome::Ignored);
    }
    if success {
        cron.consecutive_failures = 0.0;
        cron.tick_count += 1.0;
        cron.last_tick_at = Some(iso_from_ms(now_ms)?);
        return Ok(CronTickOutcome::Reschedule);
    }
    cron.consecutive_failures += 1.0;
    if cron.consecutive_failures >= MAX_CONSECUTIVE_FAILURES {
        pause_cron(cron, &format!("auto-paused: {MAX_CONSECUTIVE_FAILURES} consecutive failures"));
        return Ok(CronTickOutcome::Paused);
    }
    Ok(CronTickOutcome::Reschedule)
}

/// What resuming a cron did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CronResume {
    /// Active again, next tick one interval from now.
    Resumed,
    /// Past its expiry: now expired, with this error for the caller.
    Expired(String),
    /// Not paused: unchanged, with this error.
    Refused(String),
}

pub fn resume_cron(
    cron: &mut CronRecord,
    now_ms: f64,
    expires_at_ms: f64,
) -> Result<CronResume, String> {
    if cron.status != "paused" {
        return Ok(CronResume::Refused(format!("Cannot resume cron in status: {}", cron.status)));
    }
    if cron_expired(expires_at_ms, now_ms) {
        expire_cron(cron);
        return Ok(CronResume::Expired("Cron has expired and cannot be resumed".to_owned()));
    }
    let next = iso_from_ms(now_ms + cron.interval_ms)?;
    cron.status = "active".to_owned();
    cron.paused_reason = None;
    cron.consecutive_failures = 0.0;
    cron.next_tick_at = Some(next);
    Ok(CronResume::Resumed)
}

/// How long to wait before a wakeup fires: until `fires_at_ms`, and not at
/// all when that is past or invalid.
pub fn wakeup_delay_ms(fires_at_ms: f64, now_ms: f64) -> f64 {
    if fires_at_ms.is_nan() {
        return 0.0;
    }
    let delay = fires_at_ms - now_ms;
    if delay < 0.0 {
        0.0
    } else {
        delay
    }
}

/// A new wakeup's `createdAt` and `firesAt`.
pub fn wakeup_times(now_ms: f64, delay_ms: f64) -> Result<(String, String), String> {
    Ok((iso_from_ms(now_ms)?, iso_from_ms(now_ms + delay_ms)?))
}
