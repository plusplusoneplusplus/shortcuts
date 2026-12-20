use coc_native_core::forge_queue;
use napi_derive::napi;

#[napi]
pub fn forge_queue_build_follow_prompt(
    prompt_content: Option<String>,
    prompt_file_path: Option<String>,
    plan_file_path: Option<String>,
    additional_context: Option<String>,
) -> String {
    forge_queue::build_follow_prompt_text(
        prompt_content.as_deref(),
        prompt_file_path.as_deref(),
        plan_file_path.as_deref(),
        additional_context.as_deref(),
    )
}

#[napi]
pub fn forge_queue_is_valid_pause_hours(value: f64) -> bool {
    forge_queue::is_valid_pause_duration_hours(value)
}

#[napi]
pub fn forge_queue_is_valid_task_delay(value: f64) -> bool {
    forge_queue::is_valid_task_delay_minutes(value)
}

#[napi]
pub fn forge_queue_to_process_id(task_id: String) -> String {
    forge_queue::to_queue_process_id(&task_id)
}

#[napi]
pub fn forge_queue_to_task_id(process_id: String) -> Option<String> {
    forge_queue::to_task_id(&process_id)
}

#[napi]
pub fn forge_queue_is_process_id(id: String) -> bool {
    forge_queue::is_queue_process_id(&id)
}

#[napi]
pub fn forge_queue_ensure_process_id(id: String) -> String {
    forge_queue::ensure_queue_process_id(&id)
}
