use super::*;

const TTL: f64 = 1_000.0;

fn change(key: &str, status: WarmStatus) -> StatusChange {
    StatusChange { key: key.to_owned(), status }
}

/// Acquire cold, start the client, release it parked.
fn park(scopes: &mut WarmScopes, key: &str, pin: bool, now: f64) -> u64 {
    let (generation, path, _) = scopes.acquire(key, pin, now);
    assert_eq!(path, AcquirePath::Cold);
    assert!(scopes.cold_started(key, generation));
    assert_eq!(scopes.release(key, true, now).0, ReleaseAction::Park);
    generation
}

#[test]
fn status_names() {
    let names: Vec<_> =
        [WarmStatus::Cold, WarmStatus::Warming, WarmStatus::Warm, WarmStatus::Active]
            .map(WarmStatus::as_str)
            .into();
    assert_eq!(names, ["cold", "warming", "warm", "active"]);
}

#[test]
fn warming_follows_the_ttl() {
    assert!(WarmScopes::new(TTL, 2.0).warming_enabled());
    assert!(!WarmScopes::new(0.0, 2.0).warming_enabled());
    assert!(!WarmScopes::new(-1.0, 2.0).warming_enabled());
    assert!(!WarmScopes::new(f64::NAN, 2.0).warming_enabled());
    assert_eq!(WarmScopes::new(TTL, 2.0).ttl_ms(), TTL);
}

#[test]
fn cold_acquire_then_park_then_hit() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    let (generation, path, changes) = scopes.acquire("a", false, 0.0);
    assert_eq!(path, AcquirePath::Cold);
    assert_eq!(changes, [change("a", WarmStatus::Active)]);
    assert!(scopes.is_active("a") && !scopes.is_warm("a"));
    assert!(scopes.cold_started("a", generation));
    assert!(scopes.is_warm("a"));

    let (action, changes) = scopes.release("a", true, 10.0);
    assert_eq!(action, ReleaseAction::Park);
    assert_eq!(changes, [change("a", WarmStatus::Warm)]);
    assert_eq!(scopes.next_deadline(), Some(10.0 + TTL));
    assert_eq!(scopes.idle_key().as_deref(), Some("a"));

    let (again, path, changes) = scopes.acquire("a", false, 20.0);
    assert_eq!((again, path), (generation, AcquirePath::Hit));
    assert_eq!(changes, [change("a", WarmStatus::Active)]);
    assert_eq!(scopes.next_deadline(), None, "a held key has no idle deadline");
    assert_eq!(scopes.idle_key(), None);
}

#[test]
fn second_acquire_attaches_to_the_start_in_flight() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    let (generation, _, _) = scopes.acquire("a", false, 0.0);
    let (attached, path, changes) = scopes.acquire("a", false, 0.0);
    assert_eq!((attached, path), (generation, AcquirePath::Attach));
    assert!(changes.is_empty(), "still active: nothing to report");
    assert!(scopes.cold_started("a", generation));
    assert_eq!(scopes.release("a", true, 0.0).0, ReleaseAction::None);
    assert_eq!(scopes.release("a", true, 0.0).0, ReleaseAction::Park);
}

#[test]
fn failed_cold_start_with_an_attached_turn_rolls_back_both() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    let (generation, _, _) = scopes.acquire("a", false, 0.0);
    scopes.acquire("a", false, 0.0);
    assert!(scopes.cold_failed("a", generation).is_empty(), "the attached turn still holds it");
    assert!(scopes.has("a"));
    assert_eq!(scopes.attach_failed("a", generation), [change("a", WarmStatus::Cold)]);
    assert!(!scopes.has("a") && scopes.is_empty());
    assert_eq!(scopes.release("a", true, 0.0), (ReleaseAction::None, vec![]));
}

#[test]
fn failed_cold_start_alone_drops_the_entry() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    let (generation, _, _) = scopes.acquire("a", false, 0.0);
    assert_eq!(scopes.cold_failed("a", generation), [change("a", WarmStatus::Cold)]);
    assert!(!scopes.has("a"));
    let (next, path, _) = scopes.acquire("a", false, 0.0);
    assert_eq!(path, AcquirePath::Cold);
    assert!(next > generation, "a re-created key gets a new generation");
}

