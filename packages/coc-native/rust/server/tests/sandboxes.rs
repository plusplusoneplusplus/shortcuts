//! With `COC_SERVICE_OWNER_SANDBOX_SERVICE=server` the front answers the
//! Admin sandbox overview (`ListSandboxes` without an origin) and full
//! sandboxes from the chat database, asking Node (`sandbox-context`) for what
//! only it knows, and the request checks Node makes first. That the answers equal Node's is checked by
//! coc's `test/conformance/rust-front-sandboxes.conformance.test.ts`.

mod common;

use std::path::Path;

use coc_native_core::sqlite::Database;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::insert_process_json;
use common::{Front, NodeAnswer};
use serde_json::{json, Value};

const LIST: &str = "SandboxService/ListSandboxes";

fn at(second: u32) -> String {
    format!("2026-01-01T00:00:{second:02}.000Z")
}

/// A front with the chat database open, and Node's own connection to it.
async fn open() -> (Front, tempfile::TempDir, Database) {
    open_on(sandbox_front().await).await
}

async fn open_on(front: Front) -> (Front, tempfile::TempDir, Database) {
    let data = tempfile::tempdir().unwrap();
    let opened = front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    assert_eq!(opened, json!({ "result": null }));
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    (front, data, node_side)
}

fn put(database: &Database, id: &str, record: &str) {
    let records = Documents::new(database.clone(), "sandboxes").unwrap();
    records.put("_server", id, record, 0).unwrap();
}

fn record(id: &str, over: Value) -> String {
    let mut record = json!({
        "id": id, "title": format!("Sandbox {id}"), "status": "ready", "branch": format!("coc/{id}"),
        "workspaceId": format!("sandbox-{id}"), "rootPath": format!("/s/{id}"),
        "repos": [{ "name": "app", "url": "https://github.com/o/app", "path": "/s/app", "readOnly": false }],
        "createdAt": at(1), "updatedAt": at(2), "sizeBytes": 10.4,
    });
    for (key, value) in over.as_object().unwrap() {
        record[key] = value.clone();
    }
    record.to_string()
}

fn chat(database: &Database, id: &str, workspace: &str, over: Value) {
    let mut chat = json!({
        "id": id, "type": "chat", "promptPreview": "Do it", "fullPrompt": "Do it",
        "status": "completed", "startTime": at(3), "metadata": { "workspaceId": workspace },
    });
    for (key, value) in over.as_object().unwrap() {
        chat[key] = value.clone();
    }
    insert_process_json(database, &chat.to_string(), "[]").unwrap();
}

fn group(data: &Path, id: &str, name: &str) {
    let folder = data.join("repos").join(id);
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("group.json"), json!({ "name": name, "members": [] }).to_string())
        .unwrap();
}

