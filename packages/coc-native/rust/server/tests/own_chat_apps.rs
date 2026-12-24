//! The chat apps when no Node server runs: how they start, what they ask of
//! Node, and the questions of a chat. WhatsApp, Teams, Graph and Microsoft are
//! made up.

mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use coc_base::store_owner::StoreOwners;
use coc_native_core::store::process_ops::{insert_process_json, register_workspace_json};
use coc_server::mcp_sign_ins::Filter;
use coc_server::messaging::{Apps, Messaging};
use coc_server::own_answers::OwnAnswers;
use coc_server::rpc::Upstream;
use coc_server::stores::Stores;
use coc_server::teams_chats::client::Network;
use coc_server::teams_connection::{Pace, TeamsConnection};
use coc_server::without_node::stand_in;
use common::graph::{network, sign_in, Graph, ME, TENANT};
use common::microsoft::Microsoft;
use common::phone::{connection, inbound, Phone};
use hyper::header::HeaderValue;
use serde_json::{json, Value};

const GROUP: &str = "1@g.us";
const PROJECT: &str = "group-p";
const NOW: &str = "2026-01-01T00:00:00.000Z";

struct Server {
    own: Arc<OwnAnswers>,
    stores: Stores,
    phone: Arc<Mutex<Phone>>,
    graph: Arc<Graph>,
    microsoft: Arc<Microsoft>,
    dir: tempfile::TempDir,
}

