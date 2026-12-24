//! Replays `fixtures/remote_servers/golden.json` (what coc's pre-port
//! TypeScript answered) against `core::remote_servers`.

use coc_native_core::ralph::json::Js;
use coc_native_core::remote_servers::runtime::RemoteServerRuntime;
use coc_native_core::remote_servers::store::{RemoteServerStore, StoreError};
use coc_native_core::remote_servers::{identity, run};
use coc_native_core::sqlite::Database;

fn golden(key: &str) -> Vec<Js> {
    let golden = Js::parse(include_str!("fixtures/remote_servers/golden.json")).unwrap();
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

fn string(value: &Js, key: &str) -> String {
    value.prop(key).js_string()
}

fn assert_outcome(outcome: &Js, actual: Result<Js, String>, case: &str) {
    match actual {
        Ok(value) => assert_eq!(text(&value), text(&outcome.prop("ok")), "{case}"),
        Err(message) => assert_eq!(Js::Str(message), outcome.prop("error"), "{case}"),
    }
}

#[test]
fn operations_answer_as_the_typescript_did() {
    let ops = golden("ops");
    assert!(ops.len() > 150);
    for step in ops {
        let op = step.prop("op");
        let answer = if string(&op, "op") == "sandboxBlockers" {
            // Recorded before the operation also gave the words of the refusal.
            let refusal = Js::obj(vec![
                ("op", Js::str("sandboxDeleteRefusal")),
                ("closeCheck", op.prop("closeCheck")),
            ]);
            run(&refusal).map(|refusal| refusal.prop("blockers"))
        } else {
            run(&op)
        };
        assert_outcome(&step.prop("outcome"), answer, &text(&op));
    }
    assert!(run(&Js::obj(vec![("op", Js::str("nope"))])).is_err());
}

#[test]
fn follow_ups_are_refused_only_when_nothing_was_admitted() {
    for case in golden("followUpRejected") {
        let refusal = |mode: bool| {
            run(&Js::obj(vec![
                ("op", Js::str("refusal")),
                ("followUp", Js::Bool(true)),
                ("status", case.prop("status")),
                ("modeChange", Js::Bool(mode)),
            ]))
            .unwrap()
        };
        let rejected = case.prop("rejected").truthy();
        let state = if rejected { "rejected" } else { "uncertain" };
        assert_eq!(string(&refusal(false), "dispatchState"), state);
        assert_eq!(string(&refusal(true), "message").contains("mode transition"), rejected);
    }
}

#[test]
fn saved_servers_change_as_the_typescript_changed_them() {
    let store = RemoteServerStore::new(Database::open(":memory:", false).unwrap()).unwrap();
    for step in golden("saved") {
        let (id, input, now) =
            (string(&step, "id"), step.prop("input"), step.prop("now").to_number());
        let none = |_| Js::Null;
        let result = match string(&step, "do").as_str() {
            "create" => store.create(&input, &id, now),
            "update" => store.update(&id, &input, now),
            "remember" => store
                .remember_identity(&step.prop("server"), &string(&step, "identity"), now)
                .map(none),
            _ => store.remove(&id).map(|removed| removed.unwrap_or(Js::Null)),
        };
        let result = result.map_err(|error| match error {
            StoreError::Invalid(message) => message,
            StoreError::Database(error) => panic!("{error}"),
        });
        assert_outcome(&step.prop("outcome"), result, &text(&step));
        assert_eq!(text(&Js::Arr(store.list().unwrap())), text(&step.prop("list")));
    }
}

#[test]
fn runtimes_match_the_typescript() {
    for case in golden("runtimes") {
        let (server, state) = (case.prop("server"), case.prop("state"));
        let id = string(&server, "id");
        let mut known = RemoteServerRuntime::default();
        assert_eq!(text(&known.runtime(&server, &state)), text(&case.prop("before")));
        known.begin_probe(&id);
        known.end_probe(&id, Some(case.prop("health")));
        assert_eq!(text(&known.runtime(&server, &state)), text(&case.prop("after")));
        known.forget(&id);
        assert_eq!(text(&known.runtime(&server, &state)), text(&case.prop("before")));
    }
}

#[test]
fn only_the_newest_probe_counts_and_listing_probes_rarely() {
    let mut known = RemoteServerRuntime::default();
    let (first, second) = (known.begin_probe("s"), known.begin_probe("s"));
    assert!(!known.is_current("s", first) && known.is_current("s", second));
    known.forget("s");
    assert!(!known.is_current("s", second));

    assert!(known.claim_listed_probe("s", 0.0, 100.0));
    // Still running, even though the window passed.
    assert!(!known.claim_listed_probe("s", 500.0, 100.0));
    known.listed_probe_done("s");
    assert!(!known.claim_listed_probe("s", 99.0, 100.0));
    assert!(known.claim_listed_probe("s", 100.0, 100.0));
}

#[test]
fn a_connected_tunnel_that_keeps_failing_is_reconnected() {
    let mut known = RemoteServerRuntime::default();
    assert!(!known.tunnel_probed("t", false, true));
    assert!(!known.tunnel_probed("t", true, true));
    assert!(!known.tunnel_probed("t", false, true));
    assert!(!known.tunnel_probed("t", false, false));
    assert!(!known.tunnel_probed("t", false, true));
    assert!(known.tunnel_probed("t", false, true));
    assert!(!known.tunnel_probed("t", false, true));
}

#[test]
fn the_server_identity_is_kept_and_never_replaced() {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    let data = data.to_str().unwrap();
    let id = identity::get_or_create(data).unwrap();
    assert_eq!(identity::get_or_create(data).unwrap(), id);
    let file = dir.path().join("data/server-identity.json");
    std::fs::write(&file, "{}").unwrap();
    assert!(identity::get_or_create(data).is_err());
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "{}");
}

