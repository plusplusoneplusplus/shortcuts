//! N-API binding for the shared agent turn engine (`core::agent_turn`).
//!
//! The state machines take the time from the caller (`Date.now()`), so the
//! TypeScript drivers keep one `setTimeout` to the next deadline and fake
//! timers in tests keep working.

use coc_native_core::agent_turn::{
    stream_errors, AutopilotEvent, AutopilotProgress, TimerKind, TurnTimers, TurnTimersConfig,
};
use napi_derive::napi;

/// One turn's wall-clock, idle and turn-end grace timers. Lengths that are
/// zero, negative or not finite turn that timer off.
#[napi]
pub struct NativeTurnTimers {
    inner: TurnTimers,
}

#[napi]
impl NativeTurnTimers {
    #[napi(constructor)]
    pub fn new(timeout_ms: f64, idle_ms: f64, grace_ms: f64) -> Self {
        Self { inner: TurnTimers::new(TurnTimersConfig { timeout_ms, idle_ms, grace_ms }) }
    }

    /// The idle window in ms, or null when the idle timer is off.
    #[napi(getter)]
    pub fn idle_ms(&self) -> Option<f64> {
        self.inner.idle_ms()
    }

    /// Whether the turn-end grace timer is armed.
    #[napi(getter)]
    pub fn grace_armed(&self) -> bool {
        self.inner.grace_armed()
    }

    /// Arm the wall-clock cap and the idle window.
    #[napi]
    pub fn start(&mut self, now: f64) {
        self.inner.start(now);
    }

    /// Provider activity: restart the idle window.
    #[napi]
    pub fn activity(&mut self, now: f64) {
        self.inner.activity(now);
    }

    /// `turn_end`: arm the grace timer unless it is armed.
    #[napi]
    pub fn turn_end(&mut self, now: f64) {
        self.inner.turn_end(now);
    }

    /// `turn_start`: cancel the grace timer.
    #[napi]
    pub fn turn_start(&mut self) {
        self.inner.turn_start();
    }

    /// Clear every timer for good.
    #[napi]
    pub fn dispose(&mut self) {
        self.inner.dispose();
    }

    /// The earliest armed deadline (same clock as the times passed in).
    #[napi]
    pub fn next_deadline(&self) -> Option<f64> {
        self.inner.next_deadline()
    }

    /// Take the timers due at `now`, earliest first: `timeout`, `idle`, `grace`.
    /// Call `idleFired` for an `idle`.
    #[napi(ts_return_type = "Array<'timeout' | 'idle' | 'grace'>")]
    pub fn take_due(&mut self, now: f64) -> Vec<&'static str> {
        self.inner
            .take_due(now)
            .into_iter()
            .map(|kind| match kind {
                TimerKind::Timeout => "timeout",
                TimerKind::Idle => "idle",
                TimerKind::Grace => "grace",
            })
            .collect()
    }

    /// After an idle fire: true when the turn is idle; false when it was
    /// suppressed (a fresh window started) or the timers are disposed.
    #[napi]
    pub fn idle_fired(&mut self, now: f64, suppressed: bool) -> bool {
        self.inner.idle_fired(now, suppressed)
    }
}

/// One Autopilot request's progress: decides when nudged turns stopped
/// making progress.
#[napi]
pub struct NativeAutopilotProgress {
    inner: AutopilotProgress,
}

#[napi]
impl NativeAutopilotProgress {
    #[napi(constructor)]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Self { inner: AutopilotProgress::new() }
    }

    #[napi(getter)]
    pub fn continuations(&self) -> u32 {
        self.inner.continuations()
    }

    /// Feed one session event. `subAgent`: the event has a `parentToolCallId`;
    /// `continuation`: `data.isAutopilotContinuation === true`; `toolRequests`:
    /// `data.toolRequests` is a non-empty array. Returns the stop reason the
    /// first time continuations must be switched off.
    #[napi(ts_return_type = "'repeat-continuation' | 'text-only-continuation' | null")]
    pub fn observe(
        &mut self,
        event_type: String,
        sub_agent: bool,
        continuation: bool,
        tool_requests: bool,
    ) -> Option<&'static str> {
        let event = match event_type.as_str() {
            "user.message" => AutopilotEvent::UserMessage { continuation },
            "tool.execution_start" => AutopilotEvent::ToolStart,
            "assistant.message" => AutopilotEvent::AssistantMessage { tool_requests },
            _ => AutopilotEvent::Other,
        };
        self.inner.observe(event, sub_agent).map(|stop| stop.as_str())
    }
}

/// Whether an error message says the agent's JSON-RPC stream is gone
/// (broken pipe, reset, destroyed stream).
#[napi]
pub fn is_agent_stream_destroyed(message: String) -> bool {
    stream_errors::is_stream_destroyed(&message)
}

/// Whether an error message says the agent's JSON-RPC connection was disposed.
#[napi]
pub fn is_agent_connection_disposed(message: String) -> bool {
    stream_errors::is_connection_disposed(&message)
}
