//! Replays `fixtures/claude_query/golden.json` (what coc's TypeScript Claude
//! CLI client did) against `agent_rules` and `claude::ClaudeRun`.

use coc_native_core::agent_rules::run;
use coc_native_core::claude::{Ceiling, ClaudeRun};
use coc_native_core::ralph::json::Js;

fn golden(section: &str) -> Vec<Js> {
    let golden = Js::parse(include_str!("fixtures/claude_query/golden.json")).unwrap();
    let Js::Arr(cases) = golden.prop(section) else { panic!("no {section} in golden.json") };
    assert!(cases.len() > 100);
    cases
}

fn text(value: Js) -> String {
    match value {
        Js::Str(text) => text,
        other => panic!("not a string: {}", other.to_json()),
    }
}

#[test]
fn rules_match_the_typescript() {
    for case in golden("rules") {
        let (op, args) = (text(case.prop("op")), case.prop("args"));
        let answer = run(&op, &args).unwrap().stringify();
        assert_eq!(answer, case.prop("answer").stringify(), "{op} {}", args.to_json());
    }
}

#[test]
fn plugins_must_be_local() {
    let options = Js::parse(r#"{"plugins":[{"type":"remote","path":"x"}]}"#).unwrap();
    assert_eq!(run("claude.cliArgs", &options), Err("Unsupported plugin type: remote".into()));
}

#[test]
fn runs_end_when_the_typescript_ended_them() {
    for case in golden("runs") {
        let mut run = ClaudeRun::new(case.prop("bidirectional").truthy());
        let mut timer = false;
        let Js::Arr(steps) = case.prop("steps") else { panic!("run without steps") };
        for (at, step) in steps.iter().enumerate() {
            let mut started = false;
            match text(step.prop("event")).as_str() {
                "message" => {
                    let answer = run.message(&text(step.prop("line")));
                    assert_eq!(Js::Bool(answer.deliver), step.prop("delivered"));
                    started = answer.ceiling == Ceiling::Arm;
                    timer = started || (timer && answer.ceiling == Ceiling::Keep);
                }
                "input" => {
                    run.input();
                    timer = false;
                }
                _ => {
                    run.expire();
                    timer = false;
                }
            }
            let seen = [run.ended(), started, timer].map(Js::Bool);
            let expected = ["ended", "started", "running"].map(|key| step.prop(key));
            assert_eq!(seen, expected, "step {at} of {}", case.to_json());
            let error = run.exit_error(&text(step.prop("reason")));
            assert_eq!(error.map_or(Js::Null, Js::Str), step.prop("exitError"), "step {at}");
        }
    }
}
