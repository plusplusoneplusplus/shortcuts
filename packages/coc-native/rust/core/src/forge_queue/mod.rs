//! Pure rules from forge's `src/queue`: follow-prompt text, pause and delay
//! limits, and queue process ids; the executor's concurrency slots, cancel
//! marks and failure rules (`executor`); and the repository registry's keys
//! (`registry`). The queue state itself lives in `queue_state`.

use crate::forge_utils::js_trim;

pub mod executor;
pub mod registry;

pub const MAX_PAUSE_DURATION_HOURS: f64 = 24.0;
pub const MAX_TASK_DELAY_MINUTES: f64 = 1440.0;
pub const QUEUE_PROCESS_PREFIX: &str = "queue_";

/// JS falsy strings (`undefined`, `null`, empty) are `None` or empty here.
pub fn build_follow_prompt_text(
    prompt_content: Option<&str>,
    prompt_file_path: Option<&str>,
    plan_file_path: Option<&str>,
    additional_context: Option<&str>,
) -> String {
    let plan = plan_file_path.filter(|p| !p.is_empty());
    let mut full = match prompt_content.filter(|c| !c.is_empty()) {
        Some(content) => match plan {
            Some(plan) => format!("{content} {plan}"),
            None => content.to_string(),
        },
        None => js_trim(&format!(
            "Follow the instruction {}. {}",
            prompt_file_path.unwrap_or("undefined"),
            plan.unwrap_or("")
        ))
        .to_string(),
    };
    if let Some(extra) = additional_context {
        let extra = js_trim(extra);
        if !extra.is_empty() {
            full.push_str("\n\nAdditional context: ");
            full.push_str(extra);
        }
    }
    full
}

/// Finite number in (0, 24].
pub fn is_valid_pause_duration_hours(value: f64) -> bool {
    value.is_finite() && value > 0.0 && value <= MAX_PAUSE_DURATION_HOURS
}

/// Integer in [1, 1440].
pub fn is_valid_task_delay_minutes(value: f64) -> bool {
    value.is_finite() && value.fract() == 0.0 && (1.0..=MAX_TASK_DELAY_MINUTES).contains(&value)
}

pub fn to_queue_process_id(task_id: &str) -> String {
    format!("{QUEUE_PROCESS_PREFIX}{task_id}")
}

/// `None` when the prefix is missing.
pub fn to_task_id(process_id: &str) -> Option<String> {
    process_id.strip_prefix(QUEUE_PROCESS_PREFIX).map(str::to_string)
}

pub fn is_queue_process_id(id: &str) -> bool {
    id.starts_with(QUEUE_PROCESS_PREFIX)
}

pub fn ensure_queue_process_id(id: &str) -> String {
    if is_queue_process_id(id) {
        id.to_string()
    } else {
        to_queue_process_id(id)
    }
}
