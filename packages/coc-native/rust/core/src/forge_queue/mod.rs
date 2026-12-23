//! Pure rules from forge's `src/queue`: follow-prompt text, pause and delay
//! limits (with the `RangeError` messages a value outside them gets, and a
//! timed freeze's deadline), and queue process ids; the executor's concurrency slots, cancel
//! marks and failure rules (`executor`); and the repository registry's keys
//! (`registry`). The queue state itself lives in `queue_state`.

use crate::forge_utils::js_trim;
use crate::storage_snapshot::json::number_to_string;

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

/// When a task frozen at `now` for `hours` thaws: `None` for an indefinite
/// freeze (no `hours`). `Err` is the `RangeError` message for hours outside
/// (0, 24]; a value that is not a number arrives as `NaN`. Pinned by
/// `tests/fixtures/queue_edits/golden.json`.
pub fn freeze_until(hours: Option<f64>, now: f64) -> Result<Option<f64>, String> {
    let Some(hours) = hours else {
        return Ok(None);
    };
    if !is_valid_pause_duration_hours(hours) {
        return Err(format!(
            "durationHours must be a number greater than 0 and at most {}",
            number_to_string(MAX_PAUSE_DURATION_HOURS)
        ));
    }
    // `Date.now() + durationHours * 60 * 60 * 1000`, in that order.
    Ok(Some(now + hours * 60.0 * 60.0 * 1000.0))
}

/// `Err` is the `RangeError` message for a cooldown that is neither off
/// (`None`, JavaScript's `null`) nor whole minutes in [1, 1440]; a value
/// that is not a number (`undefined` included) arrives as `NaN`.
pub fn check_task_delay_minutes(minutes: Option<f64>) -> Result<(), String> {
    match minutes {
        Some(minutes) if !is_valid_task_delay_minutes(minutes) => Err(format!(
            "Task delay must be an integer between 1 and {} minutes, or null",
            number_to_string(MAX_TASK_DELAY_MINUTES)
        )),
        _ => Ok(()),
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn freezes_and_cooldowns_outside_the_limits_are_range_errors() {
        assert_eq!(freeze_until(None, 5.0), Ok(None));
        assert_eq!(freeze_until(Some(0.5), 1000.0), Ok(Some(1_801_000.0)));
        let freeze = "durationHours must be a number greater than 0 and at most 24";
        for hours in [0.0, -1.0, 24.5, f64::NAN, f64::INFINITY] {
            assert_eq!(freeze_until(Some(hours), 0.0), Err(freeze.to_owned()));
        }
        let delay = "Task delay must be an integer between 1 and 1440 minutes, or null";
        assert_eq!(check_task_delay_minutes(None), Ok(()));
        assert_eq!(check_task_delay_minutes(Some(1440.0)), Ok(()));
        for minutes in [0.0, 1.5, 1441.0, f64::NAN] {
            assert_eq!(check_task_delay_minutes(Some(minutes)), Err(delay.to_owned()));
        }
    }
}
