//! Replays `fixtures/agent_rules/golden.json` (what coc's TypeScript agent
//! provider rules answered) against `agent_rules`.

use coc_native_core::agent_rules::run;
use coc_native_core::ralph::json::Js;

#[test]
fn answers_match_the_typescript() {
    let golden = Js::parse(include_str!("fixtures/agent_rules/golden.json")).unwrap();
    let Js::Arr(cases) = golden else { panic!("golden.json is a list of cases") };
    assert!(cases.len() > 200);
    for case in &cases {
        let Js::Str(op) = case.prop("op") else { panic!("case without op") };
        let args = case.prop("args");
        let answer = run(&op, &args).unwrap().stringify();
        assert_eq!(answer, case.prop("answer").stringify(), "{op} {}", args.to_json());
    }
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
