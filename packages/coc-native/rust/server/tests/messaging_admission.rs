//! What somebody asks for in a chat app, queued by this process
//! (`messaging_admission`): each rule of Node's `admit`, with a made-up Node
//! that keeps the queue. And the bridges use it once `chat_delivery` is here.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::common::phone::{connection, inbound, Phone};
use crate::common::queue::Queue;
use crate::common::{node_answering, Answers, Front, NodeAnswer, Seen};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::{
    get_process_head_json, insert_process_json, register_workspace_json, update_process_json,
};
use coc_server::agent_catalog::AgentCatalog;
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_delivery::ChatLocks;
use coc_server::live_config::LiveConfig;
use coc_server::messaging::{Apps, Messaging};
use coc_server::messaging_admission::{
    Admission, CONTROLLED_ELSEWHERE, NOT_ROLLED_BACK, UNAVAILABLE,
};
use coc_server::queue_place;
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use coc_server::teams_connection::{Pace, TeamsConnection};
use coc_server::whatsapp_answers::requests::{ChatRequest, NotAdded};
use serde_json::{json, Value};

const NOW: &str = "2100-01-01T00:00:00.000Z";
const WHATSAPP_CLAIM: &str = r#"{"state":"active","source":"whatsapp","controllerKey":"whatsapp-bridge","controllerLabel":"WhatsApp bridge"}"#;
const TEAMS_CLAIM: &str = r#"{"state":"active","source":"teams","controllerKey":"teams-bridge","controllerLabel":"Teams bridge"}"#;

/// How Node's queue takes the next task.
#[derive(Clone, Copy, PartialEq)]
enum Taking {
    Yes,
    /// It refuses, as a full queue does.
    Refuses,
    /// The call fails; with `true` the task got there first.
    Fails(bool),
    /// It refuses, and the chat's claim got a thread meanwhile.
    RefusesChanged,
}

struct Setup {
    admission: Admission,
    database: Database,
    queue: Queue,
    seen: Seen,
    taking: Arc<Mutex<Taking>>,
    _data: tempfile::TempDir,
}

/// Node's queue: it puts what it is given in the queue here.
fn queue_answers(queue: &Queue, taking: &Arc<Mutex<Taking>>, data: &Path) -> Answers {
    let (add_queue, taking) = (queue.clone(), Arc::clone(taking));
    let file = data.join("processes.db");
    let add = NodeAnswer::reply(move |body| {
        let body: Value = serde_json::from_str(body).unwrap();
        let task: Value = serde_json::from_str(body["task"].as_str().unwrap()).unwrap();
        let taking = *taking.lock().unwrap();
        if matches!(taking, Taking::Yes | Taking::Fails(true)) {
            add_queue.change_now("enqueue", json!([task]));
        }
        match taking {
            Taking::Yes => json!({ "result": { "id": task["id"] } }),
            Taking::Refuses => json!({ "result": { "refused": "Queue is full" } }),
            Taking::RefusesChanged => {
                let database = Database::open(&file, false).unwrap();
                let chat = body["task"].as_str().map(|task| Js::parse(task).unwrap()).unwrap();
                let id = chat.prop("processId").js_string();
                let head = get_process_head_json(&database, &id, true).unwrap().unwrap();
                let mut metadata = Js::parse(&head).unwrap().prop("metadata");
                let mut control = metadata.prop("botControl");
                control.set("externalThreadUrl", Js::str("https://web.whatsapp.com/x"));
                metadata.set("botControl", control);
                let updates = Js::obj(vec![("metadata", metadata)]).to_json();
                update_process_json(&database, &id, &updates, &["metadata".into()]).unwrap();
                json!({ "result": { "refused": "Queue is full" } })
            }
            Taking::Fails(_) => json!({ "error": { "code": "internal", "message": "gone" } }),
        }
        .to_string()
    });
    let change_queue = queue.clone();
    let change = NodeAnswer::reply(move |body| {
        let body: Value = serde_json::from_str(body).unwrap();
        assert_eq!((&body["queue"], &body["op"]), (&json!(1), &json!("enqueue")));
        let args: Value = serde_json::from_str(body["args"].as_str().unwrap()).unwrap();
        change_queue.change_now("enqueue", args);
        json!({ "result": { "results": [true] } }).to_string()
    });
    let settings = json!({
        "autoRouting": false, "defaultProvider": "copilot", "browser": false, "tiers": null, "models": null,
    });
    Answers::from([
        ("queue-add", add),
        ("queue-change", change),
        ("queue-context", json!({ "queue": 1 }).into()),
        ("queue-new-chat", settings.into()),
        // Asked only for a sandbox or a workspace with no folder.
        (queue_place::QUERY, json!({ "cwd": "/srv", "sandbox": null }).into()),
    ])
}

