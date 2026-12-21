use super::*;

fn timers(timeout: f64, idle: f64, grace: f64) -> TurnTimers {
    TurnTimers::new(TurnTimersConfig { timeout_ms: timeout, idle_ms: idle, grace_ms: grace })
}

#[test]
fn start_arms_wall_clock_and_idle() {
    let mut t = timers(1000.0, 100.0, 2000.0);
    assert_eq!(t.next_deadline(), None);
    t.start(0.0);
    assert_eq!(t.next_deadline(), Some(100.0));
    assert!(t.take_due(99.0).is_empty());
    assert_eq!(t.take_due(100.0), vec![TimerKind::Idle]);
    assert_eq!(t.next_deadline(), Some(1000.0));
    assert_eq!(t.take_due(1000.0), vec![TimerKind::Timeout]);
    assert_eq!(t.next_deadline(), None);
}

#[test]
fn activity_restarts_the_idle_window() {
    let mut t = timers(0.0, 100.0, 0.0);
    t.start(0.0);
    t.activity(80.0);
    assert!(t.take_due(100.0).is_empty());
    assert_eq!(t.next_deadline(), Some(180.0));
}

#[test]
fn a_suppressed_idle_fire_starts_a_fresh_window() {
    let mut t = timers(0.0, 100.0, 0.0);
    t.start(0.0);
    assert_eq!(t.take_due(100.0), vec![TimerKind::Idle]);
    assert!(!t.idle_fired(100.0, true));
    assert_eq!(t.next_deadline(), Some(200.0));
    assert_eq!(t.take_due(200.0), vec![TimerKind::Idle]);
    assert!(t.idle_fired(200.0, false));
    // A real idle fire leaves the window off until the next activity.
    assert_eq!(t.next_deadline(), None);
    t.activity(250.0);
    assert_eq!(t.next_deadline(), Some(350.0));
}

#[test]
fn off_values_disable_each_timer() {
    for off in [0.0, -5.0, f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let mut t = timers(off, off, off);
        t.start(0.0);
        t.turn_end(0.0);
        assert_eq!(t.next_deadline(), None, "{off}");
        assert!(t.take_due(f64::MAX).is_empty());
        assert_eq!(t.idle_ms(), None);
        assert_eq!(t.timeout_ms(), None);
        assert!(!t.grace_armed());
    }
}

#[test]
fn grace_arms_once_and_turn_start_cancels_it() {
    let mut t = timers(0.0, 0.0, 2000.0);
    t.turn_end(10.0);
    assert!(t.grace_armed());
    t.turn_end(500.0); // already armed: keeps the first deadline
    assert_eq!(t.next_deadline(), Some(2010.0));
    t.turn_start();
    assert!(!t.grace_armed());
    assert!(t.take_due(5000.0).is_empty());
    t.turn_end(3000.0);
    assert_eq!(t.take_due(5000.0), vec![TimerKind::Grace]);
    assert!(!t.grace_armed());
}

#[test]
fn due_timers_come_earliest_first_and_ties_go_wall_clock_idle_grace() {
    let mut t = timers(100.0, 100.0, 100.0);
    t.start(0.0);
    t.turn_end(0.0);
    assert_eq!(t.take_due(100.0), vec![TimerKind::Timeout, TimerKind::Idle, TimerKind::Grace]);

    let mut t = timers(300.0, 200.0, 100.0);
    t.start(0.0);
    t.turn_end(0.0);
    assert_eq!(t.take_due(1000.0), vec![TimerKind::Grace, TimerKind::Idle, TimerKind::Timeout]);
}

#[test]
fn dispose_clears_everything_for_good() {
    let mut t = timers(1000.0, 100.0, 100.0);
    t.start(0.0);
    t.turn_end(0.0);
    t.dispose();
    assert!(t.is_disposed());
    assert_eq!(t.next_deadline(), None);
    t.start(10.0);
    t.activity(10.0);
    t.turn_end(10.0);
    assert_eq!(t.next_deadline(), None);
    assert!(t.take_due(f64::MAX).is_empty());
    assert!(!t.idle_fired(10.0, true));
    assert!(!t.idle_fired(10.0, false));
}

#[test]
fn starting_again_restarts_the_wall_clock() {
    let mut t = timers(100.0, 0.0, 0.0);
    t.start(0.0);
    t.start(50.0);
    assert_eq!(t.next_deadline(), Some(150.0));
}

#[test]
fn activity_before_start_arms_idle_only() {
    let mut t = timers(100.0, 50.0, 0.0);
    t.activity(0.0);
    assert_eq!(t.take_due(1000.0), vec![TimerKind::Idle]);
}