#[test]
fn a_known_identity_outlives_going_offline_and_an_edit_of_the_label_but_not_of_the_address() {
    let store = RemoteServerStore::new(Database::open(":memory:", false).unwrap()).unwrap();
    let input = Js::parse(r#"{"label":"Arm","kind":"devtunnel","tunnelId":"t-1"}"#).unwrap();
    let server = store.create(&input, "s", 1.0).unwrap();
    assert!(store.remember_known_identity(&server, "arm-id", 2.0).unwrap());
    // The same answer again writes nothing.
    assert!(!store.remember_known_identity(&server, "arm-id", 3.0).unwrap());
    let saved = store.update("s", &Js::parse(r#"{"label":"Arm 2"}"#).unwrap(), 4.0).unwrap();
    assert_eq!(saved.prop("knownIdentity"), Js::str("arm-id"));

    // Offline (no answer, the tunnel not connected): still that server.
    let mut known = RemoteServerRuntime::default();
    known.begin_probe("s");
    known.end_probe("s", Some(Js::parse(r#"{"status":"offline","error":"down"}"#).unwrap()));
    assert_eq!(known.runtime(&saved, &Js::Null).prop("serverIdentity"), Js::str("arm-id"));
    // A newer answer counts over the saved one.
    let state = Js::parse(r#"{"status":"online","effectiveUrl":"http://127.0.0.1:9"}"#).unwrap();
    known.begin_probe("s");
    known.end_probe(
        "s",
        Some(Js::parse(r#"{"status":"online","effectiveUrl":"http://127.0.0.1:9","serverIdentity":"new-id"}"#).unwrap()),
    );
    assert_eq!(known.runtime(&saved, &state).prop("serverIdentity"), Js::str("new-id"));

    // An identity read through an old address is not kept for a new one.
    let moved = store.update("s", &Js::parse(r#"{"tunnelId":"t-2"}"#).unwrap(), 5.0).unwrap();
    assert_eq!(moved.prop("knownIdentity"), Js::Undef);
    assert!(!store.remember_known_identity(&saved, "arm-id", 6.0).unwrap());
    assert_eq!(store.list().unwrap()[0].prop("knownIdentity"), Js::Undef);
}