#[test]
fn stale_results_change_nothing() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    let (old, _, _) = scopes.acquire("a", false, 0.0);
    assert_eq!(scopes.evict("a").0, Some(old));
    let (new, _, _) = scopes.acquire("a", false, 0.0);
    assert!(!scopes.cold_started("a", old));
    assert!(scopes.cold_failed("a", old).is_empty());
    assert!(scopes.attach_failed("a", old).is_empty());
    assert!(scopes.prewarm_failed("a", old).is_empty());
    assert_eq!(scopes.prewarmed("a", old, 0.0), (true, vec![]));
    assert!(scopes.is_active("a"));
    assert!(scopes.cold_started("a", new));
}

#[test]
fn cold_started_after_eviction_reports_false() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    let (generation, _, _) = scopes.acquire("a", false, 0.0);
    scopes.evict("a");
    assert!(!scopes.cold_started("a", generation));
    assert!(!scopes.has("a"));
}

#[test]
fn release_evicts_when_not_kept_or_warming_off_or_no_client() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    let (generation, _, _) = scopes.acquire("a", false, 0.0);
    scopes.cold_started("a", generation);
    assert_eq!(scopes.release("a", false, 0.0), (ReleaseAction::Evict, vec![]));

    let mut off = WarmScopes::new(0.0, 0.0);
    let (generation, _, _) = off.acquire("a", false, 0.0);
    off.cold_started("a", generation);
    assert_eq!(off.release("a", true, 0.0).0, ReleaseAction::Evict);

    let mut nan = WarmScopes::new(f64::NAN, 0.0);
    let (generation, _, _) = nan.acquire("a", false, 0.0);
    nan.cold_started("a", generation);
    assert_eq!(nan.release("a", true, 0.0).0, ReleaseAction::Evict);

    let mut starting = WarmScopes::new(TTL, 0.0);
    starting.acquire("a", false, 0.0);
    assert_eq!(starting.release("a", true, 0.0).0, ReleaseAction::Evict, "no client to park");
}

#[test]
fn release_of_an_unknown_key_does_nothing() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    assert_eq!(scopes.release("nope", true, 0.0), (ReleaseAction::None, vec![]));
    assert_eq!(scopes.evict("nope"), (None, vec![]));
}

#[test]
fn idle_deadlines_come_due_earliest_first() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    park(&mut scopes, "late", false, 500.0);
    park(&mut scopes, "early", false, 100.0);
    assert_eq!(scopes.next_deadline(), Some(100.0 + TTL));
    assert!(scopes.take_due(100.0 + TTL - 1.0).is_empty());
    assert_eq!(scopes.take_due(2_000.0), ["early", "late"]);
    assert_eq!(scopes.next_deadline(), None, "taken deadlines are cleared");
    assert!(scopes.take_due(5_000.0).is_empty());
    assert_eq!(scopes.keys(), ["late", "early"], "the caller evicts them");
    assert_eq!(scopes.evict("early").1, [change("early", WarmStatus::Cold)]);
}

#[test]
fn equal_deadlines_keep_insertion_order() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    park(&mut scopes, "b", false, 0.0);
    park(&mut scopes, "a", false, 0.0);
    assert_eq!(scopes.take_due(TTL), ["b", "a"]);
}

#[test]
fn infinite_ttl_fires_at_once_like_set_timeout() {
    let mut scopes = WarmScopes::new(f64::INFINITY, 0.0);
    park(&mut scopes, "a", false, 42.0);
    assert_eq!(scopes.next_deadline(), Some(42.0));
    assert_eq!(scopes.take_due(42.0), ["a"]);
}

#[test]
fn prewarm_starts_awaits_and_skips() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    let (generation, action, changes) = scopes.prewarm("a", false, 0.0);
    assert_eq!(action, PrewarmAction::Start);
    assert_eq!(changes, [change("a", WarmStatus::Warming)]);
    assert_eq!(scopes.prewarm("a", false, 0.0), (generation, PrewarmAction::Await, vec![]));

    // A turn arriving meanwhile attaches to the prewarm's start.
    let (attached, path, changes) = scopes.acquire("a", false, 0.0);
    assert_eq!((attached, path), (generation, AcquirePath::Attach));
    assert_eq!(changes, [change("a", WarmStatus::Active)]);
    assert_eq!(scopes.prewarm("a", false, 0.0).1, PrewarmAction::Skip, "a turn holds it");

    assert_eq!(scopes.prewarmed("a", generation, 5.0), (false, vec![]));
    assert_eq!(scopes.next_deadline(), None, "held: no idle deadline");
    assert_eq!(scopes.release("a", true, 5.0).0, ReleaseAction::Park);
    assert_eq!(scopes.prewarm("a", false, 6.0).1, PrewarmAction::Skip, "a client is parked");
}