async fn setup(controlled: bool) -> Setup {
    setup_with(controlled, |_| Answers::new()).await
}

/// [`setup`] with more of Node's answers, given the data folder.
async fn setup_with(controlled: bool, more: impl FnOnce(&Path) -> Answers) -> Setup {
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = Database::open(data.path().join("processes.db"), false).unwrap();
    // The requests' workspace has a folder: its queue's.
    let workspace =
        json!({ "id": "w1", "name": "Alpha", "rootPath": data.path(), "lastSeenAt": NOW });
    register_workspace_json(&database, &workspace.to_string()).unwrap();
    let queues = TaskQueues::new(chats.clone());
    let queue = Queue::new(&queues);
    queue.change("open", json!([100])).await;
    let settings = LiveConfig::default();
    let config = data.path().join("config.yaml");
    std::fs::write(&config, format!("features:\n  botManagedConversations: {controlled}\n"))
        .unwrap();
    settings.open(config.to_str().unwrap(), None).unwrap();
    let taking = Arc::new(Mutex::new(Taking::Yes));
    let mut answers = queue_answers(&queue, &taking, data.path());
    answers.extend(more(data.path()));
    let (node, seen) = node_answering(answers).await;
    let locks = ChatLocks::default();
    let admission = Admission { chats, queues, locks, settings, node };
    Setup { admission, database, queue, seen, taking, _data: data }
}

fn request(id: &str, chat: Option<&str>, mode: Option<&str>) -> ChatRequest {
    ChatRequest {
        id: id.into(),
        workspace_id: "w1".into(),
        chat_id: chat.map_or_else(|| format!("queue_{id}"), str::to_owned),
        follow_up: chat.is_some(),
        text: "Run the tests".into(),
        mode: mode.map(str::to_owned),
        images: Vec::new(),
    }
}

