//! The Teams chats against messaging-sdk's mock Teams server: nothing here
//! reaches Teams, and the sign-in is a made-up token.

mod common;

use std::future::Future;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use base64::prelude::{Engine, BASE64_URL_SAFE_NO_PAD};
use coc_api::v1::watch_messages_response::Event;
use coc_server::account_chats::AccountChats;
use coc_server::services::watch_messaging::WatchedMessaging;
use coc_server::teams_chats::channels::StoredGraphTokens;
use coc_server::teams_chats::client::{Network, TokenSource};
use coc_server::teams_chats::{Pace, TeamsChats};
use common::Front;
use serde_json::{json, Value};
use teams::mock::{MockChatKind, MockController, MockTeamsServer};

const ME: &str = "00000000-0000-0000-0000-000000000001";
const OTHER_ME: &str = "00000000-0000-0000-0000-000000000002";
const ANN: &str = "00000000-0000-0000-0000-0000000000aa";
const IMMEDIATE: Pace = Pace {
    retry: Duration::from_millis(10),
    max_retry: Duration::from_millis(40),
    debounce: Duration::from_millis(10),
    read_sync: Duration::from_secs(60),
    periodic_sync: Duration::from_secs(60),
    search_again: Duration::ZERO,
};

/// The Azure CLI's sign-in: the user id, or signed out.
struct SignIn(Mutex<Option<&'static str>>);

#[async_trait]
impl TokenSource for SignIn {
    async fn token(&self, _: bool) -> Option<String> {
        let user = (*self.0.lock().unwrap())?;
        let expires = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs() + 3600;
        let claims = json!({
            "aud": "https://ic3.teams.office.com", "exp": expires, "oid": user,
            "tid": "00000000-0000-0000-0000-000000000010", "name": "Fixture",
        });
        Some(format!("header.{}.signature", BASE64_URL_SAFE_NO_PAD.encode(claims.to_string())))
    }
}

struct Setup {
    teams: MockController,
    sign_in: Arc<SignIn>,
    chats: TeamsChats,
    front: Front,
    dir: tempfile::TempDir,
}

impl Setup {
    /// A front on a mock Teams, not configured yet.
    async fn new(pace: Pace) -> Setup {
        let server = MockTeamsServer::new(ME, "Fixture");
        let teams = server.controller();
        teams.add_user(ANN, "Ann Lee");
        let sign_in = Arc::new(SignIn(Mutex::new(Some(ME))));
        let network = Network {
            sign_in: None,
            tokens: sign_in.clone(),
            http: Arc::new(server.clone()),
            live: Arc::new(server),
            graph: Arc::new(StoredGraphTokens),
        };
        let chats = TeamsChats::new(Some(network), pace);
        let front = Front::with_teams(&chats).await;
        Setup { teams, sign_in, chats, front, dir: tempfile::tempdir().unwrap() }
    }

    async fn ready(pace: Pace) -> Setup {
        let setup = Self::new(pace).await;
        assert_eq!(setup.configure(json!("amer"), true).await, json!({ "result": null }));
        setup
    }

    async fn configure(&self, region: Value, enabled: bool) -> Value {
        let dir = self.dir.path().to_str().unwrap();
        let body = json!({ "dataDir": dir, "region": region, "enabled": enabled });
        self.front.store("teams_chats/configure", body).await
    }

    async fn watch(&self, viewers: bool) -> Value {
        self.front.store("teams_chats/watch", json!({ "viewers": viewers })).await
    }

    async fn rpc(&self, method: &str, request: Value) -> Value {
        self.front.rpc(&format!("MessagingService/{method}"), request).await
    }

    /// The live events Node got since the last call.
    fn events(&self) -> Vec<Value> {
        let got = self.front.node_got().into_iter();
        got.filter(|(path, _)| path.ends_with("/event/teams-chats-event"))
            .map(|(_, body)| {
                let body: Value = serde_json::from_str(&body).unwrap();
                serde_json::from_str(body["event"].as_str().unwrap()).unwrap()
            })
            .collect()
    }

    /// Waits for a live event that has `text`; drops the ones before it.
    async fn event(&self, text: &str) -> Value {
        let find = || async { self.events().into_iter().find(|e| e.to_string().contains(text)) };
        until(text, find).await
    }
}

async fn until<T, F: Future<Output = Option<T>>>(what: &str, mut check: impl FnMut() -> F) -> T {
    for _ in 0..800 {
        if let Some(found) = check().await {
            return found;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("waited too long for {what}");
}

/// Swaps message ids, which are times, for the script's names, and times for
/// `<time>`.
fn named(value: &Value, ids: &[(String, String)]) -> Value {
    match value {
        Value::Object(map) => map.iter().map(|(k, v)| (k.clone(), named(v, ids))).collect(),
        Value::Array(items) => items.iter().map(|v| named(v, ids)).collect(),
        Value::String(text) if text.ends_with('Z') && text.get(10..11) == Some("T") => {
            json!("<time>")
        }
        Value::String(text) => {
            json!(ids.iter().fold(text.clone(), |t, (name, id)| t.replace(id, name)))
        }
        other => other.clone(),
    }
}

/// `fixtures/teams-chats.json` is one conversation and Node's answers to it
/// (coc's `test/server/teams-chats-parity.test.ts` checks and records them).
/// The requests go to the public port and to Node's channel in turn.
#[tokio::test(flavor = "multi_thread")]
async fn answers_one_teams_conversation_as_node_does() {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/teams-chats.json");
    let script: Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
    let setup = Setup::ready(IMMEDIATE).await;
    let teams = &setup.teams;
    let mut ids: Vec<(String, String)> = Vec::new();
    let mut waiting: Vec<Value> = Vec::new();
    for (index, step) in script["steps"].as_array().unwrap().iter().enumerate() {
        let real = |value: &Value| -> Value {
            let text = value.to_string();
            let text = ids.iter().fold(text, |text, (name, id)| text.replace(name, id));
            serde_json::from_str(&text).unwrap()
        };
        let text = |field: &str| step[field].as_str();
        let message = real(&json!(format!("<{}>", text("message").unwrap_or_default())));
        let message = message.as_str().unwrap().to_owned();
        let html = text("html").unwrap_or_default();
        let name = format!("<{}>", text("as").unwrap_or_default());
        if let Some(kind) = text("chat") {
            let kind = if kind == "group" { MockChatKind::Group } else { MockChatKind::OneOnOne };
            teams.create_chat(kind, text("topic"), &[ANN]);
        }
        if let Some(chat) = text("typing") {
            teams.typing_as(ANN, chat);
        }
        if let Some(chat) = text("edit") {
            teams.edit_as(ANN, chat, &message, html);
        }
        if let Some(chat) = text("delete") {
            teams.delete_as(ANN, chat, &message);
        }
        if let Some(status) = step["fail"].as_u64() {
            teams.fail_next(None, status as u16, None);
        }
        if step["signOut"] == true {
            teams.sign_out();
        }
        if step["watch"] == true {
            setup.watch(true).await;
            until("the live connection", || async { (teams.connections() > 0).then_some(()) })
                .await;
        }
        let mut answer = None;
        if let Some(part) = text("event") {
            let what = format!("step {index} {step}");
            for _ in 0..800 {
                waiting.extend(setup.events().iter().map(|event| named(event, &ids)));
                if let Some(at) = waiting.iter().position(|e| e.to_string().contains(part)) {
                    answer = waiting.drain(..=at).next_back();
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert!(answer.is_some(), "no event for {what}: {waiting:?}");
        }
        if let Some(method) = text("call") {
            let request = real(&step["request"]);
            let ready = step.get("until").map(|part| real(part).as_str().unwrap().to_owned());
            let got = until(method, || async {
                // Changes to the notification policy come through Node.
                let direct = index % 2 == 0 && request.get("notifyPolicy").is_none();
                let got = if direct {
                    setup.rpc(method, request.clone()).await
                } else {
                    let body = json!({ "method": method, "request": request.to_string() });
                    let got = setup.front.store("teams_chats/call", body).await["result"].take();
                    got.as_str().map(|text| serde_json::from_str(text).unwrap()).unwrap_or(got)
                };
                ready.as_ref().is_none_or(|part| got.to_string().contains(part)).then_some(got)
            });
            answer = Some(got.await);
        }
        if let Some(chat) = text("post") {
            let id = teams.post_as(ANN, chat, html);
            ids.push((name, id));
        } else if step.get("as").is_some() {
            let id = answer.as_ref().unwrap()["messageId"].as_str().unwrap().to_owned();
            ids.push((name, id));
        }
        if let Some(answer) = answer {
            assert_eq!(named(&answer, &ids), step["response"], "step {index} {step}");
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn finds_the_region_only_when_the_status_is_read_and_node_saves_it() {
    let setup = Setup::new(IMMEDIATE).await;
    setup.configure(Value::Null, true).await;
    let listed = setup.rpc("ListConversations", json!({})).await;
    assert_eq!(listed["code"], "failed_precondition");
    assert_eq!(setup.teams.requests().len(), 0);

    // Off: nothing asks Teams.
    setup.configure(Value::Null, false).await;
    let status = setup.rpc("GetMessagingStatus", json!({})).await;
    assert_eq!(status["error"], "Messages is turned off in Admin > Teams.");
    assert_eq!(setup.teams.requests().len(), 0);

    setup.configure(Value::Null, true).await;
    *setup.sign_in.0.lock().unwrap() = None;
    let status = setup.rpc("GetMessagingStatus", json!({})).await;
    assert_eq!(status["state"], "MESSAGING_STATE_NOT_CONFIGURED");
    assert!(status["error"].as_str().unwrap().contains("az login"), "{status}");

    *setup.sign_in.0.lock().unwrap() = Some(ME);
    // The first region fails, so the second one is the answer.
    setup.teams.fail_next(None, 500, None);
    setup.front.node_got();
    setup.rpc("GetMessagingStatus", json!({})).await;
    let told = setup.front.node_got();
    let (path, body) = told.last().unwrap();
    assert!(path.ends_with("/event/teams-region-found"), "{path}");
    assert_eq!(body, r#"{"region":"emea"}"#);
}

#[tokio::test(flavor = "multi_thread")]
async fn pages_history_from_teams_and_then_from_the_store() {
    let setup = Setup::ready(IMMEDIATE).await;
    let chat = setup.teams.create_chat(MockChatKind::Group, Some("Long"), &[ANN]);
    for n in 0..120 {
        setup.teams.post_as(ANN, &chat, &format!("<p>line {n:03}</p>"));
    }
    let mut seen = Vec::new();
    let mut page = json!({});
    let mut from_store = 0;
    for _ in 0..12 {
        let token = page["nextPageToken"].as_str().unwrap_or_default().to_owned();
        from_store += usize::from(token.starts_with("store:"));
        let request = json!({ "conversationId": chat, "pageToken": token });
        page = setup.rpc("ListChatMessages", request).await;
        let texts = page["messages"].as_array().into_iter().flatten();
        seen.extend(texts.map(|m| m["text"].as_str().unwrap().trim().to_owned()));
        if page.get("nextPageToken").is_none() {
            break;
        }
    }
    let all: Vec<String> = (0..120).rev().map(|n| format!("line {n:03}")).collect();
    assert_eq!(seen, all);
    assert_eq!(from_store, 0, "the first list came from Teams, so its tokens do too");

    // The first list also filled the store.
    let request = json!({ "conversationId": chat });
    let first = until("a store page", || async {
        let page = setup.rpc("ListChatMessages", request.clone()).await;
        let token = page["nextPageToken"].as_str().unwrap_or_default().to_owned();
        token.starts_with("store:").then_some((page, token))
    });
    let (first, token) = first.await;
    assert_eq!(first["messages"].as_array().unwrap().len(), 50);
    let next =
        setup.rpc("ListChatMessages", json!({ "conversationId": chat, "pageToken": token })).await;
    assert_eq!(next["messages"][0]["text"].as_str().unwrap().trim(), "line 069");
    // A page token belongs to the list that gave it.
    let teams_page = setup.rpc("ListConversations", json!({ "pageToken": token })).await;
    assert_eq!(teams_page["code"], "invalid_argument");
}

#[tokio::test(flavor = "multi_thread")]
async fn never_shows_another_accounts_stored_chats() {
    let setup = Setup::ready(IMMEDIATE).await;
    let chat = setup.teams.create_chat(MockChatKind::Group, Some("Mine"), &[ANN]);
    setup.teams.post_as(ANN, &chat, "<p>secret plan</p>");
    setup.rpc("GetMessagingStatus", json!({})).await;
    setup.rpc("ListConversations", json!({})).await;
    let search = json!({ "query": "secret" });
    until("the store", || async {
        let found = setup.rpc("SearchMessages", search.clone()).await;
        found.get("hits").is_some().then_some(())
    })
    .await;

    // Another account in the Azure CLI: no write goes out as the wrong person,
    // and once the new one is known the old one's chats are gone.
    *setup.sign_in.0.lock().unwrap() = Some(OTHER_ME);
    setup.teams.fail_next(None, 401, None);
    setup.rpc("SendTyping", json!({ "conversationId": chat })).await;
    let send = json!({ "conversationId": chat, "text": "hello" });
    let refused = setup.rpc("SendChatMessage", send).await;
    assert_eq!(refused["code"], "unauthenticated", "{refused}");
    assert_eq!(setup.teams.messages(&chat).len(), 1);
    let status = setup.rpc("GetMessagingStatus", json!({})).await;
    assert_eq!(status["account"]["userId"], OTHER_ME);
    assert_eq!(setup.rpc("SearchMessages", search).await, json!({}));
}

#[tokio::test(flavor = "multi_thread")]
async fn watches_only_for_viewers_and_starts_again_after_a_drop() {
    let setup = Setup::ready(IMMEDIATE).await;
    let teams = &setup.teams;
    let chat = teams.create_chat(MockChatKind::OneOnOne, None, &[ANN]);
    let connected = |count: usize| async move {
        until("the connections", || async { (teams.connections() == count).then_some(()) }).await
    };
    let first = setup.watch(true).await;
    assert_eq!(
        first,
        json!({ "result": { "statusChanged": { "state": "MESSAGING_STATE_READY" } } })
    );
    connected(1).await;
    // A second viewer shares the connection.
    setup.watch(true).await;
    teams.post_as(ANN, &chat, "<p>one</p>");
    setup.event("messageAdded").await;

    teams.refuse_connections(1);
    teams.drop_connections();
    setup.event("reconcile").await;
    connected(1).await;
    teams.post_as(ANN, &chat, "<p>after the drop</p>");
    setup.event("after the drop").await;

    // Off and on again: the viewers stay, and get the live chats back.
    setup.configure(json!("amer"), false).await;
    let status = setup.event("statusChanged").await;
    assert_eq!(status["statusChanged"], json!({ "state": "MESSAGING_STATE_NOT_CONFIGURED" }));
    connected(0).await;
    setup.configure(json!("amer"), true).await;
    connected(1).await;

    setup.watch(false).await;
    connected(0).await;
    teams.post_as(ANN, &chat, "<p>nobody looks</p>");
    tokio::time::sleep(Duration::from_millis(100)).await;
    // An event from before may still have been on its way.
    let late = setup.events().into_iter().find(|e| e.to_string().contains("nobody looks"));
    assert_eq!(late, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn node_gets_events_in_order_and_a_read_again_after_it_missed_one() {
    let setup = Setup::ready(IMMEDIATE).await;
    let chat = setup.teams.create_chat(MockChatKind::OneOnOne, None, &[ANN]);
    setup.watch(true).await;
    let connected = || async { (setup.teams.connections() == 1).then_some(()) };
    until("the live connection", connected).await;
    let posted: Vec<String> =
        (0..20).map(|n| setup.teams.post_as(ANN, &chat, &format!("<p>{n}</p>"))).collect();
    let mut added = Vec::new();
    until("every message", || {
        for event in setup.events() {
            if let Some(id) = event["messageAdded"]["id"].as_str() {
                added.push(id.to_owned());
            }
        }
        let done = added.len() == posted.len();
        async move { done.then_some(()) }
    })
    .await;
    assert_eq!(added, posted);

    setup.front.set_node_down(true);
    setup.teams.post_as(ANN, &chat, "<p>missed</p>");
    tokio::time::sleep(Duration::from_millis(200)).await;
    setup.front.set_node_down(false);
    let event = setup.event("overflow").await;
    assert_eq!(event["reconcile"], json!({ "reason": "overflow" }));
    assert_eq!(event["totalUnread"], 21);
}

#[tokio::test(flavor = "multi_thread")]
async fn keeps_settings_and_refuses_what_node_must_not_ask() {
    let setup = Setup::ready(IMMEDIATE).await;
    let chat = setup.teams.create_chat(MockChatKind::OneOnOne, None, &[ANN]);
    let update = json!({ "conversationId": chat, "updateMask": "muted", "muted": true });
    setup.rpc("UpdateConversation", update).await;
    let file = setup.dir.path().join("messaging").join("teams-chats.json");
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
    assert_eq!(saved["muted"], json!([chat]));

    let elsewhere = json!({ "dataDir": "/elsewhere", "region": "amer", "enabled": true });
    let refusals = [
        ("configure", elsewhere, "invalid_argument"),
        (
            "configure",
            json!({ "dataDir": "/x", "region": "mars", "enabled": true }),
            "invalid_argument",
        ),
        ("call", json!({ "method": "GetChannelBinding", "request": "{}" }), "not_found"),
        ("call", json!({ "method": "SendTyping", "request": "[" }), "invalid_argument"),
    ];
    for (op, body, code) in refusals {
        let answer = setup.front.store(&format!("teams_chats/{op}"), body).await;
        assert_eq!(answer["error"]["code"], code, "{op} {answer}");
    }
    // What stays in Node.
    assert_eq!(setup.rpc("GetChannelBinding", json!({})).await, "node");
}

#[tokio::test(flavor = "multi_thread")]
async fn accounts_and_the_shared_policy_are_nodes() {
    let setup = Setup::ready(IMMEDIATE).await;
    let chat = setup.teams.create_chat(MockChatKind::OneOnOne, None, &[ANN]);
    let about = |id: &str| json!({ "conversationId": id, "messageId": "1", "text": "hi" });
    let policy = json!({
        "conversationId": chat, "updateMask": "muted,notifyPolicy", "muted": true,
        "notifyPolicy": { "doNotDisturb": true },
    });
    let nodes = [
        ("GetMessagingStatus", json!({ "provider": "MESSAGING_PROVIDER_SLACK" })),
        ("SearchMessages", json!({ "provider": "MESSAGING_PROVIDER_SLACK", "query": "hi" })),
        ("SearchMessages", json!({ "conversationId": "slack/T1/D1", "query": "hi" })),
        ("ListChatMessages", about("slack/T1/D1")),
        ("SendChatMessage", about("slack/T1/D1")),
        ("EditChatMessage", about("slack/T1/D1")),
        ("DeleteChatMessage", about("slack/T1/D1")),
        ("UpdateConversation", policy),
    ];
    for (method, request) in nodes {
        assert_eq!(setup.rpc(method, request).await, "node", "{method}");
    }
    // Nothing was done here first.
    assert!(!setup.dir.path().join("messaging").join("teams-chats.json").exists());
    let teams = json!({ "provider": "MESSAGING_PROVIDER_TEAMS" });
    assert_eq!(setup.rpc("GetMessagingStatus", teams).await["state"], "MESSAGING_STATE_READY");
}

#[tokio::test(flavor = "multi_thread")]
async fn networks_without_chats_here_are_not_answered_by_teams() {
    let setup = Setup::ready(IMMEDIATE).await;
    let whatsapp = json!({ "provider": "MESSAGING_PROVIDER_WHATSAPP", "query": "hi" });
    let elsewhere = json!({ "conversationId": "matrix/x/!room", "messageId": "1", "text": "hi" });
    for (method, request) in [
        ("GetMessagingStatus", json!({ "provider": 99 })),
        ("ListConversations", json!({ "provider": 99 })),
        ("ListTeams", json!({ "provider": 99 })),
        ("SearchMessages", whatsapp),
        ("ListChatMessages", elsewhere.clone()),
        ("SendChatMessage", elsewhere.clone()),
        ("UpdateConversation", elsewhere),
    ] {
        let answer = setup.rpc(method, request).await;
        assert_eq!(answer["code"], "invalid_argument", "{method}: {answer}");
    }
}

/// A stream made here, without Node: the connection runs for as long as
/// anybody looks, here or in Node.
#[tokio::test(flavor = "multi_thread")]
async fn a_stream_made_here_follows_the_chats_beside_node() {
    let setup = Setup::ready(IMMEDIATE).await;
    let teams = &setup.teams;
    let chat = teams.create_chat(MockChatKind::OneOnOne, None, &[ANN]);
    let connected = |count: usize| async move {
        until("the connections", || async { (teams.connections() == count).then_some(()) }).await
    };
    let open = || WatchedMessaging::open(&setup.chats, &AccountChats::default());
    let (mut watched, first) = open();
    let first: Vec<_> = first.into_iter().map(|event| event.event.unwrap()).collect();
    // Every account's state, then Teams'.
    let [.., account, Event::StatusChanged(status), Event::Reconcile(reconcile)] = &first[..]
    else {
        panic!("{first:?}")
    };
    assert!(matches!(account, Event::NetworkStatusChanged(_)));
    assert_eq!(status.state(), coc_api::v1::MessagingState::Ready);
    assert_eq!(reconcile.reason, "startup");
    connected(1).await;

    let added = async |watched: &mut WatchedMessaging, text: &str| loop {
        let next = tokio::time::timeout(Duration::from_secs(10), watched.next()).await;
        for event in next.expect("an event in time") {
            if matches!(&event.event, Some(Event::MessageAdded(added)) if added.text.trim() == text)
            {
                return;
            }
        }
    };
    teams.post_as(ANN, &chat, "<p>one</p>");
    added(&mut watched, "one").await;
    assert_eq!(setup.events(), Vec::<Value>::new(), "Node has no viewers");

    // Node's viewers come and go beside it.
    setup.watch(true).await;
    teams.post_as(ANN, &chat, "<p>two</p>");
    added(&mut watched, "two").await;
    setup.event("two").await;
    setup.watch(false).await;
    teams.post_as(ANN, &chat, "<p>three</p>");
    added(&mut watched, "three").await;

    // One that does not keep up is told to read again, then goes on.
    let (mut slow, _) = open();
    for n in 0..300 {
        teams.post_as(ANN, &chat, &format!("<p>{n} of many</p>"));
        added(&mut watched, &format!("{n} of many")).await;
    }
    let next = slow.next().await;
    assert!(matches!(&next[0].event, Some(Event::Reconcile(it)) if it.reason == "overflow"));
    teams.post_as(ANN, &chat, "<p>after</p>");
    added(&mut slow, "after").await;
    drop(slow);
    assert_eq!(teams.connections(), 1);
    drop(watched);
    connected(0).await;
}