/// Waits until `found` answers something.
async fn until<T>(what: &str, mut found: impl FnMut() -> Option<T>) -> T {
    for _ in 0..500 {
        if let Some(found) = found() {
            return found;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("never: {what}");
}

/// A server that has read its folder, with both bridges `on`; nothing is
/// connected yet.
async fn start(on: bool, config: &str) -> Server {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_str().unwrap().to_owned();
    let write = |file: &str, text: Value| {
        let file = dir.path().join(file);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text.to_string()).unwrap();
    };
    let group = json!({ "enabled": on, "deviceName": "CoC", "groupJid": GROUP, "groupName": "G" });
    write("messaging/whatsapp/native/config.json", group);
    let selection = json!({ "selectedRepo": "w1", "topics": {}, "outboundIds": [] });
    write("messaging/whatsapp/native/state.json", selection);
    write(
        "teams-messaging.json",
        json!({ "enabled": on, "tenantId": TENANT, "channelName": "coc-host" }),
    );
    write(&format!("repos/{PROJECT}/group.json"), json!({ "name": "P", "members": [] }));
    let config_file = dir.path().join("config.yaml");
    std::fs::write(&config_file, config).unwrap();
    sign_in(dir.path(), ME);

    let owners = StoreOwners::from_env(|_| Some("server".to_owned())).unwrap();
    let mut stores = Stores::for_owners(&owners);
    let settings = stores.settings.clone().unwrap();
    settings.open(config_file.to_str().unwrap(), None).unwrap();
    let chats = stores.chats.clone().unwrap();
    chats.open(&data).unwrap();
    let workspace = json!({ "id": "w1", "name": "Alpha", "rootPath": data, "lastSeenAt": NOW });
    register_workspace_json(&chats.get().unwrap(), &workspace.to_string()).unwrap();

    let phone = Arc::<Mutex<Phone>>::default();
    let (graph, microsoft) = (Graph::with_channel(), Microsoft::new());
    let network = Network { sign_in: Some(microsoft.dependencies()), ..network(&graph) };
    let short = Duration::from_millis(20);
    let pace = Pace { active: short, idle: short, idle_after: short };
    let whatsapp = connection(&phone);
    let teams = TeamsConnection::new(chats.clone(), Some(network), pace);
    let apps = Apps {
        whatsapp: whatsapp.clone(),
        teams: teams.clone(),
        settings,
        transforms: Default::default(),
        locks: stores.chat_delivery.as_ref().map(|delivery| delivery.locks()),
    };
    let (queue, catalog) = (stores.queue.clone().unwrap(), Default::default());
    stores.messaging = Some(Messaging::new(apps, chats, queue, catalog));
    (stores.whatsapp, stores.teams_connection) = (Some(whatsapp), Some(teams));

    let own = OwnAnswers::new(
        stores.clone(),
        Arc::default(),
        (data, config_file.to_str().unwrap().to_owned()),
        "127.0.0.1".to_owned(),
        dir.path(),
        Default::default(),
    );
    let own = Arc::new(own.unwrap());
    own.open_chat_apps().await;
    Server { own, stores, phone, graph, microsoft, dir }
}

impl Server {
    /// As `lib.rs` does once this process stands in for Node.
    async fn begin(&self) {
        let addr = stand_in(self.own.clone()).await.unwrap();
        let node = Upstream { addr, secret: HeaderValue::from_static("s") };
        let stores = &self.stores;
        tokio::spawn(stores.whatsapp.clone().unwrap().relay(node.clone()));
        tokio::spawn(stores.teams_connection.clone().unwrap().relay(node.clone()));
        tokio::spawn(stores.messaging.clone().unwrap().start(node));
        self.own.begin().await;
    }

    async fn ask(&self, name: &str, body: Value) -> Value {
        self.own.answer(name, &body).await.expect(name).unwrap()
    }

    fn teams(&self, key: &str) -> Value {
        self.stores.teams_connection.as_ref().unwrap().shown()[key].take()
    }

    async fn teams_is(&self, status: &str) {
        until(status, || (self.teams("status") == status).then_some(())).await;
    }

    /// What WhatsApp was asked for that contains `what`.
    async fn seen(&self, what: &str) -> String {
        let calls = || self.phone.lock().unwrap().calls.clone();
        until(what, || calls().into_iter().find(|call| call.contains(what))).await
    }

    fn sign_in_of(&self, id: &Value) -> Value {
        let list = self.stores.mcp_sign_ins.as_ref().unwrap().list(&Filter::default());
        let list = json!(list);
        let found = list.as_array().unwrap().iter().find(|of| of["id"] == *id);
        found.cloned().unwrap_or_default()
    }

    async fn sign_in_is(&self, id: &Value, status: &str) -> Value {
        let ended = || Some(self.sign_in_of(id)).filter(|of| of["status"] == status);
        until(status, ended).await
    }

    fn chat(&self, id: &str, workspace: &str, status: &str) {
        let chat = json!({
            "id": id, "type": "chat", "status": status, "promptPreview": "p", "startTime": NOW,
            "metadata": { "type": "chat", "workspaceId": workspace, "mode": "ask" },
        });
        let database = self.stores.chats.as_ref().unwrap().get().unwrap();
        insert_process_json(&database, &chat.to_string(), "[]").unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_apps_that_are_on_connect_once_the_server_is_ready() {
    let server = start(true, "features:\n  teamsBridgeObservability: true\n").await;
    assert_eq!(server.teams("status"), "disconnected");
    assert!(server.phone.lock().unwrap().calls.is_empty());
    server.begin().await;
    server.seen("start").await;
    server.teams_is("connected").await;

    let parts = server.ask("teams-connection-parts", json!({})).await;
    let features = json!({
        "oauthAvailable": true, "teamsOAuthAvailable": true, "teamsBridgeObservabilityEnabled": true,
    });
    assert_eq!(parts["features"], features);
    assert!(parts["ownCommands"].is_object() && parts["reactions"].is_object(), "{parts}");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_apps_that_are_off_stay_off() {
    let server = start(false, "{}").await;
    server.begin().await;
    let refused = server.ask("teams-connection-connect", json!({})).await;
    assert_eq!(refused, json!({ "error": "Teams integration is disabled" }));
    assert!(server.phone.lock().unwrap().calls.is_empty());
    assert!(server.graph.got(common::graph::TEAMS).is_empty());

    let teams = server.stores.teams_connection.as_ref().unwrap();
    assert!(teams.change(json!({ "enabled": true })).await.is_ok());
    assert_eq!(server.ask("teams-connection-connect", json!({})).await, json!({}));
    assert_eq!(server.teams("status"), "connected");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_from_the_group_becomes_a_chat_that_asks_there() {
    let server = start(true, "{}").await;
    server.begin().await;
    server.seen("start").await;
    let message = json!({
        "chatJid": GROUP, "senderJid": GROUP, "fromMe": true, "messageId": "M1", "text": "Run it",
    });
    let observer = server.phone.lock().unwrap().observer.clone().unwrap();
    observer.on_message(inbound(&message)).await;
    server.seen("react 1@g.us M1").await;
    let queue = server.stores.queue.as_ref().unwrap();
    let waiting = queue.read(None, |queue| {
        let tasks = queue.tasks.items().map(|task| task.prop("id").js_string());
        tasks.collect::<Vec<_>>()
    });
    let task = waiting.concat().pop().unwrap();
    let chat = format!("queue_{task}");

    let open = |turn: &'static str, mode: &'static str| {
        let payload = json!({ "kind": "chat", "workspaceId": "w1", "relayRequestId": task });
        let request = json!({ "chatId": chat, "first": true, "mode": mode, "payload": payload });
        server.ask("turn-tools", json!({ "turn": turn, "request": request }))
    };
    let post = |turn: &'static str, questions: Value| {
        let request = json!({ "op": "askUser.posted", "args": [questions] }).to_string();
        let call = json!({ "turn": turn, "tool": "ask_user", "request": request });
        server.ask("agent-tool-op", call)
    };
    let question = |id: &str, kind: &str| json!({ "questionId": id, "batchId": "b", "question": format!("Which {id}?"), "type": kind });
    open("asks", "ask").await;
    open("writes", "autopilot").await;
    // On the pages only: that of an agent that may write, approvals and secrets.
    post("writes", json!([question("write", "text")])).await;
    let mut approval = question("approval", "text");
    approval["approval"] = json!({ "kind": "command" });
    post("asks", json!([approval, question("secret", "sensitive-input")])).await;
    post("asks", json!([question("database", "text"), question("key", "sensitive-input")])).await;
    server.seen("Which database?").await;
    let calls = server.phone.lock().unwrap().calls.join("\n");
    assert_eq!(calls.matches("Which ").count(), 1, "{calls}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_project_has_the_chat_its_messages_go_to() {
    let server = start(false, "features:\n  botManagedConversations: true\n").await;
    let ask =
        |name: &'static str, input: Value| server.ask(name, json!({ "input": input.to_string() }));
    assert_eq!(ask("messaging-controls-chats", json!({})).await, true);
    let of = |id: &str| json!({ "workspaceId": id });
    assert_eq!(ask("messaging-project-chat", of("w1")).await, Value::Null);
    assert_eq!(ask("messaging-project-chat", of(PROJECT)).await, Value::Null);
    for (id, workspace, status, found) in [
        ("lead", PROJECT, "completed", true),
        ("failed", PROJECT, "failed", false),
        ("moved", "w1", "completed", false),
        ("queue_gone", "", "", false),
    ] {
        if !status.is_empty() {
            server.chat(id, workspace, status);
        }
        let group = json!({ "name": "P", "members": [], "orchestratorProcessId": id });
        let file = server.dir.path().join("repos").join(PROJECT).join("group.json");
        std::fs::write(file, group.to_string()).unwrap();
        let expected = if found { json!(id) } else { Value::Null };
        assert_eq!(ask("messaging-project-chat", of(PROJECT)).await, expected, "{id}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_teams_chats_follow_their_region_and_the_settings() {
    let server = start(false, "{}").await;
    let chats = server.stores.teams_chats.clone().unwrap();
    let says = |words: &'static str| {
        let chats = chats.clone();
        async move { until(words, || (chats.status().error == words).then_some(())).await }
    };
    let no_region = "Set the Teams IC3 region in Admin > Teams to see your chats.";
    says(no_region).await;
    // Found by asking Teams: saved, and used before the search goes on.
    assert!(server.own.hear("teams-region-found", &json!({ "region": "emea" })).await);
    assert_eq!((server.teams("ic3Region"), &*chats.status().error), (json!("emea"), ""));
    server.begin().await;
    let teams = server.stores.teams_connection.as_ref().unwrap();
    assert!(teams.change(json!({ "ic3Region": null })).await.is_ok());
    says(no_region).await;
    let config = server.dir.path().join("config.yaml");
    let off = coc_native_core::ralph::json::Js::parse(r#"{"features":{"teamsMessages":false}}"#);
    server.stores.settings.as_ref().unwrap().open(config.to_str().unwrap(), off).unwrap();
    says("Messages is turned off in Admin > Teams.").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_waits_in_the_list_until_it_ends() {
    let server = start(false, "{}").await;
    let pending = |id: Value| {
        server.ask("mcp-teams-messaging-sign-in", json!({ "op": "isPending", "id": id }))
    };
    let begin = || async { server.ask("teams-connection-sign-in", json!({})).await };
    let first = begin().await["signIn"].take();
    let id = &first["requestId"];
    let entry = server.sign_in_of(id);
    assert_eq!(
        (&entry["serverName"], &entry["status"]),
        (&json!("Teams messaging"), &json!("pending"))
    );
    assert_eq!(pending(id.clone()).await, true);
    let busy = begin().await;
    let already = "Microsoft Teams authorization is already in progress";
    assert_eq!(busy, json!({ "error": already, "kind": "failed" }));
    server.microsoft.sign_in(first["authorizationUrl"].as_str().unwrap(), ME).await;
    server.sign_in_is(id, "completed").await;
    assert_eq!(pending(id.clone()).await, false);

    // Cancelled in the list, and ended with the connection it was for.
    let second = begin().await["signIn"]["requestId"].take();
    server.ask("mcp-teams-messaging-sign-in", json!({ "op": "cancel", "id": second })).await;
    assert_eq!(pending(second.clone()).await, false);
    let why = "Microsoft sign-in was interrupted";
    assert_eq!(server.sign_in_is(&second, "failed").await["error"], why);
    let third = begin().await["signIn"]["requestId"].take();
    let teams = server.stores.teams_connection.as_ref().unwrap();
    assert!(teams.change(json!({ "clientId": TENANT })).await.is_ok());
    assert_eq!(server.sign_in_is(&third, "failed").await["error"], why);

    assert!(teams.change(json!({ "tenantId": "" })).await.is_ok());
    assert_eq!(begin().await["kind"], "invalid");
}
