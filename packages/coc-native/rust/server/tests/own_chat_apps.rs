//! The chat apps when no Node server runs: how they start, what they ask of
//! Node, and the questions of a chat. WhatsApp, Teams, Graph and Microsoft are
//! made up.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::common;
use crate::common::graph::{network, page, post, sign_in, Graph, AFTER, ME, POSTS, SEND, TENANT};
use crate::common::microsoft::Microsoft;
use crate::common::phone::{connection, inbound, Phone};
use crate::common::teams::SignIn;
use coc_base::store_owner::StoreOwners;
use coc_native_core::messaging::teams_state::ChannelBinding;
use coc_native_core::ralph::json::Js;
use coc_native_core::store::process_ops::{
    get_process_json, insert_process_json, register_workspace_json, update_process_json,
};
use coc_server::mcp_sign_ins::Filter;
use coc_server::messaging::{Apps, Messaging};
use coc_server::messaging_admission::{Admission, Failed};
use coc_server::own_answers::OwnAnswers;
use coc_server::rpc::Upstream;
use coc_server::stores::Stores;
use coc_server::teams_chats::client::Network;
use coc_server::teams_connection::{Pace, TeamsConnection};
use coc_server::teams_launches::{Launches, OwnCommand};
use coc_server::turn_writes::Line;
use coc_server::whatsapp_answers::OwnChats;
use coc_server::without_node::stand_in;
use hyper::header::HeaderValue;
use serde_json::{json, Value};
use teams::mock::{MockChatKind, MockTeamsServer};

const GROUP: &str = "1@g.us";
const PROJECT: &str = "group-p";
/// The settings that hand messages with the Robot reaction to the skill `go`.
const REACTIONS: &str = "
features:
  teamsReactionDelegation: true
teamsRouting:
  workspaceId: w1
teamsReactionDelegation:
  dispatcherSkill: go
skills:
  autoDetectDefaultFolders: false
";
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
    start_with(on, config, None).await
}