/// Node's `sandbox-context` answer: `broken` gets a damaged one, `no-host` a server without sandboxes.
fn sandbox_context(body: &str) -> String {
    let body: Value = serde_json::from_str(body).unwrap();
    let asked = |name: &str| body["servers"].as_array().unwrap().iter().any(|s| s == name);
    if asked("broken") {
        return r#"{"result":{"host":"yes"}}"#.to_owned();
    }
    if asked("no-host") {
        return r#"{"result":{"host":false}}"#.to_owned();
    }
    let labels = if asked("srv-a") { r#"{"srv-a":"Laptop"}"# } else { "{}" };
    let measured = r#"{"sb2":{"measuredAt":"2026-01-01T00:00:09.000Z","sizeBytes":4096}}"#;
    format!(
        r#"{{"result":{{"host":true,"enabled":true,"serverLabels":{labels},"measurements":{measured}}}}}"#
    )
}

async fn sandbox_front() -> Front {
    front_answering(NodeAnswer::reply(sandbox_context)).await
}

async fn front_answering(context: NodeAnswer) -> Front {
    Front::start_answering(
        "SANDBOX_SERVICE",
        [("sandbox-context", context), ("data-dir", NodeAnswer::from(json!({ "dataDir": "" })))],
    )
    .await
}

#[tokio::test]
async fn lists_the_overview_from_the_chat_database() {
    let (front, data, db) = open().await;
    assert_eq!(front.rpc(LIST, json!({})).await, json!({}));
    let asked = front.node_got();
    assert_eq!(asked.len(), 1);
    assert!(asked[0].0.ends_with("/query/sandbox-context"), "{asked:?}");
    assert_eq!(asked[0].1, r#"{"servers":[]}"#);

    group(data.path(), "group-mine", "Mine");
    put(
        &db,
        "sb1",
        &record(
            "sb1",
            json!({ "local": true, "origin": { "server": "me", "project": "group-mine" } }),
        ),
    );
    let pr = json!({ "url": "https://github.com/o/app/pull/7", "id": 7, "state": "open" });
    let repos =
        json!([{ "name": "app", "url": "u", "path": "p", "readOnly": false, "pullRequest": pr }]);
    let startup = json!({ "steps": [{ "step": "clone", "repo": "app", "ms": 12.6 }, { "step": "setup", "ms": 3, "failed": true }], "totalMs": 20 });
    put(
        &db,
        "sb2",
        &record(
            "sb2",
            json!({ "origin": { "server": "srv-a", "project": "p1" }, "repos": repos, "startup": startup, "available": [{ "name": "lib", "url": "l" }] }),
        ),
    );
    put(&db, "sb3", &record("sb3", json!({ "status": "removed" })));
    put(
        &db,
        "sb4",
        &record("sb4", json!({ "status": "parked", "parkedAt": at(5), "updatedAt": at(40) })),
    );
    chat(
        &db,
        "c1",
        "sandbox-sb2",
        json!({ "title": "First", "lastEventAt": at(30), "pendingAskUser": [{ "batchId": "b", "detached": true }] }),
    );
    chat(
        &db,
        "c2",
        "sandbox-sb2",
        json!({ "status": "running", "parentProcessId": "c1", "decisions": [{ "state": "open", "kind": "x", "question": "Q?" }] }),
    );
    chat(&db, "c3", "elsewhere", json!({}));

    let answer = front.rpc(LIST, json!({})).await;
    let sandboxes = answer["sandboxes"].as_array().unwrap();
    // Newest activity first; a removed sandbox is left out.
    let ids: Vec<&str> = sandboxes.iter().map(|s| s["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["sb4", "sb2", "sb1"]);
    let (parked, remote, local) = (&sandboxes[0], &sandboxes[1], &sandboxes[2]);
    assert_eq!(parked["state"], "SANDBOX_STATE_PARKED");
    assert_eq!(parked["parkedAt"], "2026-01-01T00:00:05Z");
    assert_eq!(local["projectName"], "Mine");
    assert_eq!(local["local"], true);
    assert_eq!(local["sizeBytes"], "10");
    assert_eq!(remote["serverId"], "srv-a");
    assert_eq!(remote["serverLabel"], "Laptop");
    assert_eq!(remote["projectId"], "p1");
    assert_eq!(remote["measuredSizeBytes"], "4096");
    assert_eq!(remote["measuredAt"], "2026-01-01T00:00:09Z");
    assert_eq!(remote["activityAt"], "2026-01-01T00:00:30Z");
    assert_eq!(remote["availableRepos"], json!(["lib"]));
    assert_eq!(
        remote["pullRequests"],
        json!([{ "repo": "app", "url": "https://github.com/o/app/pull/7", "number": "7" }])
    );
    assert_eq!(remote["startup"]["steps"][0]["durationMs"], "13");
    assert_eq!(remote["startup"]["steps"][1]["failed"], true);
    let chats = remote["chats"].as_array().unwrap();
    assert_eq!(chats.len(), 2);
    let first = chats.iter().find(|c| c["chatId"] == "c1").unwrap();
    assert_eq!(first["title"], "First");
    assert_eq!(first["pendingQuestions"], 1);
    assert_eq!(first["waitingOnYou"], true);
    let second = chats.iter().find(|c| c["chatId"] == "c2").unwrap();
    assert_eq!(second["openDecisions"], 1);
    assert_eq!(second["parentChatId"], "c1");
    let asked = front.node_got();
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0].1, r#"{"servers":["srv-a"]}"#);
}

const CREATE: &str = "SandboxService/CreateSandbox";
const UPDATE: &str = "SandboxService/UpdateSandbox";
const DELETE: &str = "SandboxService/DeleteSandbox";
const OPEN: &str = "SandboxService/CreateSandboxPullRequests";
const CAPACITY: &str = "SandboxService/GetSandboxCapacity";
const GET: &str = "SandboxService/GetSandbox";

#[tokio::test]
async fn reads_full_sandboxes_from_the_chat_database() {
    let (front, _data, db) = open().await;
    let from = |project: &str| json!({ "server": "srv-a", "project": project });
    put(&db, "sb1", &record("sb1", json!({ "origin": from("p1") })));
    put(&db, "sb2", &record("sb2", json!({ "origin": from("p2"), "createdAt": at(9) })));
    put(&db, "sb3", &record("sb3", json!({ "origin": from("p1"), "status": "removed" })));
    put(&db, "sb4", &record("sb4", json!({ "origin": { "server": "srv-b" } })));
    chat(&db, "c1", "sandbox-sb1", json!({ "title": "First" }));
    let first_chats = Documents::new(db.clone(), "sandbox-first-chats").unwrap();
    first_chats.put("_server", "sb1", r#"{"status":"failed","error":"No model"}"#, 0).unwrap();

    let one = front.rpc(GET, json!({ "id": "sb1" })).await;
    let sandbox = &one["sandbox"];
    assert_eq!(sandbox["title"], "Sandbox sb1");
    assert_eq!(sandbox["workspaceId"], "sandbox-sb1");
    assert_eq!(sandbox["chats"][0]["chatId"], "c1");
    assert_eq!(sandbox["chats"][0]["title"], "First");
    assert_eq!(one.get("closeCheck"), None);

    let ids = |answer: Value| -> Vec<String> {
        let sandboxes = answer["sandboxes"].as_array().cloned().unwrap_or_default();
        sandboxes.iter().map(|s| s["id"].as_str().unwrap().to_owned()).collect()
    };
    // Newest first, without the removed one.
    assert_eq!(ids(front.rpc(LIST, json!({ "origin": "srv-a" })).await), ["sb2", "sb1"]);
    assert_eq!(ids(front.rpc(LIST, json!({ "origin": "srv-a:p1" })).await), ["sb1"]);
    assert!(ids(front.rpc(LIST, json!({ "origin": "srv" })).await).is_empty());

    for id in ["sb3", "missing"] {
        let answer = front.rpc(GET, json!({ "id": id })).await;
        assert_eq!(answer, json!({ "code": "not_found", "message": "Sandbox not found" }));
    }
    put(&db, "sb1", "{");
    let answer = front.rpc(GET, json!({ "id": "sb1" })).await;
    assert_eq!(answer["code"], "internal");
    assert_eq!(answer["message"], "reading the sandboxes failed: the record of sb1 is not JSON");
}

#[tokio::test]
async fn while_hosting_is_off_only_this_servers_own_sandboxes_are_shown() {
    let off = NodeAnswer::from(json!({ "host": true, "enabled": false }));
    let (front, _data, db) = open_on(front_answering(off).await).await;
    put(&db, "sb1", &record("sb1", json!({ "local": true })));
    put(&db, "sb2", &record("sb2", json!({ "origin": { "server": "srv-a" } })));
    assert_eq!(front.rpc(GET, json!({ "id": "sb1" })).await["sandbox"]["id"], "sb1");
    let refused =
        json!({ "code": "permission_denied", "message": "This server does not host sandboxes" });
    assert_eq!(front.rpc(GET, json!({ "id": "sb2" })).await, refused);
    assert_eq!(front.rpc(GET, json!({ "id": "missing" })).await, refused);
    assert_eq!(front.rpc(LIST, json!({ "origin": "srv-a" })).await, refused);
}

#[tokio::test]
async fn leaves_what_it_does_not_build_to_node() {
    let (front, _data, _db) = open().await;
    for (method, body) in [
        ("SandboxService/ListSandboxThreads", json!({ "projectId": "group-x" })),
        (CREATE, json!({ "firstChat": { "content": "Hi" } })),
        (CREATE, json!({ "environmentId": "env" })),
        (CREATE, json!({ "projectExtensions": {} })),
        (CREATE, json!({ "pluginSnapshotJson": "{}" })),
        ("SandboxService/CreateSandboxThread", json!({ "projectId": "p" })),
        ("SandboxService/DeleteSandboxThread", json!({ "projectId": "p", "id": "rc1" })),
    ] {
        assert_eq!(front.rpc(method, body).await, "node", "{method}");
    }
    // Nothing was asked of Node besides the proxied calls.
    assert!(front.node_got().iter().all(|(path, _)| path.starts_with("/rpc/")));
}

#[tokio::test]
async fn answers_the_checks_node_makes_first() {
    let front = sandbox_front().await;
    for id in ["", "../x", "a-b"] {
        let answer = front.rpc(GET, json!({ "id": id })).await;
        assert_eq!(
            answer,
            json!({ "code": "invalid_argument", "message": "a sandbox id is required" })
        );
    }
    let answer = front.rpc("SandboxService/ListSandboxThreads", json!({})).await;
    assert_eq!(
        answer,
        json!({ "code": "invalid_argument", "message": "a project id is required" })
    );
    assert!(front.node_got().is_empty());
}

#[tokio::test]
async fn waits_for_node_to_open_the_chat_database() {
    let front = sandbox_front().await;
    assert_eq!(front.rpc(LIST, json!({})).await, "node");
    assert_eq!(front.rpc(GET, json!({ "id": "sb1" })).await, "node");
}

#[tokio::test]
async fn without_a_sandbox_host_the_list_is_unavailable() {
    let (front, _data, db) = open().await;
    put(&db, "sb1", &record("sb1", json!({ "origin": { "server": "no-host" } })));
    let answer = front.rpc(LIST, json!({})).await;
    assert_eq!(
        answer,
        json!({ "code": "unavailable", "message": "This server does not host sandboxes" })
    );
}

#[tokio::test]
async fn failures_are_errors_never_left_to_node() {
    let (front, _data, db) = open().await;
    put(&db, "sb1", "{");
    let answer = front.rpc(LIST, json!({})).await;
    assert_eq!(answer["code"], "internal");
    assert_eq!(answer["message"], "reading the sandboxes failed: the record of sb1 is not JSON");

    let records = Documents::new(db.clone(), "sandboxes").unwrap();
    records.delete("_server", "sb1").unwrap();
    put(&db, "sb2", &record("sb2", json!({ "origin": { "server": "broken" } })));
    let answer = front.rpc(LIST, json!({})).await;
    assert_eq!(answer["code"], "internal");
    assert!(answer["message"]
        .as_str()
        .unwrap()
        .starts_with("reading Node's sandbox context failed"));

    put(&db, "sb2", &record("sb2", json!({ "startup": { "steps": [{ "step": "clone" }] } })));
    let answer = front.rpc(LIST, json!({})).await;
    assert_eq!(answer["code"], "internal");
    assert_eq!(answer["message"], "reading the sandboxes failed: a startup step's time of sb2");
}

/// With only the chat database moved here, and no Node to ask.
async fn answer_without_node(method: &str, body: &'static str) -> coc_server::services::Answer {
    use coc_base::service_owner::ServiceOwners;
    use coc_base::store_owner::StoreOwners;
    use coc_server::rpc::Upstream;
    use coc_server::services::{self, Codec, Registry};
    use coc_server::stores::Stores;

    let owned = |key: &str| (key == "COC_STORE_OWNER_SQLITE").then(|| "server".to_owned());
    let stores = Stores::for_owners(&StoreOwners::from_env(owned).unwrap());
    let data = tempfile::tempdir().unwrap();
    stores.channel().get("sqlite", "open").unwrap()(json!({ "dataDir": data.path() }))
        .await
        .unwrap();
    let owners = [("COC_SERVICE_OWNER_SANDBOX_SERVICE".to_owned(), "server".to_owned())];
    let owners = ServiceOwners::from_vars(services::SERVED, owners).unwrap();
    let node = Upstream {
        addr: "127.0.0.1:1".parse().unwrap(),
        secret: hyper::header::HeaderValue::from_static("s"),
    };
    let registry = Registry::for_owners(&owners, &node, &stores);
    let handler = registry.handler(&format!("coc.v1.{method}")).unwrap();
    handler(Codec::Json, bytes::Bytes::from_static(body.as_bytes())).await
}

#[tokio::test]
async fn an_unreachable_node_is_unavailable() {
    use coc_server::services::{Answer, Code};
    for (method, body) in [(LIST, "{}"), (LIST, r#"{"origin":"a"}"#), (GET, r#"{"id":"sb1"}"#)] {
        let answer = answer_without_node(method, body).await;
        let Answer::Error(error) = answer else { panic!("{answer:?}") };
        assert_eq!(error.code, Code::Unavailable, "{method} {body}");
    }
}

#[tokio::test]
async fn what_needs_the_engine_is_nodes_while_node_owns_the_sandboxes() {
    use coc_server::services::Answer;
    for (method, body) in [
        (CAPACITY, "{}"),
        (GET, r#"{"id":"sb1","closeCheck":true}"#),
        (CREATE, "{}"),
        (UPDATE, r#"{"sandbox":{"id":"sb1","state":"SANDBOX_STATE_PARKED"},"updateMask":"state"}"#),
        (DELETE, r#"{"id":"sb1"}"#),
        (OPEN, r#"{"id":"sb1"}"#),
        ("SandboxService/ApplySandboxThread", r#"{"projectId":"p","id":"rc1"}"#),
    ] {
        let answer = answer_without_node(method, body).await;
        assert!(matches!(answer, Answer::Decline), "{method}: {answer:?}");
    }
}

#[tokio::test]
async fn what_needs_the_engine_waits_for_node_to_open_it() {
    let (front, data, db) = open().await;
    put(&db, "sb1", &record("sb1", json!({})));
    let opening =
        json!({ "code": "unavailable", "message": "The sandboxes are still being opened" });
    assert_eq!(front.rpc(CAPACITY, json!({})).await, opening);
    let check = json!({ "id": "sb1", "closeCheck": true });
    assert_eq!(front.rpc(GET, check.clone()).await, opening);

    engine(&front, data.path(), "ensureReady", json!({ "id": "none" })).await;
    let checked = front.rpc(GET, check).await;
    assert_eq!(checked["sandbox"]["id"], "sb1", "{checked}");
    assert_eq!(checked["closeCheck"], json!({}), "nothing would be cut short");
}

/// One `sandboxes/call`, as Node's `NativeSandboxManager` makes it.
async fn engine(front: &Front, data: &Path, op: &str, args: Value) -> Value {
    let body = json!({ "dataDir": data, "op": op, "args": args.to_string() });
    let answer = front.store("sandboxes/call", body).await;
    match answer["result"].as_str() {
        Some(text) => serde_json::from_str(text).unwrap(),
        None => answer,
    }
}

/// Node's side of the engine: ten sandboxes at most, nothing running.
fn sandbox_host(body: &str) -> String {
    let body: Value = serde_json::from_str(body).unwrap();
    let request: Value = serde_json::from_str(body["request"].as_str().unwrap()).unwrap();
    let answer = match request["op"].as_str().unwrap() {
        "settings" => json!({ "ok": { "maxSandboxes": 10 } }),
        "now" => json!({ "ok": "2026-01-01T00:00:00.000Z" }),
        "isBusy" => json!({ "error": { "message": "the chats could not be read" } }),
        _ => json!({}),
    };
    json!({ "result": answer.to_string() }).to_string()
}

#[tokio::test]
async fn runs_the_sandbox_engine_on_the_records_of_the_chat_database() {
    let answers = [("sandbox-host", NodeAnswer::reply(sandbox_host))];
    let front = Front::start_answering("SANDBOX_SERVICE", answers).await;
    let data = tempfile::tempdir().unwrap();
    let closed = engine(&front, data.path(), "ensureReady", json!({ "id": "sb1" })).await;
    assert_eq!(closed["error"]["message"], "the chat database is not open");

    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let db = Database::open(data.path().join("processes.db"), false).unwrap();
    let missing = engine(&front, data.path(), "ensureReady", json!({ "id": "sb1" })).await;
    let refusal = json!({ "error": { "message": "Sandbox \"sb1\" not found", "status": 404 } });
    assert_eq!(missing, refusal);

    // A record Node wrote later is seen, and a failure on Node's side is an error.
    let root = data.path().join("sandboxes").join("sb1");
    std::fs::create_dir_all(root.join("app")).unwrap();
    let repos = json!([{ "name": "app", "url": "https://github.com/o/app", "path": root.join("app"), "readOnly": false }]);
    put(&db, "sb1", &record("sb1", json!({ "rootPath": root, "repos": repos })));
    let ready = engine(&front, data.path(), "ensureReady", json!({ "id": "sb1" })).await;
    assert_eq!(ready["ok"]["id"], "sb1", "{ready}");
    let failed =
        engine(&front, data.path(), "release", json!({ "id": "sb1", "options": {} })).await;
    assert_eq!(failed, json!({ "error": { "message": "the chats could not be read" } }));

    let other = tempfile::tempdir().unwrap();
    let refused = engine(&front, other.path(), "recover", json!({})).await;
    assert_eq!(refused["error"]["code"], "invalid_argument");
}

/// A front that answers the writes, with the engine open and no sandbox limit.
async fn writing_front(enabled: bool) -> (Front, tempfile::TempDir, Database) {
    let context = json!({ "host": true, "enabled": enabled });
    let answers = [
        ("sandbox-context", NodeAnswer::from(context)),
        ("sandbox-host", NodeAnswer::reply(full_host)),
        ("sandbox-stop-chats", NodeAnswer::from(json!({}))),
        ("sandbox-purge-chats", NodeAnswer::from(json!({}))),
        ("sandbox-release-finished", NodeAnswer::from(json!({ "released": ["sb0"] }))),
    ];
    let (front, data, db) = open_on(Front::start_answering("SANDBOX_SERVICE", answers).await).await;
    engine(&front, data.path(), "ensureReady", json!({ "id": "none" })).await;
    front.node_got();
    (front, data, db)
}

/// Node's side of an engine whose one slot is taken.
fn full_host(body: &str) -> String {
    let body: Value = serde_json::from_str(body).unwrap();
    let request: Value = serde_json::from_str(body["request"].as_str().unwrap()).unwrap();
    let answer = match request["op"].as_str().unwrap() {
        "settings" => json!({ "ok": { "maxSandboxes": 1 } }),
        "now" => json!({ "ok": "2026-01-01T00:00:00.000Z" }),
        "isBusy" => json!({ "ok": false }),
        "pullRequestText" => {
            assert_eq!(request["args"][0]["id"], "sb1");
            assert_eq!(request["args"][1]["name"], "app");
            json!({ "ok": { "title": "Written", "body": "By AI" } })
        }
        "createPr" if request["args"][0]["title"] == "Refused" => {
            json!({ "error": { "message": "no account" } })
        }
        "createPr" => {
            let input = &request["args"][0];
            let words = format!("{}: {}", input["title"], input["body"]);
            assert!(
                ["\"Written\": \"By AI\"", "\"Mine\": \"Words\""].contains(&words.as_str()),
                "{words}"
            );
            json!({ "ok": { "url": "https://github.com/o/app/pull/7", "id": 7, "existing": false } })
        }
        _ => json!({}),
    };
    json!({ "result": answer.to_string() }).to_string()
}

/// The queries Node got, without the engine's own.
fn asked(front: &Front) -> Vec<(String, String)> {
    let asked = front.node_got().into_iter();
    let name = |path: String| path.rsplit('/').next().unwrap_or_default().to_owned();
    asked
        .map(|(path, body)| (name(path), body))
        .filter(|(name, _)| name != "sandbox-host" && name != "sandbox-context")
        .collect()
}

fn on_disk(data: &Path, id: &str, over: Value) -> String {
    let root = data.join("sandboxes").join(id);
    std::fs::create_dir_all(&root).unwrap();
    let mut fields = json!({ "rootPath": root, "repos": [], "origin": { "server": "srv" } });
    for (key, value) in over.as_object().unwrap() {
        fields[key] = value.clone();
    }
    record(id, fields)
}

#[tokio::test]
async fn closing_a_sandbox_stops_and_resolves_its_chats() {
    let (front, data, db) = writing_front(true).await;
    put(&db, "sb1", &on_disk(data.path(), "sb1", json!({})));
    chat(&db, "c1", "sandbox-sb1", json!({ "metadata": { "workspaceId": "sandbox-sb1", "a": 1 } }));
    let park = json!({
        "sandbox": { "id": "sb1", "state": "SANDBOX_STATE_PARKED" },
        "updateMask": "state",
        "stopChats": true,
    });
    let answer = front.rpc(UPDATE, park).await;
    assert_eq!(answer["sandbox"]["state"], "SANDBOX_STATE_PARKED", "{answer}");
    assert!(answer["sandbox"]["chats"][0]["resolvedAt"].is_string(), "{answer}");
    assert!(!data.path().join("sandboxes").join("sb1").exists());
    let told = asked(&front);
    assert_eq!(told[0], ("sandbox-stop-chats".into(), r#"{"id":"sb1"}"#.into()));
    assert_eq!(told[1].0, "chat-changed");
    assert_eq!(told.len(), 2, "{told:?}");
}

#[tokio::test]
async fn a_purge_deletes_the_chats_of_a_deleted_sandbox_only() {
    let (front, data, db) = writing_front(true).await;
    put(&db, "sb1", &on_disk(data.path(), "sb1", json!({})));
    let purge = json!({ "id": "sb1", "purge": true });
    let refused = front.rpc(DELETE, purge.clone()).await;
    assert_eq!(refused["code"], "failed_precondition");
    assert!(asked(&front).is_empty());

    let deleted = front.rpc(DELETE, json!({ "id": "sb1", "force": true })).await;
    assert_eq!(deleted["sandbox"]["id"], "sb1", "{deleted}");
    assert!(!data.path().join("sandboxes").join("sb1").exists());
    assert_eq!(front.rpc(DELETE, purge).await["sandbox"]["id"], "sb1");
    let purged = ("sandbox-purge-chats".to_owned(), r#"{"id":"sb1"}"#.to_owned());
    assert_eq!(asked(&front), [purged]);
}

#[tokio::test]
async fn at_the_limit_finished_sandboxes_are_closed_once_then_the_holders_named() {
    let (front, data, db) = writing_front(true).await;
    put(&db, "sb1", &on_disk(data.path(), "sb1", json!({ "title": "Mine" })));
    let make = json!({ "title": "New", "repos": [{ "url": "https://github.com/o/app" }] });
    let refused = front.rpc(CREATE, make).await;
    assert_eq!(refused["code"], "resource_exhausted", "{refused}");
    let message = refused["message"].as_str().unwrap();
    assert!(message.contains("- \"Mine\" (sb1): idle"), "{message}");
    let released = ("sandbox-release-finished".to_owned(), "{}".to_owned());
    assert_eq!(asked(&front), [released]);
}

#[tokio::test]
async fn while_hosting_is_off_only_this_servers_own_sandboxes_change() {
    let (front, data, db) = writing_front(false).await;
    put(&db, "sb1", &on_disk(data.path(), "sb1", json!({})));
    put(&db, "sb2", &on_disk(data.path(), "sb2", json!({ "local": true })));
    let state = |id: &str| json!({ "sandbox": { "id": id, "state": "SANDBOX_STATE_PARKED" }, "updateMask": "state" });
    for (method, body) in
        [(CREATE, json!({})), (UPDATE, state("sb1")), (DELETE, json!({ "id": "sb1" }))]
    {
        let refused = front.rpc(method, body).await;
        assert_eq!(refused["code"], "permission_denied", "{method}: {refused}");
    }
    assert!(data.path().join("sandboxes").join("sb1").exists());
    let parked = front.rpc(UPDATE, state("sb2")).await;
    assert_eq!(parked["sandbox"]["state"], "SANDBOX_STATE_PARKED", "{parked}");
}

#[tokio::test]
async fn opens_a_pull_request_with_the_text_and_account_of_node() {
    let (front, data, db) = writing_front(true).await;
    // A checkout with one commit that `main` doesn't have.
    let repo = data.path().join("sandboxes").join("sb1").join("app");
    std::fs::create_dir_all(&repo).unwrap();
    let git = |args: &[&str]| {
        let mut run = std::process::Command::new("git");
        run.current_dir(&repo).args(["-c", "user.name=T", "-c", "user.email=t@example.com"]);
        let done = run.args(["-c", "commit.gpgsign=false"]).args(args).output().unwrap();
        assert!(done.status.success(), "{args:?}: {done:?}");
        String::from_utf8(done.stdout).unwrap().trim().to_owned()
    };
    git(&["init", "-q", "-b", "main"]);
    git(&["commit", "-q", "--allow-empty", "-m", "one"]);
    let base = git(&["rev-parse", "HEAD"]);
    git(&["commit", "-q", "--allow-empty", "-m", "two"]);
    let repos = json!([{
        "name": "app", "url": "https://github.com/o/app", "path": repo, "readOnly": false,
        "baseSha": base,
    }]);
    let fields = json!({ "repos": repos, "unpushedCommits": 9 });
    put(&db, "sb1", &on_disk(data.path(), "sb1", fields.clone()));

    let answer = front.rpc(OPEN, json!({ "id": "sb1" })).await;
    let url = "https://github.com/o/app/pull/7";
    let created =
        json!([{ "repo": "app", "outcome": "SANDBOX_PULL_REQUEST_OUTCOME_CREATED", "url": url }]);
    assert_eq!(answer["results"], created, "{answer}");
    assert_eq!(answer["sandbox"]["pullRequests"][0]["url"], url);
    let stored = Documents::new(db.clone(), "sandboxes").unwrap().get("_server", "sb1").unwrap();
    let stored: Value = serde_json::from_str(&stored.unwrap()).unwrap();
    assert_eq!(stored["repos"][0]["pullRequest"]["id"], 7);

    // The caller's own words win, and Node's refusal is the repo's result.
    put(&db, "sb1", &on_disk(data.path(), "sb1", fields.clone()));
    let own = json!({ "id": "sb1", "title": " Mine ", "body": "Words" });
    assert_eq!(front.rpc(OPEN, own).await["results"], created);
    put(&db, "sb1", &on_disk(data.path(), "sb1", fields));
    let answer = front.rpc(OPEN, json!({ "id": "sb1", "title": "Refused" })).await;
    let refused = json!([{
        "repo": "app", "outcome": "SANDBOX_PULL_REQUEST_OUTCOME_FAILED", "error": "no account",
    }]);
    assert_eq!(answer["results"], refused, "{answer}");
    assert_eq!(answer["sandbox"].get("pullRequests"), None);
}
