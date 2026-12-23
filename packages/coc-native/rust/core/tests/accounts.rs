//! Replays what the TypeScript account and Kusto sign-in rules answered
//! (`fixtures/accounts/generate-golden.cjs`).

use coc_native_core::accounts;
use coc_native_core::ralph::json::Js;

#[test]
fn account_rules_match_the_typescript() {
    let golden = Js::parse(include_str!("fixtures/accounts/golden.json")).expect("golden");
    let Js::Arr(cases) = golden else { panic!("a list") };
    assert!(cases.len() > 1000);
    for case in cases {
        let op = case.prop("op");
        let answer = accounts::run(&op).expect("an answer");
        // Text, so key order counts: the answer is written to accounts.json.
        let answer = answer.stringify().unwrap_or_else(|| "null".into());
        assert_eq!(Some(answer), case.prop("value").stringify(), "{:?}", op.stringify());
    }
}

#[test]
fn a_damaged_account_stops_the_lookup() {
    let op = Js::parse(
        r#"{"op":"githubAccount","host":"github.com","login":"alice","file":{"accounts":[
            {"provider":"github","host":"github.com"},
            {"provider":"github","host":"github.com","login":"alice"}]}}"#,
    )
    .expect("JSON");
    assert_eq!(accounts::run(&op).err().as_deref(), Some("an account has no login"));
}
