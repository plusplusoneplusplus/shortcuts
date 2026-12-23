//! Which running queue tasks are stale (was the logic of coc's
//! `server/processes/stale-task-detector.ts`).
//!
//! A task is past its timeout once it has run longer than its configured
//! timeout (the default when it has none), and stale once it has also run
//! through the grace period. A zero timeout is unlimited.

/// One running task as the detector reads it.
#[derive(Clone, Copy, Debug)]
pub struct RunningTask {
    /// `startedAt`; a missing or zero start is never stale.
    pub started_at: Option<f64>,
    /// `config.timeoutMs` when it is set (not null or undefined).
    pub timeout_ms: Option<f64>,
}

/// What a detection pass does with a task.
#[derive(Clone, Debug, PartialEq)]
pub enum StaleVerdict {
    /// Within its timeout, unlimited, or not started.
    Ok,
    /// Past its timeout, still within the grace period: mark it stale.
    PastTimeout,
    /// Past timeout plus grace: force-fail it with this error.
    Stale { error: String, elapsed: String },
}

/// Judge one task at `now`.
pub fn stale_verdict(
    task: RunningTask,
    now: f64,
    default_timeout_ms: f64,
    grace_period_ms: f64,
) -> StaleVerdict {
    let Some(started_at) = task.started_at.filter(|s| *s != 0.0 && !s.is_nan()) else {
        return StaleVerdict::Ok;
    };
    let timeout = task.timeout_ms.unwrap_or(default_timeout_ms);
    if timeout == 0.0 {
        return StaleVerdict::Ok;
    }
    let threshold = timeout + grace_period_ms;
    let elapsed = now - started_at;
    if elapsed > threshold {
        let error = format!(
            "Task stale — running for {}, exceeded timeout ({}) + grace period ({})",
            format_duration(elapsed),
            format_duration(timeout),
            format_duration(grace_period_ms)
        );
        return StaleVerdict::Stale { error, elapsed: format_duration(elapsed) };
    }
    if elapsed > timeout {
        return StaleVerdict::PastTimeout;
    }
    StaleVerdict::Ok
}

fn js_int(n: f64) -> String {
    crate::canvas::js::number_string(n)
}

/// Milliseconds as `5m 30s` / `2h 15m`.
pub fn format_duration(ms: f64) -> String {
    let seconds = (ms / 1000.0).floor();
    if seconds < 60.0 {
        return format!("{}s", js_int(seconds));
    }
    let minutes = (seconds / 60.0).floor();
    let remain_sec = seconds % 60.0;
    if minutes < 60.0 {
        return format!("{}m {}s", js_int(minutes), js_int(remain_sec));
    }
    let hours = (minutes / 60.0).floor();
    format!("{}h {}m", js_int(hours), js_int(minutes % 60.0))
}
