//! Replays what the TypeScript decision and worktree request rules answered
//! (`fixtures/decisions/generate-golden.cjs`).

use coc_native_core::ralph::json::Js;
use coc_native_core::{decisions, repos};

fn list(value: Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items,
        _ => panic!("a list"),
    }
}

/// Equal, with room for the last bits of a logarithm.
fn same(a: &Js, b: &Js) -> bool {
    match (a, b) {
        (Js::Num(a), Js::Num(b)) => (a - b).abs() < 1e-12 || a == b,
        (Js::Arr(a), Js::Arr(b)) => a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same(a, b)),
        (Js::Obj(_), Js::Obj(_)) => {
            let (a, b) = (a.js_entries(), b.js_entries());
            a.len() == b.len()
                && a.iter().zip(b).all(|((ka, va), (kb, vb))| ka == kb && same(va, vb))
        }
        _ => a.strict_eq(b),
    }
}

#[test]
fn decisions_and_worktree_requests_match_the_typescript() {
    let golden = Js::parse(include_str!("fixtures/decisions/golden.json")).expect("golden");
    let cases = list(golden.prop("cases"));
    assert!(cases.len() > 1000);
    for case in cases {
        let (op, expected) = (case.prop("op"), case.prop("value"));
        let answer = decisions::run(&op).expect("known operation");
        // As the caller reads it: without undefined fields.
        let answer = Js::parse(&answer.stringify().expect("JSON")).expect("JSON");
        let matches = if expected.prop("notJson").truthy() {
            matches!(answer.prop("notJson"), Js::Str(_))
        } else {
            same(&answer, &expected)
        };
        assert!(
            matches,
            "{:?}\n got {:?}\nwant {:?}",
            op.stringify(),
            answer.stringify(),
            expected.stringify()
        );
    }
    for case in list(golden.prop("worktree")) {
        let request = case.prop("request");
        let op = Js::obj(vec![("op", Js::str("worktreeRequest")), ("request", request.clone())]);
        let answer = repos::rules::run(&op).expect("known operation");
        assert_eq!(
            answer.stringify(),
            case.prop("answer").stringify(),
            "{:?}",
            request.stringify()
        );
    }
}
