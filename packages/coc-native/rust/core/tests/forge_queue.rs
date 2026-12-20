use coc_native_core::forge_queue::*;

#[test]
fn follow_prompt_matches_the_old_formats() {
    assert_eq!(build_follow_prompt_text(Some("go"), None, Some("p.md"), None), "go p.md");
    assert_eq!(build_follow_prompt_text(Some("go"), None, None, None), "go");
    assert_eq!(
        build_follow_prompt_text(None, Some("f.md"), Some("p.md"), Some("  more \n")),
        "Follow the instruction f.md. p.md\n\nAdditional context: more"
    );
    assert_eq!(
        build_follow_prompt_text(None, Some("f.md"), None, Some("  ")),
        "Follow the instruction f.md."
    );
    assert_eq!(
        build_follow_prompt_text(Some(""), None, None, None),
        "Follow the instruction undefined."
    );
}

#[test]
fn limits() {
    assert!(is_valid_pause_duration_hours(0.5) && is_valid_pause_duration_hours(24.0));
    assert!(!is_valid_pause_duration_hours(0.0) && !is_valid_pause_duration_hours(f64::NAN));
    assert!(!is_valid_pause_duration_hours(24.1));
    assert!(is_valid_task_delay_minutes(1440.0) && !is_valid_task_delay_minutes(1.5));
    assert!(!is_valid_task_delay_minutes(0.0) && !is_valid_task_delay_minutes(f64::INFINITY));
}

#[test]
fn process_ids() {
    assert_eq!(to_queue_process_id("a"), "queue_a");
    assert_eq!(to_task_id("queue_a"), Some("a".into()));
    assert_eq!(to_task_id("a"), None);
    assert_eq!(ensure_queue_process_id("queue_a"), "queue_a");
    assert_eq!(ensure_queue_process_id("a"), "queue_a");
}
