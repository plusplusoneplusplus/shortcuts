//! Replays `fixtures/schedule_rules/golden.json`, recorded from coc's
//! pre-port schedule helpers (`schedule-fire`, `schedule-task-builder`,
//! `schedule-item-chats`, `schedule-extras` and the repo event sources), and
//! checks the parts with a clock, randomness or memory by hand.

use std::path::Path;

use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::fire::{FireRateLimiter, MAX_FIRE_TEXT_BYTES};
use coc_native_core::schedules::repo_event_watch::{RepoEventWatch, LOOP_GUARD_COOLDOWN_MS};
use coc_native_core::schedules::rules::run;

fn js(text: &str) -> Js {
    Js::parse(text).unwrap()
}

#[test]
fn rules_answer_like_the_typescript() {
    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/schedule_rules/golden.json");
    let Js::Arr(cases) = js(&std::fs::read_to_string(path).unwrap()) else { panic!("no cases") };
    assert!(cases.len() > 1000);
    for case in cases {
        let op = case.prop("op").js_string();
        let args = case.prop("args");
        let answer = run(&op, &args).unwrap_or_else(|error| panic!("{op}: {error}"));
        let mut context = args.to_json();
        context.truncate(context.char_indices().nth(400).map_or(context.len(), |(at, _)| at));
        assert_eq!(answer.stringify(), case.prop("answer").stringify(), "{op} {context}");
    }
}

#[test]
fn unknown_operations_are_refused() {
    assert_eq!(run("nope", &js("{}")), Err("Unknown schedule operation: nope".into()));
}