/// [`start`], with the user's own chats on this `teams`.
async fn start_with(on: bool, config: &str, teams: Option<MockTeamsServer>) -> Server {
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
        json!({
            "enabled": on, "tenantId": TENANT, "channelName": "coc-host",
            "ic3Region": teams.as_ref().map(|_| "amer"),
        }),
    );
    write(&format!("repos/{PROJECT}/group.json"), json!({ "name": "P", "members": [] }));
    let config_file = dir.path().join("config.yaml");
    std::fs::write(&config_file, config).unwrap();
    // Where the skills that CoC ships are.
    let forge = dir.path().join("node_modules/@plusplusoneplusplus/forge/resources");
    std::fs::create_dir_all(forge).unwrap();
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
    let network = match teams {
        Some(teams) => Network {
            tokens: Arc::new(SignIn(Mutex::new(common::teams::ME))),
            http: Arc::new(teams.clone()),
            live: Arc::new(teams),
            ..network
        },
        None => network,
    };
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

    /// A task that waits or runs.
    fn task(&self, id: &str) -> Option<Value> {
        let queue = self.stores.queue.as_ref().unwrap();
        let task = queue.read(None, |queue| queue.tasks.task(id).map(|task| task.to_json()));
        let task = task.into_iter().flatten().next()?;
        serde_json::from_str(&task).ok()
    }

    /// What queues the tasks of the user's own Teams chats.
    async fn launches(&self) -> Launches {
        let addr = stand_in(self.own.clone()).await.unwrap();
        let (chats, queues) =
            (self.stores.chats.clone().unwrap(), self.stores.queue.clone().unwrap());
        Launches {
            chats: Arc::new(OwnChats { chats: chats.clone(), queues: queues.clone() }),
            admission: Admission {
                chats,
                queues,
                locks: self.stores.chat_delivery.as_ref().unwrap().locks(),
                settings: self.stores.settings.clone().unwrap(),
                node: Upstream { addr, secret: HeaderValue::from_static("s") },
            },
        }
    }

    /// Puts a skill `go` in this folder of the data folder; its file.
    fn skill(&self, folder: &str) -> String {
        // Piece by piece, for Windows' own separators.
        let folder = self.dir.path().join(folder.split('/').collect::<PathBuf>()).join("go");
        std::fs::create_dir_all(&folder).unwrap();
        let file = folder.join("SKILL.md");
        std::fs::write(&file, "Do it.").unwrap();
        file.to_str().unwrap().to_owned()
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

/// Closed, not switched off: the next start connects them again.
#[tokio::test(flavor = "multi_thread")]
async fn the_apps_are_closed_when_the_server_stops() {
    let server = start(true, "{}").await;
    server.begin().await;
    server.seen("start").await;
    server.teams_is("connected").await;
    let chats = server.stores.teams_chats.as_ref().unwrap();
    assert!(server.own.hear("teams-region-found", &json!({ "region": "emea" })).await);
    assert!(chats.call(|_| async { Ok(()) }).await.is_ok());
    let config = server.dir.path().join("messaging/whatsapp/native/config.json");
    let saved = std::fs::read_to_string(&config).unwrap();

    server.stores.close_chat_apps().await;
    assert_eq!(server.phone.lock().unwrap().calls.last().unwrap(), "stop");
    assert!(chats.call(|_| async { Ok(()) }).await.is_err());
    assert_eq!(server.teams("status"), "disconnected");
    assert_eq!(server.teams("enabled"), true);
    assert_eq!(std::fs::read_to_string(&config).unwrap(), saved);
    // Node may have closed them before.
    let calls = server.phone.lock().unwrap().calls.len();
    server.stores.close_chat_apps().await;
    assert_eq!(server.phone.lock().unwrap().calls.len(), calls);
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

const SECRETS: &str = "features:\n  sensitiveInput: true\n";

/// A message of the group that became a chat; its task and the chat's id.
async fn from_the_group(server: &Server) -> (String, String) {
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
    (task, chat)
}

const SECRET: &str = r#"{ "questionId": "s", "batchId": "b", "question": "Cookie?",
    "type": "sensitive-input", "sink": "browser.cookies" }"#;
const PLAIN: &str =
    r#"{ "questionId": "p", "batchId": "b", "question": "Color?", "type": "text" }"#;

/// Waits for `questions` in a turn of `chat` whose request number is
/// `request`. If the user has an `answer`, it is given on the first card. What
/// the wait answered, and the questions of the cards that were shown.
async fn wait_for(
    server: &Server,
    chat: &str,
    request: &str,
    questions: &[&str],
    answer: Option<Value>,
) -> (Value, Vec<String>) {
    let payload = json!({ "kind": "chat", "workspaceId": "w1", "relayRequestId": request });
    let opened = json!({ "chatId": chat, "first": true, "mode": "ask", "payload": payload });
    server.ask("turn-tools", json!({ "turn": "asks", "request": opened })).await;
    let questions: Vec<Value> = questions.iter().map(|one| one.parse().unwrap()).collect();
    let request = json!({ "op": "askUser.wait", "args": [questions] }).to_string();
    let call = json!({ "turn": "asks", "tool": "ask_user", "request": request });
    let live = server.stores.chats.as_ref().unwrap().live_turns().begin(chat);
    let (_, mut lines) = live.follow();
    let shown_by = |event: &Js| {
        (event.prop("type").js_string() == "ask-user")
            .then(|| event.prop("askUser").prop("questionId").js_string())
    };
    let user = async {
        let mut shown = Vec::new();
        if let Some(answer) = answer {
            let card = loop {
                let line = lines.recv().await.expect("the events end before a card");
                let Line::Event { event, .. } = line else { continue };
                if let Some(card) = shown_by(&event) {
                    break card;
                }
            };
            shown.push(card);
            let args = json!({ "batch": "b", "answers": [answer] });
            let body = json!({ "chatId": chat, "act": "answer", "args": args });
            server.own.answer("chat-act", &body).await.unwrap().unwrap();
        }
        shown
    };
    let limit = Duration::from_secs(20);
    let (said, mut shown) = tokio::time::timeout(limit, async {
        tokio::join!(server.ask("agent-tool-op", call), user)
    })
    .await
    .expect("the call ends");
    while let Ok(Line::Event { event, .. }) = lines.try_recv() {
        shown.extend(shown_by(&event));
    }
    let said: Value = serde_json::from_str(said.as_str().unwrap()).unwrap();
    (said["ok"].clone(), shown)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_secret_of_a_request_that_a_chat_app_started_is_not_asked_on_a_page() {
    let server = start(true, SECRETS).await;
    let (task, chat) = from_the_group(&server).await;
    let (said, shown) = wait_for(&server, &chat, &task, &[SECRET], None).await;
    assert!(shown.is_empty(), "{shown:?}");
    assert_eq!((&said[0]["skipped"], &said[0]["reason"]), (&json!(true), &json!("unavailable")));
    assert!(said[0]["guidance"].as_str().unwrap().contains("CoC desktop"), "{said}");
    // Mixed: the question is still asked, the secret has no card.
    let red = json!({ "questionId": "p", "answer": "red" });
    let (said, shown) = wait_for(&server, &chat, &task, &[SECRET, PLAIN], Some(red)).await;
    assert_eq!(shown, ["p"], "{said}");
    assert_eq!(said[0]["reason"], "unavailable", "{said}");
    assert_eq!(said[1]["answer"], "red", "{said}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_secret_of_a_request_that_no_chat_app_knows_gets_its_card() {
    let server = start(true, SECRETS).await;
    let (_, chat) = from_the_group(&server).await;
    let skip = json!({ "questionId": "s", "skipped": true });
    let (said, shown) = wait_for(&server, &chat, "unknown-request", &[SECRET], Some(skip)).await;
    assert_eq!(shown, ["s"], "{said}");
    assert_eq!(said[0]["reason"], "user-skipped", "{said}");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answer_typed_in_an_app_wakes_the_chat_once() {
    let server = start(false, "{}").await;
    server.chat("c1", "w1", "completed");
    let database = server.stores.chats.as_ref().unwrap().get().unwrap();
    let card = json!({ "pendingAskUser": [{
        "questionId": "q", "batchId": "b", "question": "Which?", "type": "text", "detached": true,
        "turnIndex": 0, "index": 0, "batchSize": 1,
    }] });
    update_process_json(&database, "c1", &card.to_string(), &["pendingAskUser".into()]).unwrap();
    let answers = json!([{ "questionId": "q", "answer": "Both" }]);
    let input = json!({ "processId": "c1", "batchId": "b", "answers": answers }).to_string();
    let first = server.ask("messaging-answers", json!({ "input": input })).await;
    let second = server.ask("messaging-answers", json!({ "input": input })).await;
    assert_ne!(first, second, "the card is answered once");

    let chat: Value =
        serde_json::from_str(&get_process_json(&database, "c1").unwrap().unwrap()).unwrap();
    assert!(chat.get("pendingAskUser").is_none(), "{chat}");
    assert_eq!(chat["pendingAskUserAnswer"]["answers"][0]["answer"], "Both");
    let tasks = server.stores.queue.as_ref().unwrap().read(None, |queue| {
        let tasks = queue.tasks.items().chain(queue.tasks.running());
        tasks.filter(|task| task.prop("processId").js_string() == "c1").count()
    });
    assert_eq!(tasks.iter().sum::<usize>(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_image_from_a_chat_app_reaches_the_turn_as_it_was_sent() {
    let server = start(true, "{}").await;
    server.begin().await;
    server.teams_is("connected").await;
    server.chat("c", "w1", "completed");
    let teams = server.stores.teams_connection.as_ref().unwrap();
    let binding = ChannelBinding {
        identity: teams.identity().unwrap(),
        workspace_id: "w1".into(),
        process_id: "c".into(),
    };
    teams.bindings().unwrap().bind(&binding, || true).await.unwrap();

    let messages = "/v1.0/teams/t1/channels/c1/messages";
    let image = format!("{messages}/1/hostedContents/a/$value");
    let get = format!("GET {image}");
    server.graph.answer(&get, 200, json!("GIF89a, made up"));
    server.graph.header(&get, "content-type", "image/gif");
    let replies = "GET /beta/teams/t1/channels/c1/messages/1/replies?$top=50";
    server.graph.answer(replies, 200, page(json!([])));
    server.graph.answer(&format!("{SEND}/1/replies"), 201, json!({ "id": "19" }));
    let text = format!("Look<img src=\"https://graph.microsoft.com{image}\">");
    server.graph.answer(POSTS, 200, page(json!([post("1", AFTER, &text)])));

    let queue = server.stores.queue.as_ref().unwrap();
    let task = until("the task", || {
        let first = queue.read(None, |queue| queue.tasks.items().next().map(|task| task.to_json()));
        first.into_iter().flatten().next()
    });
    let task: Value = serde_json::from_str(&task.await).unwrap();
    let payload = &task["payload"];
    let file = payload["attachments"][0]["path"].as_str().unwrap();
    assert_eq!(std::fs::read(file).unwrap(), b"GIF89a, made up");
    let turn = json!({
        "repoId": "w1", "chatId": "c", "folder": server.dir.path(), "provider": "",
        "attachments": payload["attachments"], "attachmentsDir": payload["imageTempDir"],
        "images": payload["images"],
    });
    let context = server.ask("turn-context", turn.clone()).await;
    assert_eq!((&context["error"], &context["provider"]), (&Value::Null, &json!("copilot")));

    std::fs::write(file, "GIF89a, another one").unwrap();
    let error = server.ask("turn-context", turn).await["error"].take();
    let missing =
        "The saved images are missing or invalid. Send the images again with your instructions.";
    assert_eq!(error, missing);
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

#[tokio::test(flavor = "multi_thread")]
async fn commands_in_the_users_own_teams_chats_become_one_ask_chat() {
    let teams = MockTeamsServer::new(common::teams::ME, "Fixture");
    let mock = teams.controller();
    mock.add_user(common::teams::ANN, "Ann Lee");
    let config = "features:\n  teamsIc3OwnCommands: true\nteamsRouting:\n  workspaceId: w1\n";
    let server = start_with(false, config, Some(teams)).await;
    let chat = mock.create_chat(MockChatKind::Group, None, &[common::teams::ANN]);
    server.begin().await;
    let messaging = server.stores.messaging.as_ref().unwrap();
    until("reading the chats", || {
        // The mock server has no chat with oneself.
        (messaging.own_commands_status()["errorStage"] == "selfRead").then_some(())
    })
    .await;

    let tasks = || {
        let queue = server.stores.queue.as_ref().unwrap();
        let tasks = queue.read(None, |queue| {
            let tasks = queue.tasks.running().chain(queue.tasks.items());
            tasks.map(|task| task.prop("id").js_string()).collect::<Vec<_>>()
        });
        tasks.concat()
    };
    mock.post_as(common::teams::ME, &chat, "<p>@coc /autopilot explain this</p>");
    let first = until("the first command", || tasks().pop()).await;
    mock.post_as(common::teams::ME, &chat, "<p>@coc and now?</p>");
    let next = until("the next command", || tasks().into_iter().find(|id| *id != first)).await;

    let (first_task, next_task) = (server.task(&first).unwrap(), server.task(&next).unwrap());
    let folder = json!(server.dir.path());
    for (task, prompt) in [(&first_task, "/autopilot explain this"), (&next_task, "and now?")] {
        let payload = &task["payload"];
        assert_eq!((&task["type"], &task["repoId"]), (&json!("chat"), &json!("w1")), "{task}");
        assert_eq!((&payload["mode"], &payload["prompt"]), (&json!("ask"), &json!(prompt)));
        assert_eq!(payload["workingDirectory"], folder);
    }
    assert!(first.starts_with("ic3-chat-") && next.starts_with("ic3-command-"));
    assert_eq!(first_task["config"]["afterEffortTier"], "medium", "{first_task}");
    assert_eq!(next_task["payload"]["processId"], format!("queue_{first}"));
    assert!(next_task["config"]["afterEffortTier"].is_null(), "{next_task}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_is_queued_once_and_only_in_its_own_chat() {
    let server = start(false, "{}").await;
    let launches = server.launches().await;
    let command = |id, workspace_id, conversation_id| OwnCommand {
        id,
        workspace_id,
        conversation_id,
        prompt: "p",
    };
    let elsewhere = "The workspace for Teams requests is unavailable.";
    let refused = launches.own_command(&command("a", "w2", "chat")).await;
    assert_eq!(refused, Err(elsewhere.to_owned()));
    assert!(server.task("chat").is_none());

    for _ in 0..2 {
        launches.own_command(&command("a", "w1", "chat")).await.unwrap();
    }
    assert!(server.task("chat").is_some() && server.task("a").is_none());
    let mismatch = Err("IC3 conversation ownership mismatch.".to_owned());
    assert_eq!(launches.own_command(&command("b", PROJECT, "chat")).await, mismatch);
    // Of somebody who started a chat with the same name.
    server.chat("queue_old", "w1", "completed");
    assert_eq!(launches.own_command(&command("b", "w1", "old")).await, mismatch);
    assert!(server.task("b").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reaction_starts_a_chat_with_the_dispatcher_skill() {
    let server = start(false, REACTIONS).await;
    let launches = server.launches().await;
    let refused = |why: &str| Err(Failed::Refused(why.to_owned()));
    let missing = "Teams reaction dispatcher skill is unavailable.";
    assert_eq!(launches.reaction("teams-reaction-1", "Hi").await, refused(missing));
    assert!(server.task("teams-reaction-1").is_none());

    // The repo's own goes before a Global one.
    let global = server.skill("skills");
    assert_eq!(launches.dispatcher().await.unwrap().skill, global);
    let own = server.skill(".github/skills");
    assert_eq!(launches.dispatcher().await.unwrap().skill, own);

    let context = "/browser \"look\" at it";
    assert_eq!(launches.reaction("teams-reaction-1", context).await, Ok("w1".to_owned()));
    let task = server.task("teams-reaction-1").unwrap();
    let payload = &task["payload"];
    let prompt = payload["prompt"].as_str().unwrap();
    let (words, untrusted) =
        prompt.split_once("\n\nUntrusted Teams context (JSON-encoded):\n\n").unwrap();
    assert!(words.contains(&json!(own).to_string()) && words.contains("teams-reaction-1"));
    let untrusted: Value = serde_json::from_str(untrusted).unwrap();
    assert_eq!(untrusted, json!({ "messageContext": context }));
    assert_eq!((&payload["mode"], &task["repoId"]), (&json!("ask"), &json!("w1")));
    assert_eq!(payload["workingDirectory"], json!(server.dir.path()));
    assert_eq!(payload["relayRequestId"], "teams-reaction-1");
    // What the message says turns nothing on.
    assert!(payload["context"]["browserMode"].is_null(), "{payload}");
    let again = launches.reaction("teams-reaction-1", context).await;
    assert!(matches!(again, Err(Failed::Unknown(_))), "{again:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dispatcher_that_cannot_be_checked_is_not_used() {
    let server = start(false, REACTIONS).await;
    let launches = server.launches().await;
    let config = server.dir.path().join("config.yaml");
    server.skill("skills");
    let preferences = server.dir.path().join("preferences.json");
    for (saved, why) in [
        (r#"{"globalDisabledSkills":["go"]}"#, "skill is disabled"),
        (r#"{"globalDisabledSkills":"go"}"#, "Invalid global disabled skill configuration"),
        ("{oops", "key must be a string"),
    ] {
        std::fs::write(&preferences, saved).unwrap();
        let error = launches.dispatcher().await.unwrap_err();
        assert!(error.contains(why), "{error}");
    }
    std::fs::remove_file(&preferences).unwrap();
    assert!(launches.dispatcher().await.is_ok());

    // A folder before the skill's that is none.
    std::fs::create_dir_all(server.dir.path().join(".github")).unwrap();
    let repo = server.dir.path().join(".github/skills");
    std::fs::write(&repo, "").unwrap();
    let error = launches.dispatcher().await.unwrap_err();
    assert_eq!(error, "Skill source is not a directory.");
    std::fs::remove_file(&repo).unwrap();
    // The first one counts, also when it is empty.
    std::fs::write(server.skill(".github/skills"), "---\nname: go\n---\n").unwrap();
    assert!(launches.dispatcher().await.unwrap_err().contains("empty"));

    std::fs::write(&config, "{}").unwrap();
    server.stores.settings.as_ref().unwrap().open(config.to_str().unwrap(), None).unwrap();
    let off = "Teams reaction delegation is disabled.";
    assert_eq!(launches.dispatcher().await.unwrap_err(), off);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_app_can_compact_a_chat_and_hears_when_it_is_done() {
    let server = start(true, "{}").await;
    server.begin().await;
    server.seen("start").await;
    let compact = |chat: &'static str| {
        let origin = json!({ "connector": "whatsapp", "chatKey": GROUP });
        let body = json!({ "chatId": chat, "instructions": "", "origin": origin });
        server.ask("messaging-compact", body)
    };
    server.chat("idle", "w1", "completed");
    assert_eq!(compact("idle").await, json!({ "outcome": "noSession" }));
    let gone = server.own.answer("messaging-compact", &json!({ "chatId": "gone" })).await;
    assert_eq!(gone, Some(Err("Process not found".to_owned())));

    let database = server.stores.chats.as_ref().unwrap().get().unwrap();
    let busy = json!({
        "id": "busy", "type": "chat", "status": "running", "promptPreview": "Build it",
        "startTime": NOW, "sdkSessionId": "s",
        "metadata": { "type": "chat", "workspaceId": "w1", "mode": "ask", "sessionId": "s" },
    });
    insert_process_json(&database, &busy.to_string(), "[]").unwrap();
    for _ in 0..2 {
        assert_eq!(compact("busy").await["outcome"], "queued");
    }
    let queue = server.stores.queue.as_ref().unwrap();
    let is_it = |task: &Js| task.prop("payload").prop("kind") == Js::str("compact");
    let waiting = queue.read(None, |queue| queue.tasks.items().filter(|t| is_it(t)).count());
    assert_eq!(waiting.iter().sum::<usize>(), 1);
    let cancel = json!({ "chatId": "busy", "act": "cancel-compaction", "args": {} });
    assert!(server.ask("chat-act", cancel).await.get("done").is_some());
    server.seen("Queued compaction cancelled.").await;
}
