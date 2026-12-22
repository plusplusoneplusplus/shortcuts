//! Completion notices of jobs started from a chat.

use super::status::slice;

/// How a noticed job relates to compaction.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Operation {
    Job,
    Compaction,
    AutoCompaction,
}

/// `<repo> · <title> · ✅`. The bridge escapes it.
pub fn notice_line(repo: &str, title: &str, operation: Operation, status: &str) -> String {
    let kind = match operation {
        Operation::Job => "",
        Operation::Compaction => " · Compaction",
        Operation::AutoCompaction => " · Auto-compaction",
    };
    let emoji = match status {
        "completed" => "✅",
        "failed" => "❌",
        "cancelled" => "⏹",
        _ => "⏳",
    };
    format!("{repo} · {}{kind} · {emoji}", slice(title, 80))
}

/// What is known of an automatic compaction.
#[derive(Clone, Debug, Default)]
pub struct AutoCompaction {
    pub status: String,
    /// Whether it began before this notice.
    pub started: bool,
    pub messages_removed: Option<f64>,
    pub tokens_removed: Option<f64>,
    /// The recorded outcome for the response that triggered it.
    pub outcome: Option<String>,
    /// Whether repeated failures paused automatic compaction.
    pub paused: bool,
}

/// The notice detail of an automatic compaction: fixed wording and counts,
/// never the summary, an error or history.
pub fn auto_compaction_detail(run: &AutoCompaction) -> String {
    const PAUSED: &str = " Auto-compact is paused after repeated failures.";
    let outcome = run.outcome.as_deref();
    let paused = if run.paused { PAUSED } else { "" };
    match run.status.as_str() {
        "running" => {
            "Compacting context automatically. New messages will wait until it finishes.".into()
        }
        "cancelled" if run.started => {
            "Automatic compaction was cancelled. Waiting messages will continue.".into()
        }
        "cancelled" => "Queued automatic compaction was cancelled before it started. \
                        Waiting messages will continue."
            .into(),
        "failed" if outcome == Some("unsupported") => {
            "Automatic compaction is not supported for this provider and is paused. \
             Waiting messages will continue."
                .into()
        }
        "failed" => {
            let paused = if outcome == Some("failed") { paused } else { "" };
            format!("Automatic compaction failed. Waiting messages will continue.{paused}")
        }
        _ => {
            let count = |value: Option<f64>| {
                value.filter(|v| v.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(v))
            };
            let messages = count(run.messages_removed)
                .map(|n| format!("removed {n} message{}", if n == 1.0 { "" } else { "s" }));
            let tokens = count(run.tokens_removed).map(|n| format!("freed ~{n} tokens"));
            let parts: Vec<String> = messages.into_iter().chain(tokens).collect();
            let counts =
                if parts.is_empty() { String::new() } else { format!(" — {}", parts.join(", ")) };
            let insufficient = if outcome == Some("insufficient") {
                format!(" Context is still above the auto-compact threshold.{paused}")
            } else {
                String::new()
            };
            format!("Context compacted automatically{counts}.{insufficient}")
        }
    }
}
