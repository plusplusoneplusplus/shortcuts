//! Deadline bookkeeping for polling a tunnel's `/api/health` until it
//! answers. The shell runs the requests and sleeps; this decides how long
//! each request may take, whether to poll again, and the timeout text.

use crate::devtunnel::js::number_string;

#[derive(Clone, Debug)]
pub struct HealthWait {
    label: String,
    timeout_ms: f64,
    request_timeout_ms: f64,
    deadline: f64,
    last_error: String,
}

impl HealthWait {
    pub fn new(label: &str, timeout_ms: f64, request_timeout_ms: f64, now: f64) -> Self {
        Self {
            label: label.into(),
            timeout_ms,
            request_timeout_ms,
            deadline: now + timeout_ms,
            last_error: String::new(),
        }
    }

    /// The time budget of the next request, or `None` once the deadline has
    /// passed. A request over a WAN relay can outlast the poll interval, so
    /// the budget is the request timeout bounded by the time left (at least 1).
    pub fn next_attempt(&self, now: f64) -> Option<f64> {
        if now > self.deadline {
            return None;
        }
        Some(1f64.max(self.request_timeout_ms.min(self.deadline - now)))
    }

    /// A request threw; its message becomes the timeout detail.
    pub fn record_error(&mut self, message: &str) {
        self.last_error = message.into();
    }

    /// Whether to sleep and poll again after an unhealthy answer.
    pub fn should_poll_again(&self, now: f64) -> bool {
        now < self.deadline
    }

    pub fn timeout_message(&self) -> String {
        let base = format!(
            "{} did not become healthy within {}ms",
            self.label,
            number_string(self.timeout_ms)
        );
        if self.last_error.is_empty() {
            base
        } else {
            format!("{base}: {}", self.last_error)
        }
    }

    pub fn cancelled_message(&self) -> String {
        format!("{} health wait cancelled", self.label)
    }
}
