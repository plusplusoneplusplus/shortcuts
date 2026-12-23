use super::*;

const NOW: f64 = 1_000_000_000.0;
const RULE: PauseRule = PauseRule { threshold: 0.1, respect_overage: true };

fn quota(remaining: f64) -> Option<TightestQuota> {
    Some(TightestQuota {
        remaining: Some(remaining),
        allowed_when_exhausted: false,
        resets_at: None,
    })
}

#[test]
fn a_low_quota_pauses_until_its_reset_and_leaves_other_pauses_alone() {
    let reset = quota(0.1).map(|q| TightestQuota { resets_at: Some(NOW + 5.0), ..q });
    assert_eq!(quota_pause(reset, RULE, None, NOW), PauseChange::PauseUntil(NOW + 5.0));
    let past = quota(0.0).map(|q| TightestQuota { resets_at: Some(NOW), ..q });
    assert_eq!(
        quota_pause(past, RULE, Some(true), NOW),
        PauseChange::PauseUntil(NOW + FALLBACK_PAUSE)
    );
    assert_eq!(quota_pause(past, RULE, Some(false), NOW), PauseChange::None);
    assert_eq!(quota_pause(quota(0.2), RULE, Some(true), NOW), PauseChange::Resume);
    assert_eq!(quota_pause(quota(0.2), RULE, Some(false), NOW), PauseChange::None);
    assert_eq!(quota_pause(None, RULE, Some(true), NOW), PauseChange::Resume);
}

#[test]
fn a_plan_with_overage_is_not_paused_unless_the_rule_ignores_it() {
    let over = quota(0.0).map(|q| TightestQuota { allowed_when_exhausted: true, ..q });
    assert_eq!(quota_pause(over, RULE, None, NOW), PauseChange::None);
    let strict = PauseRule { respect_overage: false, ..RULE };
    assert!(matches!(quota_pause(over, strict, None, NOW), PauseChange::PauseUntil(_)));
}

#[test]
fn a_usage_retry_prefers_a_stated_reset_and_backs_off_without_one() {
    let plan = usage_retry_plan(None, Some(NOW + 10.0), None, NOW, 0.5).unwrap();
    assert_eq!((plan.source, plan.fires_at), ("error", NOW + 10.0 + 90_000.0));
    // A past reset is not one: the quota has to be asked.
    assert_eq!(usage_retry_plan(None, Some(NOW), None, NOW, 0.0), None);
    let plan = usage_retry_plan(Some(1.0), None, Some(Some(NOW - 5.0)), NOW, 0.0).unwrap();
    assert_eq!((plan.source, plan.fires_at, plan.attempt), ("quota", NOW + RESET_GRACE, 2.0));
    for (previous, minutes) in [(0.0, 15.0), (1.0, 30.0), (4.0, 240.0), (500.0, 240.0)] {
        let plan = usage_retry_plan(Some(previous), None, Some(None), NOW, 0.9).unwrap();
        assert_eq!((plan.source, plan.resets_at), ("backoff", None));
        assert_eq!(plan.fires_at, NOW + minutes * MINUTE);
    }
}

#[test]
fn only_a_turn_well_before_the_wakeup_is_the_users() {
    let (own, users) = (Some(NOW + OWN_FIRE_TOLERANCE), Some(NOW + OWN_FIRE_TOLERANCE + 1.0));
    assert_eq!(usage_retry_change("running", own, NOW), RetryChange::None);
    assert_eq!(usage_retry_change("running", users, NOW), RetryChange::Cancel);
    assert_eq!(usage_retry_change("completed", own, NOW), RetryChange::Clear);
    assert_eq!(usage_retry_change("completed", None, NOW), RetryChange::Clear);
    assert_eq!(resume_change("queued", false, own, NOW), ResumeChange::MarkFired);
    assert_eq!(resume_change("queued", false, users, NOW), ResumeChange::Cancel);
    assert_eq!(resume_change("queued", true, users, NOW), ResumeChange::None);
    assert_eq!(resume_change("completed", true, own, NOW), ResumeChange::Clear);
    assert_eq!(resume_change("failed", false, own, NOW), ResumeChange::None);
}

#[test]
fn a_chat_is_resumed_twice_in_a_row_at_most() {
    let earlier = |attempt, fired, cancelled, status: Option<&str>| EarlierResume {
        attempt,
        fired,
        wakeup_cancelled: cancelled,
        wakeup_status: status.map(str::to_owned),
    };
    assert_eq!(resume_plan(None), ResumePlan::Schedule(1.0));
    assert_eq!(resume_plan(Some(&earlier(1.0, true, false, None))), ResumePlan::Schedule(2.0));
    assert_eq!(resume_plan(Some(&earlier(2.0, true, false, None))), ResumePlan::GiveUp(3.0));
    assert_eq!(resume_plan(Some(&earlier(2.0, false, true, None))), ResumePlan::Schedule(2.0));
    assert_eq!(resume_plan(Some(&earlier(1.0, false, false, Some("fired")))), ResumePlan::Skip);
    let lost = earlier(1.0, false, false, Some("failed"));
    assert_eq!(resume_plan(Some(&lost)), ResumePlan::Schedule(1.0));
    assert!(recently_active(&[f64::NAN, NOW - RESUME_WINDOW], NOW));
    assert!(!recently_active(&[NOW - RESUME_WINDOW - 1.0], NOW));
    assert!(!recently_active(&[f64::NAN], NOW));
}

#[test]
fn saving_a_provider_keeps_every_other_setting() {
    let models =
        Js::parse(r#"{"enabled":["a"],"providers":{"claude":{"x":1},"codex":{}}}"#).unwrap();
    let next =
        update_model_settings(&models, "claude", &Js::parse(r#"{"enabled":["b"]}"#).unwrap());
    assert_eq!(
        next.to_json(),
        r#"{"enabled":["a"],"providers":{"claude":{"x":1,"enabled":["b"]},"codex":{}}}"#
    );
    assert_eq!(model_settings(&models, "copilot").prop("enabled").to_json(), r#"["a"]"#);
    assert_eq!(model_settings(&models, "codex").prop("enabled").to_json(), "[]");
}