#[test]
fn a_new_token_is_random_and_verifies_against_what_is_stored() {
    let create = || run("token.create", &js(r#"{"now":0}"#)).unwrap();
    let (one, two) = (create(), create());
    let token = one.prop("token").js_string();
    assert!(token.starts_with("coc_at_") && token.len() == 50, "{token}");
    assert_ne!(one, two);
    assert_eq!(one.prop("api").prop("createdAt"), Js::str("1970-01-01T00:00:00.000Z"));
    let verify = |api: Js, presented: Js| {
        run("token.verify", &Js::obj(vec![("api", api), ("presented", presented)])).unwrap()
    };
    assert_eq!(verify(one.prop("api"), one.prop("token")), Js::Bool(true));
    assert_eq!(verify(one.prop("api"), two.prop("token")), Js::Bool(false));
}

#[test]
fn fire_text_is_bounded_in_bytes() {
    let read = |text: Js| {
        run("fire.text", &Js::obj(vec![("body", Js::obj(vec![("text", text)]))])).unwrap().to_json()
    };
    assert_eq!(read(Js::Undef), r#"{"ok":true}"#);
    assert_eq!(read(Js::Null), r#"{"ok":true}"#);
    assert_eq!(read(Js::str("")), r#"{"ok":true,"text":""}"#);
    assert_eq!(read(Js::Num(1.0)), r#"{"ok":false,"error":"text must be a string"}"#);
    assert!(read(Js::Str("é".repeat(MAX_FIRE_TEXT_BYTES / 2))).starts_with(r#"{"ok":true"#));
    assert_eq!(
        read(Js::Str("é".repeat(MAX_FIRE_TEXT_BYTES / 2) + "x")),
        r#"{"ok":false,"error":"text is larger than 65536 bytes"}"#
    );
}

#[test]
fn fires_are_counted_in_a_rolling_window_per_key() {
    let mut limiter = FireRateLimiter::new(2, 100.0);
    assert!(limiter.try_acquire("a", 0.0));
    assert!(limiter.try_acquire("a", 50.0));
    assert!(!limiter.try_acquire("a", 99.0));
    assert!(limiter.try_acquire("b", 99.0));
    assert!(limiter.try_acquire("a", 100.0));
    assert!(!limiter.try_acquire("a", 149.0));
    limiter.forget("a");
    assert!(limiter.try_acquire("a", 149.0));
}

const EVENT: &str = r#"{"event":"pull_request","action":"synchronize","repo":"o/r","number":7,"url":"u","title":"T","occurredAt":"1970-01-01T00:00:10.000Z","dedupeKey":"k"}"#;

fn schedule(events: &str) -> Js {
    js(&format!(r#"{{"repoId":"ws","id":"sch","status":"active","events":{events}}}"#))
}

#[test]
fn an_event_fires_once_and_guards_its_item() {
    let mut watch = RepoEventWatch::new();
    let entry = schedule(r#"[{"event":"pull_request","actions":["synchronize"]}]"#);
    let pass = watch.begin(&Js::Arr(vec![entry.clone()]), 20_000.0);
    assert_eq!(pass.to_json(), r#"{"repos":[{"repoId":"ws","schedules":[0]}],"dropped":[]}"#);

    let deliver = |watch: &mut RepoEventWatch, receipt: bool, now: f64| {
        watch.deliver("ws", &entry, &js(EVENT), receipt, now).unwrap()
    };
    let reason = |answer: Js| answer.prop("skip").prop("reason").js_string();
    assert_eq!(reason(deliver(&mut watch, true, 20_000.0)), "duplicate");
    let fired = deliver(&mut watch, false, 20_000.0);
    assert_eq!(fired.prop("guard"), Js::str("ws|sch|o/r#7"));
    let text = fired.prop("fire").prop("text").js_string();
    assert!(text.starts_with("{\n  \"event\": \"pull_request\""), "{text}");
    assert!(!text.contains("dedupeKey"));

    assert_eq!(reason(deliver(&mut watch, false, 9e9)), "loop-guard");
    watch.release("ws|sch|o/r#7", true, 30_000.0);
    assert_eq!(
        reason(deliver(&mut watch, false, 30_000.0 + LOOP_GUARD_COOLDOWN_MS - 1.0)),
        "loop-guard"
    );
    assert!(deliver(&mut watch, false, 30_000.0 + LOOP_GUARD_COOLDOWN_MS).prop("fire").truthy());
    // A fire that never started leaves no cooldown.
    watch.release("ws|sch|o/r#7", false, 9e9);
    assert!(deliver(&mut watch, false, 9e9).prop("fire").truthy());
}

#[test]
fn a_schedule_only_sees_events_after_its_triggers_were_set() {
    let mut watch = RepoEventWatch::new();
    watch.begin(&Js::Arr(vec![]), 0.0);
    let entry = schedule(r#"[{"event":"pull_request"}]"#);
    watch.begin(&Js::Arr(vec![entry.clone()]), 10_001.0);
    let deliver = |watch: &mut RepoEventWatch, entry: &Js| {
        watch.deliver("ws", entry, &js(EVENT), false, 20_000.0).unwrap()
    };
    assert_eq!(deliver(&mut watch, &entry), Js::Undef);
    let paused = entry.spread(vec![("status", Js::str("paused"))]);
    let pass = watch.begin(&Js::Arr(vec![paused]), 10_002.0);
    assert_eq!(pass.to_json(), r#"{"repos":[],"dropped":["ws"]}"#);
    watch.begin(&Js::Arr(vec![entry.clone()]), 9_000.0);
    assert!(deliver(&mut watch, &entry).prop("fire").truthy());

    let filtered = schedule(
        r#"[{"event":"pull_request","filters":[{"field":"title","op":"equals","value":"X"}]}]"#,
    );
    let skip = deliver(&mut watch, &filtered).prop("skip");
    assert_eq!(skip.prop("reason"), Js::str("filtered"));
    assert_eq!(skip.prop("at"), Js::str("1970-01-01T00:00:20.000Z"));
    assert_eq!(deliver(&mut watch, &schedule(r#"[{"event":"issues"}]"#)), Js::Undef);
}