#[test]
fn prewarmed_client_parks_with_an_idle_deadline() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    let (generation, _, _) = scopes.prewarm("a", false, 0.0);
    assert_eq!(
        scopes.prewarmed("a", generation, 7.0),
        (false, vec![change("a", WarmStatus::Warm)])
    );
    assert_eq!(scopes.next_deadline(), Some(7.0 + TTL));
    assert_eq!(scopes.acquire("a", false, 8.0).1, AcquirePath::Hit);
}

#[test]
fn prewarm_skips_when_warming_is_off_but_nan_still_warms() {
    let mut off = WarmScopes::new(0.0, 0.0);
    assert_eq!(off.prewarm("a", true, 0.0), (0, PrewarmAction::Skip, vec![]));
    assert!(off.is_empty());
    let mut nan = WarmScopes::new(f64::NAN, 0.0);
    assert_eq!(nan.prewarm("a", false, 0.0).1, PrewarmAction::Start);
}

#[test]
fn failed_prewarm_drops_the_entry_unless_a_turn_holds_it() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    let (generation, _, _) = scopes.prewarm("a", false, 0.0);
    assert_eq!(scopes.prewarm_failed("a", generation), [change("a", WarmStatus::Cold)]);
    assert!(!scopes.has("a"));

    let (generation, _, _) = scopes.prewarm("b", false, 0.0);
    scopes.acquire("b", false, 0.0);
    assert!(scopes.prewarm_failed("b", generation).is_empty());
    assert!(scopes.is_active("b"));
    assert_eq!(scopes.attach_failed("b", generation), [change("b", WarmStatus::Cold)]);
    assert!(!scopes.has("b"));
}

#[test]
fn prewarm_failure_after_a_client_exists_is_ignored() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    let generation = park(&mut scopes, "a", false, 0.0);
    assert!(scopes.prewarm_failed("a", generation).is_empty());
    assert!(scopes.is_warm("a"));
}

#[test]
fn stale_prewarm_asks_the_caller_to_stop_the_client() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    let (generation, _, _) = scopes.prewarm("a", false, 0.0);
    assert_eq!(scopes.evict("a"), (Some(generation), vec![change("a", WarmStatus::Cold)]));
    assert_eq!(scopes.prewarmed("a", generation, 0.0), (true, vec![]));
    assert!(!scopes.has("a"));
}

#[test]
fn pinned_keys_have_no_idle_deadline() {
    let mut scopes = WarmScopes::new(TTL, 2.0);
    park(&mut scopes, "a", true, 0.0);
    assert!(scopes.is_pinned("a"));
    assert_eq!(scopes.next_deadline(), None);
    assert!(scopes.take_due(f64::MAX).is_empty());
}

#[test]
fn pins_past_the_cap_unpin_the_least_recently_pinned() {
    let mut scopes = WarmScopes::new(TTL, 2.0);
    park(&mut scopes, "a", true, 0.0);
    park(&mut scopes, "b", true, 0.0);
    // Re-pinning `a` makes `b` the oldest pin.
    scopes.acquire("a", true, 10.0);
    scopes.release("a", true, 10.0);
    park(&mut scopes, "c", true, 20.0);
    assert!(scopes.is_pinned("a") && scopes.is_pinned("c"));
    assert!(!scopes.is_pinned("b"));
    assert_eq!(
        scopes.next_deadline(),
        Some(20.0 + TTL),
        "the unpinned parked key gets its idle deadline back"
    );
    assert_eq!(scopes.take_due(20.0 + TTL), ["b"]);
}

#[test]
fn an_unpinned_key_in_use_waits_for_its_release() {
    let mut scopes = WarmScopes::new(TTL, 1.0);
    scopes.acquire("a", true, 0.0);
    park(&mut scopes, "b", true, 5.0);
    assert!(!scopes.is_pinned("a"));
    assert_eq!(scopes.next_deadline(), None, "`a` is held, `b` pinned");
    let generation = scopes.acquire("a", false, 6.0).0;
    scopes.cold_started("a", generation);
    scopes.release("a", true, 6.0);
    scopes.release("a", true, 7.0);
    assert_eq!(scopes.next_deadline(), Some(7.0 + TTL));
}

#[test]
fn pinning_is_off_at_zero_or_negative() {
    for cap in [0.0, -1.0] {
        let mut scopes = WarmScopes::new(TTL, cap);
        park(&mut scopes, "a", true, 0.0);
        assert!(!scopes.is_pinned("a"), "cap {cap}");
        assert_eq!(scopes.next_deadline(), Some(TTL));
    }
}

