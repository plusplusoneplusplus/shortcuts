//! Reconnect backoff and the `COC_DEVTUNNEL_*` duration settings.

use super::js::{js_trim, regex, round, test};

/// Exponential-backoff floor for reconnects: 2 s.
pub const BACKOFF_BASE_MS: f64 = 2_000.0;
/// Exponential-backoff ceiling: 2 minutes.
pub const BACKOFF_CAP_MS: f64 = 120_000.0;
/// Jitter applied to each delay: ±20%.
pub const BACKOFF_JITTER: f64 = 0.2;

/// A duration knob read from the environment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DurationSetting {
    /// `COC_DEVTUNNEL_CLI_TIMEOUT_SEC`, default 30 s.
    CliTimeout,
    /// `COC_DEVTUNNEL_URL_TIMEOUT` (seconds), default 30 s.
    UrlTimeout,
    /// `COC_DEVTUNNEL_RESTART_INTERVAL_HOURS`, default 6 h. No off switch.
    RestartInterval,
    /// `COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC`, default 60 s.
    LivenessInterval,
}

impl DurationSetting {
    pub fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "cli-timeout" => Self::CliTimeout,
            "url-timeout" => Self::UrlTimeout,
            "restart-interval" => Self::RestartInterval,
            "liveness-interval" => Self::LivenessInterval,
            _ => return None,
        })
    }

    /// The environment variable that overrides it.
    pub fn env_var(self) -> &'static str {
        match self {
            Self::CliTimeout => "COC_DEVTUNNEL_CLI_TIMEOUT_SEC",
            Self::UrlTimeout => "COC_DEVTUNNEL_URL_TIMEOUT",
            Self::RestartInterval => "COC_DEVTUNNEL_RESTART_INTERVAL_HOURS",
            Self::LivenessInterval => "COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC",
        }
    }

    /// `value * unit` in the TypeScript's evaluation order, so huge values
    /// round the same way.
    fn scale(self, value: f64) -> f64 {
        match self {
            Self::RestartInterval => value * 60.0 * 60.0 * 1000.0,
            _ => value * 1000.0,
        }
    }

    fn default_ms(self) -> f64 {
        match self {
            Self::CliTimeout | Self::UrlTimeout => 30_000.0,
            Self::RestartInterval => 6.0 * 60.0 * 60.0 * 1000.0,
            Self::LivenessInterval => 60_000.0,
        }
    }

    /// The duration in milliseconds for the variable's raw value: a positive
    /// integer (after trimming) scales the unit; anything else is the default.
    pub fn resolve_ms(self, raw: Option<&str>) -> f64 {
        positive_integer_setting(raw).map_or(self.default_ms(), |value| self.scale(value))
    }
}

/// `raw?.trim()` when it matches `/^[1-9][0-9]*$/`, as a number.
pub fn positive_integer_setting(raw: Option<&str>) -> Option<f64> {
    let trimmed = js_trim(raw?);
    if trimmed.is_empty() || !test(&regex("^[1-9][0-9]*$", ""), trimmed) {
        return None;
    }
    trimmed.parse().ok()
}

/// The backoff delay (ms) for reconnect attempt `index` (0-based): 2 s, 4 s,
/// 8 s, … up to the 2-minute cap. `random` (a `[0, 1)` sample) applies ±20%
/// jitter; `0.5` is the exact delay. Never exceeds the cap.
pub fn compute_backoff_ms(index: f64, random: f64) -> f64 {
    let safe = if index.is_finite() && index > 0.0 { index.floor().min(30.0) } else { 0.0 };
    let raw = (BACKOFF_BASE_MS * 2f64.powf(safe)).min(BACKOFF_CAP_MS);
    let r = if random.is_finite() { random.clamp(0.0, 1.0) } else { 0.5 };
    let jittered = raw * (1.0 - BACKOFF_JITTER + 2.0 * BACKOFF_JITTER * r);
    round(jittered).min(BACKOFF_CAP_MS)
}