impl Setup {
    /// A stored chat of `workspace` with this metadata besides it.
    fn chat(&self, id: &str, workspace: &str, metadata: &str, more: &str) {
        let chat = format!(
            r#"{{"id":"{id}","type":"chat","status":"completed","promptPreview":"p","startTime":"{NOW}",
                "metadata":{{"type":"chat","workspaceId":"{workspace}"{metadata}}}{more}}}"#
        );
        insert_process_json(&self.database, &chat, "[]").unwrap();
    }

    fn metadata(&self, id: &str) -> Js {
        let head = get_process_head_json(&self.database, id, true).unwrap().unwrap();
        Js::parse(&head).unwrap().prop("metadata")
    }

    fn task(&self, id: &str) -> Option<Js> {
        let found = self.admission.queues.read(None, |queue| queue.tasks.task(id).cloned());
        found.into_iter().flatten().next()
    }

    /// What Node was asked, by query name, in order.
    fn asked(&self) -> Vec<(String, Value)> {
        let seen = self.seen.lock().unwrap();
        let named = seen.iter().filter_map(|(path, body)| {
            let name = path.rsplit_once("/query/")?.1.to_owned();
            Some((name, serde_json::from_str(body).unwrap()))
        });
        named.collect()
    }

    fn added(&self) -> Vec<String> {
        let added = self.asked().into_iter().filter(|(name, _)| name == "queue-add");
        added.map(|(_, body)| body["task"].as_str().unwrap().to_owned()).collect()
    }

    /// The data folder, as it is written in JSON text.
    fn data(&self) -> String {
        json!(self._data.path()).to_string().trim_matches('"').to_owned()
    }

    fn take(&self, taking: Taking) {
        *self.taking.lock().unwrap() = taking;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_whatsapp_chat_is_the_task_node_makes() {
    let setup = setup(false).await;
    setup.admission.admit("whatsapp", &request("r1", None, None)).await.unwrap();
    let added = setup.added();
    assert_eq!(added.len(), 1);
    let prefix = r#"{"id":"r1","processId":"queue_r1","type":"chat","repoId":"w1","payload":{"kind":"chat","mode":"ask","prompt":"Run the tests","workspaceId":"w1","relayRequestId":"r1","workingDirectory":"{data}"},"config":{"#;
    let prefix = prefix.replace("{data}", &setup.data());
    assert!(added[0].starts_with(&prefix), "{}", added[0]);
    assert!(added[0].ends_with(r#""priority":"normal"}"#), "{}", added[0]);
    // Prepared as every new task is: the medium tier is settled.
    let task = Js::parse(&added[0]).unwrap();
    assert_eq!(task.prop("config").prop("afterEffortTier"), Js::str("medium"));
    assert_eq!(task.prop("config").get("effortTier"), None);
    let asked: Vec<_> = setup.asked().into_iter().map(|(name, _)| name).collect();
    // Its workspace has a folder, so Node is not asked where it goes.
    assert_eq!(asked, ["queue-new-chat", "queue-add"]);
    assert_eq!(setup.asked()[1].1["root"], json!(setup._data.path()));
    assert_eq!(setup.task("r1").unwrap().prop("processId"), Js::str("queue_r1"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_chat_gets_its_bridge_and_a_project_its_orchestrator() {
    let setup = setup(true).await;
    let mut asked = request("r1", None, None);
    asked.workspace_id = "group-alpha".into();
    asked.images = vec![("imageTempDir", Js::str("/tmp/i")), ("images", Js::Arr(vec![]))];
    setup.admission.admit("whatsapp", &asked).await.unwrap();
    let task = Js::parse(&setup.added()[0]).unwrap();
    assert_eq!(task.prop("botControl").to_json(), WHATSAPP_CLAIM);
    let payload = task.prop("payload");
    assert_eq!(payload.prop("context").to_json(), r#"{"orchestrator":true}"#);
    assert_eq!(payload.prop("mode"), Js::str("ask"));
    assert_eq!(payload.prop("imageTempDir"), Js::str("/tmp/i"));

    // A mode names no orchestrator.
    let mut autopilot = request("r2", None, Some("autopilot"));
    autopilot.workspace_id = "group-alpha".into();
    setup.admission.admit("whatsapp", &autopilot).await.unwrap();
    let payload = Js::parse(&setup.added()[1]).unwrap().prop("payload");
    assert_eq!((payload.get("context"), payload.prop("mode")), (None, Js::str("autopilot")));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_follow_up_claims_its_chat_for_its_bridge() {
    let setup = setup(true).await;
    setup.chat("c", "w1", r#","mode":"autopilot""#, "");
    setup.admission.admit("whatsapp", &request("r1", Some("c"), None)).await.unwrap();
    assert_eq!(setup.metadata("c").prop("botControl").to_json(), WHATSAPP_CLAIM);
    assert_eq!(setup.metadata("c").prop("mode"), Js::str("autopilot"));
    let added = &setup.added()[0];
    let prefix = r#"{"id":"r1","processId":"c","type":"chat","repoId":"w1","payload":{"kind":"chat","mode":"autopilot","prompt":"Run the tests","workspaceId":"w1","processId":"c","relayRequestId":"r1","workingDirectory":"{data}"},"config":{"#;
    assert!(added.starts_with(&prefix.replace("{data}", &setup.data())), "{added}");
    // The claim is the chat's, not the task's.
    assert_eq!(Js::parse(added).unwrap().get("botControl"), None);
    // The same bridge goes on; a mode it names wins.
    setup.admission.admit("whatsapp", &request("r2", Some("c"), Some("plan"))).await.unwrap();
    assert_eq!(Js::parse(&setup.added()[1]).unwrap().prop("payload").prop("mode"), Js::str("ask"));
    // Without the switch nothing is claimed.
    let off = self::setup(false).await;
    off.chat("c", "w1", "", "");
    off.admission.admit("whatsapp", &request("r1", Some("c"), None)).await.unwrap();
    assert_eq!(off.metadata("c").get("botControl"), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_of_another_bridge_or_workspace_refuses_as_node_does() {
    let setup = setup(true).await;
    setup.chat("teams", "w1", &format!(r#","botControl":{TEAMS_CLAIM}"#), "");
    setup.chat("damaged", "w1", r#","botControl":{"state":"active"}"#, "");
    setup.chat("elsewhere", "w2", "", "");
    let refused = |reason: &str| Err(NotAdded::Refused(reason.into()));
    for (chat, reason) in [
        ("teams", CONTROLLED_ELSEWHERE),
        ("damaged", "Invalid bot control metadata"),
        ("elsewhere", UNAVAILABLE),
    ] {
        let admitted = setup.admission.admit("whatsapp", &request("r", Some(chat), None)).await;
        assert_eq!(admitted, refused(reason), "{chat}");
    }
    assert!(setup.added().is_empty());
    assert_eq!(setup.metadata("teams").prop("botControl").to_json(), TEAMS_CLAIM);
    assert_eq!(setup.metadata("elsewhere").get("botControl"), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_claim_whose_request_is_refused_is_taken_back() {
    let setup = setup(true).await;
    setup.chat("c", "w1", "", "");
    setup.take(Taking::Refuses);
    let admitted = setup.admission.admit("whatsapp", &request("r1", Some("c"), None)).await;
    assert_eq!(admitted, Err(NotAdded::Refused("Queue is full".into())));
    assert_eq!(setup.metadata("c").get("botControl"), None);
    assert!(setup.task("r1").is_none());

    // A claim that changed meanwhile is not taken back.
    setup.chat("changed", "w1", "", "");
    setup.take(Taking::RefusesChanged);
    let admitted = setup.admission.admit("whatsapp", &request("r2", Some("changed"), None)).await;
    assert_eq!(admitted, Err(NotAdded::Refused(NOT_ROLLED_BACK.into())));
    let control = setup.metadata("changed").prop("botControl");
    assert_eq!(control.prop("externalThreadUrl"), Js::str("https://web.whatsapp.com/x"));
}

#[tokio::test(flavor = "multi_thread")]
async fn nobody_knows_when_node_does_not_answer_and_the_claim_stays() {
    let setup = setup(true).await;
    setup.chat("c", "w1", "", "");
    setup.take(Taking::Fails(false));
    let admitted = setup.admission.admit("whatsapp", &request("r1", Some("c"), None)).await;
    assert_eq!(admitted, Err(NotAdded::Unknown));
    assert_eq!(setup.metadata("c").prop("botControl").to_json(), WHATSAPP_CLAIM);
    assert_eq!(setup.added().len(), 1, "never asked again");

    // A task that got there is admitted, whatever the call said.
    setup.take(Taking::Fails(true));
    setup.admission.admit("whatsapp", &request("r2", Some("c"), None)).await.unwrap();
    assert!(setup.task("r2").is_some());
    // A bridge nobody knows is no request of this process.
    assert_eq!(
        setup.admission.admit("slack", &request("r3", None, None)).await,
        Err(NotAdded::Unknown)
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn waiting_messages_go_first_and_the_chat_lock_is_waited_for() {
    let setup = setup(false).await;
    let waiting = r#","pendingMessages":[{"id":"m1","content":"Earlier","createdAt":"2100-01-01T00:00:00.000Z","mode":"ask"}]"#;
    setup.chat("c", "w1", "", waiting);
    let held = setup.admission.locks.hold("c").await;
    let admission = setup.admission.clone();
    let admitted =
        tokio::spawn(
            async move { admission.admit("whatsapp", &request("r1", Some("c"), None)).await },
        );
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(setup.added().is_empty(), "waits for the chat's lock");
    drop(held);
    admitted.await.unwrap().unwrap();
    let asked: Vec<_> = setup.asked().into_iter().map(|(name, _)| name).collect();
    let change = asked.iter().position(|name| name == "queue-change").unwrap();
    assert!(change < asked.iter().position(|name| name == "queue-add").unwrap(), "{asked:?}");
    assert!(setup.task("pending-c-m1").is_some());
    // Once it has its task, it is not queued again.
    setup.admission.admit("whatsapp", &request("r2", Some("c"), None)).await.unwrap();
    let changes = setup.asked().into_iter().filter(|(name, _)| name == "queue-change").count();
    assert_eq!(changes, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_teams_request_goes_on_with_its_channels_chat_as_it_is() {
    let setup = setup(true).await;
    setup.chat("c", "w1", r#","mode":"ralph""#, "");
    setup.admission.admit("teams", &request("r1", Some("c"), None)).await.unwrap();
    assert_eq!(
        setup.added(),
        [
            r#"{"id":"r1","type":"chat","repoId":"w1","processId":"c","priority":"normal","payload":{"kind":"chat","mode":"ralph","processId":"c","prompt":"Run the tests","workspaceId":"w1","relayRequestId":"r1","workingDirectory":"{data}"},"config":{}}"#
                .replace("{data}", &setup.data())
        ]
    );
    assert_eq!(setup.metadata("c").prop("botControl").to_json(), TEAMS_CLAIM);
    assert!(setup.asked().iter().all(|(name, _)| name != "queue-new-chat"), "not prepared");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_whose_first_task_waits_keeps_its_mode() {
    let setup = setup(true).await;
    let task = json!({
        "id": "q1", "type": "chat", "priority": "normal", "repoId": "w1", "processId": "queue_q1",
        "payload": { "kind": "chat", "mode": "ralph", "prompt": "p", "workspaceId": "w1" }, "config": {},
    });
    setup.queue.change("enqueue", json!([task])).await;
    setup.admission.admit("whatsapp", &request("r1", Some("queue_q1"), None)).await.unwrap();
    let task = Js::parse(&setup.added()[0]).unwrap();
    assert_eq!(task.prop("payload").prop("mode"), Js::str("ralph"));
    // It is not stored yet, so nothing claims it.
    assert_eq!(task.get("botControl"), None);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_bridges_queue_here_once_chat_delivery_is_here() {
    let data = tempfile::tempdir().unwrap();
    let folder = data.path().join("messaging/whatsapp/native");
    std::fs::create_dir_all(&folder).unwrap();
    let config =
        json!({ "enabled": true, "deviceName": "CoC", "groupJid": "1@g.us", "groupName": "Home" });
    std::fs::write(folder.join("config.json"), config.to_string()).unwrap();
    let selection = json!({ "selectedRepo": "w1", "topics": {}, "outboundIds": [] });
    std::fs::write(folder.join("state.json"), selection.to_string()).unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = Database::open(data.path().join("processes.db"), false).unwrap();
    let workspace =
        json!({ "id": "w1", "name": "Alpha", "rootPath": data.path(), "lastSeenAt": NOW });
    coc_native_core::store::process_ops::register_workspace_json(&database, &workspace.to_string())
        .unwrap();
    let phone = Arc::<Mutex<Phone>>::default();
    let whatsapp = connection(&phone);
    let queues = TaskQueues::new(chats.clone());
    let queue = Queue::new(&queues);
    let settings = LiveConfig::default();
    let file = data.path().join("config.yaml");
    std::fs::write(&file, "features:\n  botManagedConversations: false\n").unwrap();
    settings.open(file.to_str().unwrap(), None).unwrap();
    let teams = TeamsConnection::new(chats.clone(), None, Pace::default());
    let apps = Apps {
        whatsapp: whatsapp.clone(),
        teams: teams.clone(),
        settings,
        transforms: Default::default(),
        locks: Some(ChatLocks::default()),
    };
    let messaging = Messaging::new(apps, chats.clone(), queues.clone(), AgentCatalog::default());
    let stores = Stores {
        whatsapp: Some(whatsapp),
        teams_connection: Some(teams),
        chats: Some(chats),
        queue: Some(queues),
        messaging: Some(messaging),
        ..Stores::default()
    };
    let taking = Arc::new(Mutex::new(Taking::Yes));
    let mut answers = queue_answers(&queue, &taking, data.path());
    answers.insert("messaging-controls-chats", json!(false).into());
    answers.insert("messaging-project-chat", Value::Null.into());
    let front = Front::start_with("CHAT_SERVICE", stores, answers, None).await;
    queue.change("open", json!([100])).await;
    let data_dir = data.path().to_str().unwrap();
    front.store("whatsapp/configure", json!({ "dataDir": data_dir })).await;
    let restore = front.store("messaging/restore", json!({ "input": "{}" })).await;
    assert!(restore.get("error").is_none(), "{restore}");
    front.store("whatsapp/connect", json!({})).await;

    let message = json!({
        "chatJid": "1@g.us", "senderJid": "1@g.us", "fromMe": true, "messageId": "M1", "text": "Run the tests",
    });
    let observer = phone.lock().unwrap().observer.clone().unwrap();
    observer.on_message(inbound(&message)).await;
    let mut asked = Vec::new();
    for _ in 0..500 {
        asked.extend(front.node_got().into_iter().map(|(path, _)| path));
        if asked.iter().any(|path| path.ends_with("/queue-add")) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(asked.iter().any(|path| path.ends_with("/queue-add")), "{asked:?}");
    assert!(!asked.iter().any(|path| path.ends_with("/messaging-request")), "Node admits nothing");
    for _ in 0..500 {
        if phone.lock().unwrap().calls.iter().any(|call| call.contains("react 1@g.us M1")) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("not admitted: {:#?}", phone.lock().unwrap().calls);
}

/// The scenarios coc's `messaging-admission-scenarios.test.ts` runs through
/// Node's `admit`: this process answers them alike.
#[tokio::test(flavor = "multi_thread")]
async fn node_and_this_process_admit_alike() {
    let file = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../coc/test/fixtures/messaging-admission/scenarios.json");
    let fixture: Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
    let scenarios = fixture["scenarios"].as_array().unwrap();
    assert!(scenarios.len() >= 10);
    for scenario in scenarios {
        let name = scenario["name"].as_str().unwrap();
        let setup = setup(scenario["controlled"] == true).await;
        let chat = scenario["processId"].as_str().unwrap();
        if let Some(stored) = scenario.get("chat") {
            let control = stored
                .get("botControl")
                .map_or(String::new(), |control| format!(r#","botControl":{control}"#));
            setup.chat(chat, stored["workspaceId"].as_str().unwrap(), &control, "");
        }
        setup.take(match scenario["queue"].as_str().unwrap() {
            "takes" => Taking::Yes,
            "refuses" => Taking::Refuses,
            _ => Taking::RefusesChanged,
        });
        let follow_up = scenario["followUp"] == true;
        let mut asked = request("t1", follow_up.then_some(chat), None);
        asked.workspace_id = scenario["workspaceId"].as_str().unwrap().into();
        let admitted = setup.admission.admit(scenario["source"].as_str().unwrap(), &asked).await;
        let mut got = match admitted {
            Ok(()) => json!({ "outcome": "admitted" }),
            Err(NotAdded::Refused(error)) => json!({ "outcome": "refused", "error": error }),
            Err(NotAdded::Unknown) => json!({ "outcome": "unknown" }),
        };
        let stored = get_process_head_json(&setup.database, chat, true).unwrap();
        let control = stored.and_then(|head| {
            let head: Value = serde_json::from_str(&head).unwrap();
            head["metadata"].get("botControl").cloned()
        });
        got["botControl"] = control.unwrap_or(Value::Null);
        let queued = setup.task("t1");
        got["taskBotControl"] = json!(queued.is_some_and(|task| task.get("botControl").is_some()));
        assert_eq!(got, scenario["expect"], "{name}");
    }
}

/// What the router decides of `task` (`queue_place`): the queue's root and the
/// task as it is queued, or why it is refused.
#[tokio::test(flavor = "multi_thread")]
async fn a_request_goes_where_the_router_puts_it_and_its_sandbox_is_ready_first() {
    let setup = setup_with(false, |data| {
        let root = std::fs::canonicalize(data).unwrap().join("sandboxes").join("s1");
        std::fs::create_dir_all(&root).unwrap();
        let sandbox = json!({ "id": "s1", "workspaceId": "sandbox-s1", "rootPath": root });
        Answers::from([(
            queue_place::QUERY,
            NodeAnswer::reply(move |body| {
                let body: Value = serde_json::from_str(body).unwrap();
                match body["workspaceId"].as_str() {
                    Some("sandbox-s1") => {
                        json!({ "result": { "cwd": "/srv", "sandbox": sandbox } })
                    }
                    _ => json!({ "result": { "refused": "This thread's sandbox was closed." } }),
                }
                .to_string()
            }),
        )])
    })
    .await;
    let mut asked = request("r1", None, None);
    asked.workspace_id = "sandbox-s1".into();
    setup.admission.admit("whatsapp", &asked).await.unwrap();
    let names: Vec<_> = setup.asked().into_iter().map(|(name, _)| name).collect();
    assert_eq!(names, ["queue-new-chat", "queue-workspace", "queue-add"]);
    let add = setup.asked().pop().unwrap().1;
    let root = add["root"].as_str().unwrap().to_owned();
    assert!(root.ends_with("s1"), "{root}");
    let task = Js::parse(add["task"].as_str().unwrap()).unwrap();
    assert_eq!(task.prop("repoId"), Js::str("sandbox-s1"));
    assert_eq!(task.prop("payload").prop("workingDirectory"), Js::str(&root));
    assert_eq!(task.prop("payload").get("folderPath"), None, "left out as JSON leaves it");

    // A sandbox whose checkout can't be made ready: nothing is queued.
    asked.id = "r2".into();
    asked.chat_id = "queue_r2".into();
    asked.workspace_id = "sandbox-s2".into();
    let refused = setup.admission.admit("whatsapp", &asked).await;
    assert_eq!(refused, Err(NotAdded::Refused("This thread's sandbox was closed.".into())));
    assert_eq!(setup.added().len(), 1);

    // Any other workspace: its folder, and Node is not asked.
    asked.id = "r3".into();
    asked.chat_id = "queue_r3".into();
    asked.workspace_id = "w1".into();
    setup.admission.admit("whatsapp", &asked).await.unwrap();
    let workspaces = setup.asked().into_iter().filter(|(name, _)| name == queue_place::QUERY);
    assert_eq!(workspaces.count(), 2);
    let add = setup.asked().pop().unwrap().1;
    let task = Js::parse(add["task"].as_str().unwrap()).unwrap();
    assert_eq!(
        Js::str(add["root"].as_str().unwrap()),
        task.prop("payload").prop("workingDirectory")
    );
    assert_eq!(task.prop("repoId"), Js::str("w1"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_call_to_prepare_the_workspace_refuses() {
    let setup = setup_with(false, |_| {
        let failing = NodeAnswer::reply(|_| {
            json!({ "error": { "code": "internal", "message": "gone" } }).to_string()
        });
        Answers::from([(queue_place::QUERY, failing)])
    })
    .await;
    let mut asked = request("r1", None, None);
    asked.workspace_id = "sandbox-s1".into();
    let Err(NotAdded::Refused(why)) = setup.admission.admit("whatsapp", &asked).await else {
        panic!("not refused");
    };
    assert!(why.starts_with("Could not prepare the chat's workspace: "), "{why}");
    assert!(setup.added().is_empty());
}

/// The scenarios coc's `queue-placement-scenarios.test.ts` runs through the
/// router's `enqueueAdmitted`: this process places tasks alike.
#[tokio::test(flavor = "multi_thread")]
async fn node_and_this_process_place_tasks_alike() {
    let file = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../coc/test/fixtures/messaging-admission/placement.json");
    let fixture: Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
    let scenarios = fixture["scenarios"].as_array().unwrap();
    assert!(scenarios.len() >= 10);
    for scenario in scenarios {
        let name = scenario["name"].as_str().unwrap();
        let data = tempfile::tempdir().unwrap();
        let tmp = std::fs::canonicalize(data.path()).unwrap();
        let tmp = tmp.to_str().unwrap().trim_start_matches(r"\\?\").to_owned();
        let cwd = Path::new(&tmp).join("server").to_str().unwrap().to_owned();
        let fill = |value: &Value| filled(value, &tmp, &cwd);
        for dir in scenario["dirs"].as_array().into_iter().flatten() {
            std::fs::create_dir_all(Path::new(&tmp).join(dir.as_str().unwrap())).unwrap();
        }
        let chats = ChatDatabase::default();
        chats.open(&tmp).unwrap();
        let database = Database::open(Path::new(&tmp).join("processes.db"), false).unwrap();
        for workspace in scenario["workspaces"].as_array().into_iter().flatten() {
            let mut workspace = fill(workspace);
            workspace["name"] = json!("W");
            register_workspace_json(&database, &workspace.to_string()).unwrap();
        }
        if let Some(chat) = scenario.get("chat").map(fill) {
            let mut stored = json!({
                "id": chat["id"], "type": "chat", "status": "completed", "promptPreview": "p",
                "startTime": NOW, "metadata": { "type": "chat", "workspaceId": chat["workspaceId"] },
            });
            if let Some(folder) = chat.get("workingDirectory") {
                stored["workingDirectory"] = folder.clone();
            }
            insert_process_json(&database, &stored.to_string(), "[]").unwrap();
        }
        let prepared = match scenario.get("sandbox").map(fill) {
            Some(Value::Object(refused)) if refused.contains_key("refused") => {
                Value::Object(refused)
            }
            sandbox => json!({ "cwd": cwd, "sandbox": sandbox.unwrap_or(Value::Null) }),
        };
        let (node, seen) = node_answering([(queue_place::QUERY, prepared.into())]).await;
        let mut task = Js::parse(&fill(&scenario["task"]).to_string()).unwrap();
        let got = match queue_place::place(&chats, &node, &mut task).await {
            Ok(root) => json!({
                "root": root,
                "repoId": task.prop("repoId").js_string(),
                "payload": serde_json::from_str::<Value>(&task.prop("payload").stringify().unwrap()).unwrap(),
            }),
            Err(refused) => json!({ "refused": refused }),
        };
        assert_eq!(got, fill(&scenario["expect"]), "{name}");
        let sandbox_asked = seen.lock().unwrap().iter().any(|(_, body)| body.contains("sandbox-"));
        assert_eq!(sandbox_asked, scenario.get("sandbox").is_some(), "{name}: asked for a sandbox");
    }
}

/// `value` with the scenario's folders filled in, in this system's separators.
fn filled(value: &Value, tmp: &str, cwd: &str) -> Value {
    match value {
        Value::String(text) if text.contains("{tmp}") || text.contains("{cwd}") => {
            let text = text.replace("{tmp}", tmp).replace("{cwd}", cwd);
            Value::String(if cfg!(windows) { text.replace('/', "\\") } else { text })
        }
        Value::Array(items) => {
            Value::Array(items.iter().map(|item| filled(item, tmp, cwd)).collect())
        }
        Value::Object(fields) => Value::Object(
            fields.iter().map(|(key, item)| (key.clone(), filled(item, tmp, cwd))).collect(),
        ),
        other => other.clone(),
    }
}