#[test]
fn fractional_cap_floors_the_victims() {
    let mut scopes = WarmScopes::new(TTL, 1.5);
    park(&mut scopes, "a", true, 0.0);
    park(&mut scopes, "b", true, 0.0);
    // 2 pins - 1.5 = 0.5 over: no victim, as Math.floor did.
    assert!(scopes.is_pinned("a") && scopes.is_pinned("b"));
    park(&mut scopes, "c", true, 0.0);
    assert!(!scopes.is_pinned("a"));
    assert!(scopes.is_pinned("b") && scopes.is_pinned("c"));
}

#[test]
fn infinite_or_nan_cap_never_unpins() {
    for cap in [f64::INFINITY, f64::NAN] {
        let mut scopes = WarmScopes::new(TTL, cap);
        for key in ["a", "b", "c"] {
            park(&mut scopes, key, true, 0.0);
        }
        assert!(["a", "b", "c"].iter().all(|key| scopes.is_pinned(key)), "cap {cap}");
    }
}

#[test]
fn prewarm_with_pin_pins_new_and_existing_keys() {
    let mut scopes = WarmScopes::new(TTL, 2.0);
    let (generation, _, _) = scopes.prewarm("a", true, 0.0);
    assert!(scopes.is_pinned("a"));
    scopes.prewarmed("a", generation, 0.0);
    assert_eq!(scopes.next_deadline(), None);

    park(&mut scopes, "b", false, 0.0);
    assert!(!scopes.is_pinned("b"));
    assert_eq!(scopes.prewarm("b", true, 1.0).1, PrewarmAction::Skip);
    assert!(scopes.is_pinned("b"), "a skipped prewarm still pins");
    assert_eq!(scopes.next_deadline(), None);
}

#[test]
fn status_changes_are_reported_once_per_change() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    let (generation, _, first) = scopes.prewarm("a", false, 0.0);
    assert_eq!(first, [change("a", WarmStatus::Warming)]);
    let (_, _, held) = scopes.acquire("a", false, 0.0);
    assert_eq!(held, [change("a", WarmStatus::Active)]);
    let (_, _, again) = scopes.acquire("a", false, 0.0);
    assert!(again.is_empty());
    scopes.prewarmed("a", generation, 0.0);
    assert!(scopes.release("a", true, 0.0).1.is_empty());
    assert_eq!(scopes.release("a", true, 0.0).1, [change("a", WarmStatus::Warm)]);
    assert_eq!(scopes.evict("a").1, [change("a", WarmStatus::Cold)]);
    assert!(scopes.evict("a").1.is_empty());
    // After a cold report the key starts over from cold.
    assert_eq!(scopes.acquire("a", false, 0.0).2, [change("a", WarmStatus::Active)]);
}

#[test]
fn status_and_queries() {
    let mut scopes = WarmScopes::new(TTL, 1.0);
    assert_eq!(scopes.status("a"), WarmStatus::Cold);
    assert!(
        !scopes.has("a")
            && !scopes.is_warm("a")
            && !scopes.is_active("a")
            && !scopes.is_pinned("a")
    );
    let (generation, _, _) = scopes.prewarm("a", false, 0.0);
    assert_eq!(scopes.status("a"), WarmStatus::Warming);
    scopes.prewarmed("a", generation, 0.0);
    assert_eq!(scopes.status("a"), WarmStatus::Warm);
    scopes.acquire("a", true, 0.0);
    assert_eq!(scopes.status("a"), WarmStatus::Active);
    scopes.acquire("b", false, 0.0);
    assert_eq!((scopes.len(), scopes.keys()), (2, vec!["a".to_owned(), "b".to_owned()]));
    assert!(!scopes.is_empty());
}

#[test]
fn idle_key_skips_held_and_starting_keys() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    scopes.prewarm("starting", false, 0.0);
    let generation = scopes.acquire("held", false, 0.0).0;
    scopes.cold_started("held", generation);
    assert_eq!(scopes.idle_key(), None);
    park(&mut scopes, "parked", false, 0.0);
    assert_eq!(scopes.idle_key().as_deref(), Some("parked"));
}

#[test]
fn keys_are_independent() {
    let mut scopes = WarmScopes::new(TTL, 0.0);
    park(&mut scopes, "copilot\0/repo", false, 0.0);
    let (_, path, _) = scopes.acquire("codex\0/repo", false, 0.0);
    assert_eq!(path, AcquirePath::Cold);
    assert!(scopes.is_warm("copilot\0/repo") && !scopes.is_warm("codex\0/repo"));
}
