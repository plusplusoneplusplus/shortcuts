//! Replays `fixtures/server_browser/golden.json` (what coc's pre-port
//! TypeScript answered) against `core::server_browser` and
//! `core::peer_channel::routing`.

use coc_native_core::peer_channel::routing;
use coc_native_core::ralph::json::Js;
use coc_native_core::server_browser::run;

fn golden(key: &str) -> Vec<Js> {
    let golden = Js::parse(include_str!("fixtures/server_browser/golden.json")).unwrap();
    match golden.prop(key) {
        Js::Arr(rows) => rows,
        _ => panic!("no {key}"),
    }
}

/// Text with object keys sorted and `undefined` keys left out.
fn text(value: &Js) -> String {
    fn sort(value: &Js) -> Js {
        match value {
            Js::Arr(items) => Js::Arr(items.iter().map(sort).collect()),
            Js::Obj(entries) => {
                let mut entries: Vec<_> =
                    entries.iter().map(|(k, v)| (k.clone(), sort(v))).collect();
                entries.sort_by(|a, b| a.0.cmp(&b.0));
                Js::Obj(entries)
            }
            other => other.clone(),
        }
    }
    sort(value).stringify().unwrap_or_else(|| "null".into())
}

#[test]
fn inputs_become_the_same_calls() {
    for case in golden("inputs") {
        let op = case.spread(vec![("op", Js::str("inputCall"))]);
        assert_eq!(text(&run(&op).unwrap()), text(&case.prop("call")), "{}", text(&case));
    }
}

#[test]
fn the_same_pages_are_allowed() {
    for case in golden("pages") {
        let ask = |op: &str| run(&case.spread(vec![("op", Js::str(op))])).unwrap();
        assert_eq!(ask("pageAllowed"), case.prop("allowed"), "{}", text(&case));
        assert_eq!(ask("pageRefusal"), case.prop("refusal"));
    }
}

#[test]
fn a_shared_sign_in_brings_only_its_own_cookies() {
    for case in golden("signIns") {
        match run(&case.spread(vec![("op", Js::str("signIn"))])) {
            Ok(answer) => assert_eq!(text(&answer), text(&case.prop("signIn")), "{}", text(&case)),
            Err(error) => assert_eq!(Js::Str(error), case.prop("error"), "{}", text(&case)),
        }
    }
}

#[test]
fn the_same_peers_are_dialed() {
    for case in golden("peers") {
        let op = case.spread(vec![("op", Js::str("dialable"))]);
        assert_eq!(text(&routing::run(&op).unwrap()), text(&case.prop("peers")));
    }
}

#[test]
fn thread_messages_go_only_where_they_went() {
    let cases = golden("messages");
    assert!(cases.len() > 200);
    for case in cases {
        let (payload, stored) = (case.prop("payload"), case.prop("stored"));
        // The caller looks a thread up only when both are named.
        let named = payload.prop("project").truthy() && payload.prop("sandboxId").truthy();
        let mut op = stored.spread(vec![
            ("op", Js::str("threadMessage")),
            ("from", Js::str("arm")),
            ("payload", payload.clone()),
        ]);
        if !named {
            op.set("thread", Js::Undef);
        }
        let route = routing::run(&op).unwrap();
        let (answer, sent) = (case.prop("answer"), case.prop("sent"));
        match answer.prop("status").js_string().as_str() {
            "refused" => assert_eq!(route.prop("refused"), answer.prop("reason")),
            "delivered" => {
                assert_eq!(route.prop("post"), answer.prop("chatId"), "{}", text(&case));
                assert_eq!(text(&route.prop("relayFrom")), text(&sent.prop("relayFrom")));
            }
            _ => {
                assert_eq!(route.prop("forward"), answer.prop("chatId"), "{}", text(&case));
                assert_eq!(route.prop("peer"), sent.prop("peer"));
                let from = sent.prop("payload").prop("from");
                assert_eq!(route.prop("relayFrom").prop("title"), from.prop("title"));
            }
        }
    }
}

#[test]
fn an_exit_names_the_signal_or_code_and_what_was_printed() {
    let message = |fields: Vec<(&str, Js)>| {
        let op = Js::obj([vec![("op", Js::str("exitMessage"))], fields].concat());
        run(&op).unwrap().js_string()
    };
    let printed = message(vec![("code", Js::Num(127.0)), ("stderr", Js::str(" no lib\n"))]);
    assert_eq!(printed, "Chromium stopped (exit code 127): no lib");
    let killed = message(vec![("signal", Js::str("SIGKILL")), ("stderr", Js::str("\n"))]);
    assert_eq!(killed, "Chromium stopped (SIGKILL)");
    let blocked =
        message(vec![("sandboxBlocked", Js::Bool(true)), ("executable", Js::str("/b/chromium"))]);
    assert!(blocked.contains("/b/chromium") && blocked.contains("AppArmor profile"));
    assert!(!blocked.contains("--no-sandbox"));
}
