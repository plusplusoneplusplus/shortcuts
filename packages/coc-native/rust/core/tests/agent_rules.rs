//! Replays `fixtures/{agent_rules,agent_tools,agent_wsl,agent_sessions}/golden.json` (what coc's
//! TypeScript agent provider rules answered) against `agent_rules`.

use coc_native_core::agent_rules::run;
use coc_native_core::ralph::json::Js;

fn replay(golden: &str) -> usize {
    let Js::Arr(cases) = Js::parse(golden).unwrap() else { panic!("not a list of cases") };
    for case in &cases {
        let Js::Str(op) = case.prop("op") else { panic!("case without op") };
        let args = case.prop("args");
        let answer = run(&op, &args).map(|answer| answer.stringify());
        let expected = match case.prop("error") {
            Js::Str(error) => Err(error),
            _ => Ok(case.prop("answer").stringify()),
        };
        assert_eq!(answer, expected, "{op} {}", args.to_json());
    }
    cases.len()
}

#[test]
fn answers_match_the_typescript() {
    assert!(replay(include_str!("fixtures/agent_rules/golden.json")) > 200);
    assert!(replay(include_str!("fixtures/agent_tools/golden.json")) > 50);
    assert!(replay(include_str!("fixtures/agent_wsl/golden.json")) > 100);
    assert!(replay(include_str!("fixtures/agent_sessions/golden.json")) > 50);
}

/// Only an approval runs the command.
#[test]
fn an_unknown_approval_answer_blocks() {
    let args = Js::parse(r#"{"match":{"ruleId":"r"},"answer":"yes"}"#).unwrap();
    let verdict = run("guard.verdict", &args).unwrap();
    assert_eq!(verdict.prop("result").prop("allowed"), Js::Bool(false));
    assert_eq!(verdict.prop("audit"), Js::str("denied"));
}

#[test]
fn unknown_names_are_errors() {
    assert!(run("nope", &Js::Null).is_err());
    let args = Js::obj(vec![("provider", Js::str("nope")), ("model", Js::str("gpt-6"))]);
    assert!(run("model.resolveForProvider", &args).is_err());
}

/// 512 tools of 16 KB do not fit the 1 MiB inventory.
#[test]
fn an_inventory_stays_within_its_limits() {
    let tool = |n: usize| {
        Js::obj(vec![
            ("name", Js::Str(format!("tool_{n}"))),
            ("source", Js::str("coc")),
            ("description", Js::str("x".repeat(16_384))),
        ])
    };
    let category = Js::obj(vec![("source", Js::str("coc")), ("status", Js::str("complete"))]);
    let args = Js::obj(vec![
        ("provider", Js::str("copilot")),
        ("tools", Js::Arr((0..512).map(tool).collect())),
        ("categories", Js::Arr(vec![category])),
    ]);
    let inventory = run("inventory.create", &args).unwrap();
    assert!(inventory.to_json().len() <= 1024 * 1024);
    assert_eq!(inventory.prop("truncated"), Js::Bool(true));
}
