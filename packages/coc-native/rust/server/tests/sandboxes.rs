//! With `COC_SERVICE_OWNER_SANDBOX_SERVICE=server` the front answers the
//! Admin sandbox overview (`ListSandboxes` without an origin) and full
//! sandboxes from the chat database, asking Node (`sandbox-context`) for what
//! only it knows, and the request checks Node makes first. That the answers equal Node's is checked by
//! coc's `test/conformance/rust-front-sandboxes.conformance.test.ts`.

mod common;

use std::path::Path;

use coc_native_core::sqlite::Database;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::{insert_process_json, register_workspace_json};
use common::{Front, NodeAnswer};
use serde_json::{json, Value};

const LIST: &str = "SandboxService/ListSandboxes";
const REMOVE_PROJECT: &str = "ProjectService/DeleteProject";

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
            json!({ "origin": { "server": "srv-a", "project": "p1", "label": "Old name" }, "repos": repos, "startup": startup, "available": [{ "name": "lib", "url": "l" }] }),
        ),
    );
    put(&db, "sb3", &record("sb3", json!({ "status": "removed" })));
    put(
        &db,
        "sb4",
        &record(
            "sb4",
            json!({ "status": "parked", "parkedAt": at(5), "updatedAt": at(40), "origin": { "server": "srv-b", "label": "Mac" } }),
        ),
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
    // A server this one saved no label for goes by the name it gave.
    assert_eq!(parked["serverLabel"], "Mac");
    assert_eq!(local["projectName"], "Mine");
    assert_eq!(local["local"], true);
    assert_eq!(local["sizeBytes"], "10");
    assert_eq!(remote["serverId"], "srv-a");
    // The label saved here comes first.
    assert_eq!(remote["serverLabel"], "Laptop");
    assert_eq!(remote["projectId"], "p1");
    // This process owns the sandboxes and has not measured them: not Node's numbers.
    assert_eq!(remote.get("measuredSizeBytes"), None);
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
    assert_eq!(asked[0].1, r#"{"servers":["srv-a","srv-b"]}"#);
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
    let from = |project: &str| json!({ "server": "srv-a", "project": project, "instructions": "Keep PRs small." });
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
    assert_eq!(sandbox["origin"]["instructions"], "Keep PRs small.");
    assert_eq!(sandbox["chats"][0]["chatId"], "c1");
    assert_eq!(sandbox["chats"][0]["title"], "First");
    assert_eq!(one.get("closeCheck"), None);

    let ids = |answer: Value| -> Vec<String> {
        let sandboxes = answer["sandboxes"].as_array().cloned().unwrap_or_default();
        sandboxes.iter().map(|s| s["id"].as_str().unwrap().to_owned()).collect()
    };
    // Newest first, without the removed one.
    let by_server = front.rpc(LIST, json!({ "origin": "srv-a" })).await;
    assert_eq!(ids(by_server.clone()), ["sb2", "sb1"]);
    assert_eq!(by_server["sandboxes"][1]["origin"].get("instructions"), None);
    let by_project = front.rpc(LIST, json!({ "origin": "srv-a:p1" })).await;
    assert_eq!(ids(by_project.clone()), ["sb1"]);
    assert_eq!(by_project["sandboxes"][0]["origin"].get("instructions"), None);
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
    assert_eq!(front.rpc(CREATE, json!({ "firstChat": { "content": "Hi" } })).await, "node");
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
        (THREADS, r#"{"projectId":"p"}"#),
        (FORGET, r#"{"projectId":"p","id":"rc1"}"#),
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
    writing_front_of("SANDBOX_SERVICE", enabled).await
}

async fn writing_front_of(service: &str, enabled: bool) -> (Front, tempfile::TempDir, Database) {
    let checks = json!({
        "idleDays": 7, "diskWarnings": true, "minFreeBytes": 1000, "maxSandboxBytes": 50,
        "hostName": "box",
    });
    let context = json!({ "host": true, "enabled": enabled, "checks": checks });
    let answers = [
        ("sandbox-context", NodeAnswer::from(context)),
        ("sandbox-host", NodeAnswer::reply(full_host)),
        ("sandbox-stop-chats", NodeAnswer::from(json!({}))),
        ("sandbox-purge-chats", NodeAnswer::from(json!({}))),
    ];
    let (front, data, db) = open_on(Front::start_answering(service, answers).await).await;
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
        .filter(|(name, _)| {
            !["sandbox-host", "sandbox-context", "sandbox-saved"].contains(&name.as_str())
        })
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
    // Node hears of the saved record, for the server the sandbox is for.
    let saved =
        front.node_got().into_iter().find(|(path, _)| path.ends_with("event/sandbox-saved"));
    assert_eq!(saved.unwrap().1, r#"{"workspaceId":"sandbox-sb1"}"#);
    assert!(!data.path().join("sandboxes").join("sb1").exists());
    assert_eq!(front.rpc(DELETE, purge).await["sandbox"]["id"], "sb1");
    let purged = ("sandbox-purge-chats".to_owned(), r#"{"id":"sb1"}"#.to_owned());
    assert_eq!(asked(&front), [purged]);
}

#[tokio::test]
async fn at_the_limit_the_holders_that_are_not_finished_are_named() {
    let (front, data, db) = writing_front(true).await;
    put(&db, "sb1", &on_disk(data.path(), "sb1", json!({ "title": "Mine" })));
    let make = json!({ "title": "New", "repos": [{ "url": "https://github.com/o/app" }] });
    let refused = front.rpc(CREATE, make).await;
    assert_eq!(refused["code"], "resource_exhausted", "{refused}");
    let message = refused["message"].as_str().unwrap();
    assert!(message.contains("- \"Mine\" (sb1): idle"), "{message}");
    assert!(asked(&front).is_empty());
}

fn stored(db: &Database, id: &str) -> Value {
    let record = Documents::new(db.clone(), "sandboxes").unwrap().get("_server", id).unwrap();
    serde_json::from_str(&record.unwrap()).unwrap()
}

#[tokio::test]
async fn sandboxes_whose_work_is_done_are_closed() {
    let (front, data, db) = writing_front(true).await;
    for id in ["sb1", "sb2", "sb3"] {
        put(&db, id, &on_disk(data.path(), id, json!({})));
    }
    let resolved = json!({ "workspaceId": "sandbox-sb1", "resolvedAt": at(9) });
    chat(&db, "c1", "", json!({ "metadata": resolved, "endTime": at(5) }));
    chat(&db, "c2", "sandbox-sb2", json!({ "endTime": at(5) }));
    chat(&db, "c3", "sandbox-sb3", json!({ "status": "running" }));
    let released = front.store("sandboxes/release-finished", json!({})).await;
    assert_eq!(released, json!({ "result": ["sb1", "sb2"] }));
    let states = ["sb1", "sb2", "sb3"].map(|id| stored(&db, id)["status"].clone());
    assert_eq!(states, ["parked", "parked", "ready"]);
    // An idle sandbox's chat may still wait for a look: it stays open.
    let idle = front.rpc(GET, json!({ "id": "sb2" })).await;
    assert_eq!(idle["sandbox"]["chats"][0].get("resolvedAt"), None, "{idle}");

    let (front, data, db) = writing_front(false).await;
    put(&db, "sb1", &on_disk(data.path(), "sb1", json!({})));
    chat(&db, "c1", "sandbox-sb1", json!({ "endTime": at(5) }));
    let released = front.store("sandboxes/release-finished", json!({})).await;
    assert_eq!(released, json!({ "result": [] }), "hosting is off");
}

#[tokio::test]
async fn a_low_disk_is_told_with_the_largest_sandboxes() {
    let (front, data, db) = writing_front(true).await;
    put(&db, "sb1", &on_disk(data.path(), "sb1", json!({ "title": "Big" })));
    chat(&db, "c1", "sandbox-sb1", json!({}));
    std::fs::write(data.path().join("sandboxes/sb1/file"), vec![1; 100_000]).unwrap();
    let ask = |free: u32| front.store("sandboxes/disk-warnings", json!({ "freeBytes": free }));
    let fine = ask(1000).await;
    let nothing = json!({
        "enabled": true, "hostName": "box", "minFreeBytes": 1000, "maxSandboxBytes": 50,
        "lowFree": false, "largest": [],
    });
    assert_eq!(fine, json!({ "result": nothing }));
    // Getting low measures the sandboxes.
    let low = tokio::time::timeout(std::time::Duration::from_secs(20), async {
        loop {
            let low = ask(999).await["result"].clone();
            assert_eq!(low["lowFree"], true);
            if low["largest"] != json!([]) {
                return low["largest"][0].clone();
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    });
    let low = low.await.unwrap();
    assert_eq!(
        (&low["id"], &low["title"], &low["processId"]),
        (&json!("sb1"), &json!("Big"), &json!("c1"))
    );
    assert!(low["sizeBytes"].as_f64().unwrap() >= 100_000.0, "{low}");
    let listed = front.rpc(LIST, json!({})).await;
    assert_eq!(listed["sandboxes"][0]["measuredAt"], low["measuredAt"], "{listed}");
}

#[tokio::test]
async fn without_the_settings_of_the_checks_there_is_an_error() {
    let answers = [("sandbox-context", NodeAnswer::from(json!({ "host": true, "enabled": true })))];
    let front = Front::start_answering("SANDBOX_SERVICE", answers).await;
    let (front, _data, _db) = open_on(front).await;
    let answer = front.store("sandboxes/disk-warnings", json!({})).await;
    let message = answer["error"]["message"].as_str().unwrap();
    assert!(message.contains("the settings of the checks are missing"), "{answer}");
}

#[tokio::test]
async fn a_wrong_environment_or_plugin_snapshot_makes_no_sandbox() {
    let (front, data, _db) = writing_front(true).await;
    let repos = json!([{ "url": "https://github.com/o/app" }]);
    for (body, message) in [
        (
            json!({ "repos": repos, "environmentId": " env " }),
            "Environment 'env' does not exist on this server",
        ),
        (
            json!({ "repos": repos, "pluginSnapshotJson": "{}" }),
            "Invalid plugin snapshot: Sandbox plugin snapshot is invalid: snapshot.globalEnabled must be a boolean",
        ),
    ] {
        let refused = front.rpc(CREATE, body).await;
        assert_eq!(refused, json!({ "code": "invalid_argument", "message": message }));
    }
    // An environments file that can't be read is an error, not a missing environment.
    std::fs::write(data.path().join("environments.json"), "{").unwrap();
    let failed = front.rpc(CREATE, json!({ "repos": repos, "environmentId": "env" })).await;
    assert_eq!(failed["code"], "internal", "{failed}");
    assert!(asked(&front).is_empty());
    assert!(!data.path().join("sandboxes").exists());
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

/// The repos of the sandbox `id`: one checkout, a worktree of the shared
/// clone, with a commit that no remote branch has.
fn unpushed_checkout(data: &Path, id: &str) -> Value {
    let sandboxes = data.join("sandboxes");
    let (from, repo) = (data.join("from"), sandboxes.join(id).join("app"));
    let clone = sandboxes.join("repos").join("app-2895c947.git");
    for folder in [&from, &sandboxes.join(id), &sandboxes.join("repos")] {
        std::fs::create_dir_all(folder).unwrap();
    }
    let git = |cwd: &Path, args: &[&str]| {
        let mut run = std::process::Command::new("git");
        run.current_dir(cwd).args(["-c", "user.name=T", "-c", "user.email=t@example.com"]);
        let done = run.args(["-c", "commit.gpgsign=false"]).args(args).output().unwrap();
        assert!(done.status.success(), "{args:?}: {done:?}");
        String::from_utf8(done.stdout).unwrap().trim().to_owned()
    };
    git(&from, &["init", "-q", "-b", "main"]);
    git(&from, &["commit", "-q", "--allow-empty", "-m", "one"]);
    let base = git(&from, &["rev-parse", "HEAD"]);
    git(data, &["clone", "-q", "--bare", "from", clone.to_str().unwrap()]);
    git(&clone, &["update-ref", "refs/remotes/origin/main", &base]);
    let branch = format!("coc/{id}");
    git(&clone, &["worktree", "add", "-q", "-b", &branch, repo.to_str().unwrap(), "main"]);
    std::fs::write(repo.join("two.txt"), "two").unwrap();
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "-q", "-m", "two"]);
    json!([{
        "name": "app", "url": "https://github.com/o/app", "path": repo, "readOnly": false,
        "baseSha": base,
    }])
}

#[tokio::test]
async fn removing_a_sandbox_with_commits_never_pushed_needs_force() {
    let (front, data, db) = writing_front(true).await;
    let repos = unpushed_checkout(data.path(), "sb1");
    put(&db, "sb1", &on_disk(data.path(), "sb1", json!({ "repos": repos })));
    let root = data.path().join("sandboxes").join("sb1");
    let refused = front.rpc(DELETE, json!({ "id": "sb1" })).await;
    assert_eq!(refused["code"], "failed_precondition", "{refused}");
    assert_eq!(
        refused["message"],
        "The sandbox has 1 commit that was never pushed; discard with force to remove anyway"
    );
    assert!(root.exists());
    assert_eq!(stored(&db, "sb1")["status"], "ready");
    let removed = front.rpc(DELETE, json!({ "id": "sb1", "force": true })).await;
    assert_eq!(removed["sandbox"]["id"], "sb1", "{removed}");
    assert_eq!(stored(&db, "sb1")["status"], "removed");
    assert!(!root.exists());
}

#[tokio::test]
async fn deleting_a_project_removes_its_sandboxes_but_no_work() {
    let (front, data, db) = writing_front_of("PROJECT_SERVICE", true).await;
    let data_dir = data.path().to_str().unwrap();
    let here = coc_native_core::remote_servers::identity::get_or_create(data_dir).unwrap();
    group(data.path(), "group-one", "One");
    let project = json!({ "id": "group-one", "name": "One", "rootPath": data_dir });
    register_workspace_json(&db, &project.to_string()).unwrap();
    let mine = json!({ "server": here, "project": "group-one" });
    let repos = unpushed_checkout(data.path(), "sb1");
    put(&db, "sb1", &on_disk(data.path(), "sb1", json!({ "origin": mine, "repos": repos })));
    put(&db, "sb2", &on_disk(data.path(), "sb2", json!({ "origin": mine })));
    let theirs = json!({ "server": "elsewhere", "project": "group-one" });
    put(&db, "sb3", &on_disk(data.path(), "sb3", json!({ "origin": theirs })));
    chat(&db, "c1", "sandbox-sb2", json!({ "status": "running" }));

    let refused = front.rpc(REMOVE_PROJECT, json!({ "id": "group-one" })).await;
    assert_eq!(refused["code"], "failed_precondition", "{refused}");
    let why = refused["message"].as_str().unwrap();
    assert!(why.contains("\"Sandbox sb1\" has 1 commit never pushed"), "{why}");
    assert!(why.contains("\"Sandbox sb2\" has a running chat"), "{why}");
    assert_eq!(stored(&db, "sb2")["status"], "ready");

    // The work is pushed and the chat is done.
    db.exec("UPDATE processes SET status = 'completed'").unwrap();
    put(&db, "sb1", &on_disk(data.path(), "sb1", json!({ "origin": mine })));
    let deleted = front.rpc(REMOVE_PROJECT, json!({ "id": "group-one" })).await;
    assert_eq!(deleted, json!({}));
    let status = |id: &str| stored(&db, id)["status"].clone();
    assert_eq!([status("sb1"), status("sb2"), status("sb3")], ["removed", "removed", "ready"]);
    let again = front.rpc(REMOVE_PROJECT, json!({ "id": "group-one" })).await;
    assert_eq!(again["code"], "not_found");
}

#[tokio::test]
async fn opens_a_pull_request_with_the_text_and_account_of_node() {
    let (front, data, db) = writing_front(true).await;
    let repos = unpushed_checkout(data.path(), "sb1");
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

const APPLY: &str = "SandboxService/ApplySandboxThread";

#[tokio::test]
async fn work_a_folder_has_already_is_no_change() {
    let (front, data, db) = writing_front(true).await;
    let repos = unpushed_checkout(data.path(), "sb1");
    put(&db, "sb1", &on_disk(data.path(), "sb1", json!({ "repos": repos, "local": true })));
    let folder = data.path().join("from");
    for (key, value) in
        [("user.name", "T"), ("user.email", "t@example.com"), ("commit.gpgsign", "false")]
    {
        let mut run = std::process::Command::new("git");
        let done = run.current_dir(&folder).args(["config", key, value]).status().unwrap();
        assert!(done.success());
    }
    let project = data.path().join("repos").join("group-one");
    std::fs::create_dir_all(&project).unwrap();
    let file = json!({ "name": "One", "members": ["ws"] }).to_string();
    std::fs::write(project.join("group.json"), file).unwrap();
    let url = "https://github.com/o/app";
    let workspace = json!({ "id": "ws", "name": "app", "rootPath": folder, "remoteUrl": url });
    register_workspace_json(&db, &workspace.to_string()).unwrap();
    let thread = link("rc1", "local", "sb1", json!({})).to_string();
    threads(&db).put("group-one", "rc1", &thread, 0).unwrap();

    let mut outcomes = Vec::new();
    for mode in ["SQUASH", "SQUASH", "MERGE", "MERGE"] {
        let mode = format!("SANDBOX_APPLY_MODE_{mode}");
        let ask = json!({ "projectId": "group-one", "id": "rc1", "mode": mode });
        let answer = front.rpc(APPLY, ask).await;
        let outcome = answer["results"][0]["outcome"].as_str();
        outcomes.push(outcome.unwrap_or_else(|| panic!("{answer}")).to_owned());
    }
    let wanted = ["APPLIED", "NO_CHANGES", "APPLIED", "NO_CHANGES"];
    assert_eq!(outcomes, wanted.map(|outcome| format!("SANDBOX_APPLY_OUTCOME_{outcome}")));
    assert!(folder.join("two.txt").exists());
}

const THREADS: &str = "SandboxService/ListSandboxThreads";
const FORGET: &str = "SandboxService/DeleteSandboxThread";

fn link(id: &str, server: &str, sandbox: &str, over: Value) -> Value {
    let mut link = json!({
        "id": id, "projectId": "group-p1", "serverId": server, "sandboxId": sandbox, "title": id,
        "workspaceId": format!("sandbox-{sandbox}"), "state": "started", "processId": format!("chat-{id}"),
        "createdAt": at(1), "updatedAt": at(1),
    });
    for (key, value) in over.as_object().unwrap() {
        link[key] = value.clone();
    }
    link
}

fn threads(db: &Database) -> Documents {
    Documents::new(db.clone(), "remote-project-chats").unwrap()
}

/// A front where Node answers `sandbox-threads` with `listing`; the links are stored as it says.
async fn threads_front(listing: Value) -> (Front, tempfile::TempDir, Database) {
    let known = json!({ "threads": true, "listing": listing.to_string() });
    let answers = [
        ("sandbox-context", NodeAnswer::from(json!({ "host": true, "enabled": false }))),
        ("sandbox-host", NodeAnswer::reply(full_host)),
        ("sandbox-purge-chats", NodeAnswer::from(json!({}))),
        ("sandbox-threads", NodeAnswer::from(known)),
        ("sandbox-threads-listed", NodeAnswer::from(json!({}))),
        ("sandbox-thread-removed", NodeAnswer::from(json!({}))),
    ];
    let (front, data, db) = open_on(Front::start_answering("SANDBOX_SERVICE", answers).await).await;
    engine(&front, data.path(), "ensureReady", json!({ "id": "none" })).await;
    front.node_got();
    for link in listing["links"].as_array().unwrap() {
        threads(&db).put("group-p1", link["id"].as_str().unwrap(), &link.to_string(), 0).unwrap();
    }
    (front, data, db)
}

#[tokio::test]
async fn lists_threads_here_and_on_the_servers_node_reaches() {
    let away = json!({
        "id": "sb7", "status": "ready", "branch": "coc/away", "workspaceId": "sandbox-sb7", "repos": [],
        "chats": [{ "processId": "chat-rc2", "status": "running", "title": "Away", "liveStatus": "Reading" }],
    });
    let listing = json!({
        "machine": "Desk", "origin": "me:group-p1", "lost": [],
        "links": [
            link("rc1", "local", "sb1", json!({})),
            link("rc2", "far", "sb7", json!({ "createdAt": at(2) })),
            // Its listing began before the thread last changed.
            link("rc3", "far", "sb8", json!({ "createdAt": at(3), "branch": "coc/kept" })),
            link("rc4", "slow", "sb9", json!({ "createdAt": at(4) })),
            link("rc5", "unknown", "sb9", json!({ "createdAt": at(5) })),
        ],
        "floors": { "rc1": 3, "rc2": 4, "rc3": 6, "rc4": 0, "rc5": 0 },
        "servers": {
            "local": { "label": "This computer", "pending": false, "read": 9 },
            "far": { "label": "Laptop", "baseUrl": "http://far", "pending": false, "read": 5, "sandboxes": [away] },
            "slow": { "label": "Slow", "baseUrl": "http://slow", "pending": true },
        },
    });
    let (front, data, db) = threads_front(listing).await;
    let folder = data.path().join("repos").join("group-p1");
    std::fs::create_dir_all(&folder).unwrap();
    let pins = json!({ "sandbox:rc1": at(9), "sandbox:rc1:other": at(8) });
    let group = json!({ "name": "P", "members": [], "pinnedThreads": pins });
    std::fs::write(folder.join("group.json"), group.to_string()).unwrap();
    let mine = json!({ "local": true, "origin": { "server": "me", "project": "group-p1" } });
    put(&db, "sb1", &record("sb1", mine));
    chat(&db, "chat-rc1", "sandbox-sb1", json!({ "title": "Here" }));
    chat(&db, "other", "sandbox-sb1", json!({}));

    let answer = front.rpc(THREADS, json!({ "projectId": "group-p1" })).await;
    let rows = answer["threads"].as_array().unwrap();
    let ids: Vec<_> = rows.iter().map(|row| row["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["rc5", "rc4", "rc3", "rc2", "rc1"], "{answer}");
    let [unknown, slow, old, away, here] = &rows[..] else { panic!("{answer}") };
    assert_eq!(unknown.get("online"), None);
    assert_eq!(unknown["runLocation"]["unreachable"], true);
    assert_eq!(slow["online"], true);
    assert_eq!((&old["branch"], old.get("sandboxState")), (&json!("coc/kept"), None));
    assert_eq!((&away["title"], &away["liveStatus"]), (&json!("Away"), &json!("Reading")));
    assert_eq!(away["baseUrl"], "http://far");
    assert_eq!(away["runLocation"]["machine"], "Laptop");
    assert_eq!((&here["title"], &here["chatStatus"]), (&json!("Here"), &json!("completed")));
    assert_eq!(here["runLocation"]["machine"], "Desk");
    assert_eq!(here["pinnedAt"], "2026-01-01T00:00:09Z");
    assert_eq!(here["sandboxChats"][0]["pinnedAt"], "2026-01-01T00:00:08Z");

    // What the listings showed is kept on the links, and Node hears which it used.
    let kept = threads(&db).get("group-p1", "rc2").unwrap().unwrap();
    assert_eq!(serde_json::from_str::<Value>(&kept).unwrap()["chatStatus"], "running");
    let asked = asked(&front);
    let (name, told) = asked.last().unwrap();
    assert_eq!(name, "sandbox-threads-listed");
    let told: Value = serde_json::from_str(told).unwrap();
    let mut told: Vec<Value> = serde_json::from_str(told["rows"].as_str().unwrap()).unwrap();
    told.sort_by_key(|row| row["id"].to_string());
    assert_eq!(told.len(), 2, "{told:?}");
    assert_eq!(
        (&told[0]["id"], &told[0]["read"], told[0].get("chat")),
        (&json!("rc1"), &json!(9), None)
    );
    assert_eq!((&told[1]["id"], &told[1]["chat"]["status"]), (&json!("rc2"), &json!("running")));
}

#[tokio::test]
async fn a_thread_changed_or_removed_meanwhile_is_not_overwritten() {
    let away = |id: &str| json!({ "id": id, "status": "ready", "repos": [], "chats": [{ "processId": "chat-rc1", "status": "running" }] });
    let listing = json!({
        "machine": "Desk", "origin": "me:group-p1", "lost": [], "floors": { "rc1": 0, "rc2": 0 },
        "links": [link("rc1", "far", "sb7", json!({})), link("rc2", "far", "sb8", json!({}))],
        "servers": { "far": { "label": "Laptop", "pending": false, "read": 5, "sandboxes": [away("sb7"), away("sb8")] } },
    });
    let (front, _data, db) = threads_front(listing).await;
    let newer =
        link("rc1", "far", "sb7", json!({ "updatedAt": at(9), "error": "newer" })).to_string();
    threads(&db).put("group-p1", "rc1", &newer, 0).unwrap();
    threads(&db).delete("group-p1", "rc2").unwrap();
    let answer = front.rpc(THREADS, json!({ "projectId": "group-p1" })).await;
    let rows = answer["threads"].as_array().unwrap();
    let changed = rows.iter().find(|row| row["id"] == "rc1").unwrap();
    assert_eq!((&changed["error"], changed.get("chatStatus")), (&json!("newer"), None));
    assert_eq!(threads(&db).get("group-p1", "rc1").unwrap().unwrap(), newer);
    assert_eq!(threads(&db).get("group-p1", "rc2").unwrap(), None);
}

#[tokio::test]
async fn a_server_without_threads_refuses_the_list() {
    let answers = [
        ("sandbox-host", NodeAnswer::reply(full_host)),
        ("sandbox-threads", NodeAnswer::from(json!({ "threads": false }))),
    ];
    let (front, data, _db) =
        open_on(Front::start_answering("SANDBOX_SERVICE", answers).await).await;
    engine(&front, data.path(), "ensureReady", json!({ "id": "none" })).await;
    let refused = front.rpc(THREADS, json!({ "projectId": "group-p1" })).await;
    assert_eq!(refused["message"], "Sandbox threads are unavailable on this server", "{refused}");
}

#[tokio::test]
async fn removing_the_last_thread_of_a_sandbox_purges_its_chats_where_they_are() {
    let links = json!([
        link("rc1", "far", "sb7", json!({})),
        link("rc2", "far", "sb7", json!({})),
        link("rc3", "local", "sb1", json!({})),
    ]);
    let (front, _data, db) = threads_front(json!({ "links": links })).await;
    put(&db, "sb1", &record("sb1", json!({ "local": true, "status": "removed" })));
    for (id, purge) in [("rc1", false), ("rc2", true)] {
        assert_eq!(
            front.rpc(FORGET, json!({ "projectId": "group-p1", "id": id })).await,
            json!({})
        );
        let told = asked(&front);
        assert_eq!(told.len(), 1, "{told:?}");
        let body: Value = serde_json::from_str(&told[0].1).unwrap();
        let expected = json!({ "projectId": "group-p1", "id": id, "serverId": "far", "sandboxId": "sb7", "purge": purge });
        assert_eq!((told[0].0.as_str(), body), ("sandbox-thread-removed", expected));
    }
    front.rpc(FORGET, json!({ "projectId": "group-p1", "id": "rc3" })).await;
    let told: Vec<_> = asked(&front).into_iter().map(|(name, _)| name).collect();
    assert_eq!(told, ["sandbox-thread-removed", "sandbox-purge-chats"]);
    assert!(threads(&db).list("group-p1").unwrap().is_empty());
    let missing = front.rpc(FORGET, json!({ "projectId": "group-p1", "id": "rc3" })).await;
    assert_eq!(missing["code"], "not_found");
}

const START: &str = "SandboxService/CreateSandboxThread";
const AGAIN: &str = "SandboxService/RestartSandboxThread";

/// A front whose project `group-p1` runs on the server `far`, as Node tells of it.
async fn starting_front(
    known: Value,
    extras: Value,
    asked: Value,
) -> (Front, tempfile::TempDir, Database) {
    let answers = [
        ("sandbox-context", NodeAnswer::from(json!({ "host": true, "enabled": false }))),
        ("sandbox-host", NodeAnswer::reply(full_host)),
        ("sandbox-thread-host", NodeAnswer::from(known)),
        ("sandbox-thread-extras", NodeAnswer::from(extras)),
        ("sandbox-thread-ask", NodeAnswer::from(asked)),
        ("sandbox-thread-removed", NodeAnswer::from(json!({}))),
    ];
    let (front, data, db) = open_on(Front::start_answering("SANDBOX_SERVICE", answers).await).await;
    engine(&front, data.path(), "ensureReady", json!({ "id": "none" })).await;
    front.node_got();
    let folder = data.path().join("repos").join("group-p1");
    std::fs::create_dir_all(folder.join("files")).unwrap();
    std::fs::write(folder.join("files").join("plan.txt"), "the plan").unwrap();
    let group = json!({
        "name": "P", "members": [], "runOn": { "serverId": "far" }, "environmentId": "env_1",
        "remoteRepos": [{ "url": "https://github.com/o/app" }, { "url": "https://github.com/o/lib", "readOnly": true }],
        "pinnedFiles": ["plan.txt", "../out"], "instructions": "Be kind",
    });
    std::fs::write(folder.join("group.json"), group.to_string()).unwrap();
    (front, data, db)
}

fn far(over: Value) -> Value {
    let mut host = json!({
        "label": "Laptop", "reachable": true, "firstChatOnHost": true, "identity": "id-far", "origin": "me", "reports": true,
    });
    for (key, value) in over.as_object().unwrap() {
        host[key] = value.clone();
    }
    json!({ "threads": true, "machine": "Desk", "host": host.to_string() })
}

fn stored_threads(db: &Database) -> Vec<Value> {
    let rows = threads(db).list("group-p1").unwrap();
    rows.iter().map(|(_, row)| serde_json::from_str(row).unwrap()).collect()
}

#[tokio::test]
async fn a_thread_on_another_server_takes_its_files_skills_and_first_message_along() {
    let extras = json!({
        "plugins": { "snapshot": { "globalEnabled": true }, "skipped": ["slow (timeout)"] },
        "projectExtensions": { "mcpOff": ["m"] },
    });
    let extras = json!({ "extras": extras.to_string() });
    let (front, _data, db) = starting_front(far(json!({})), extras, json!({})).await;
    let request = json!({
        "projectId": "group-p1", "content": " Do it\nplease ", "provider": "codex",
        "attachments": [{ "name": "a.txt", "data": "aGk=" }],
    });
    let answer = front.rpc(START, request).await;
    let thread = &answer["thread"];
    assert_eq!(
        (&thread["title"], &thread["serverLabel"]),
        (&json!("Do it"), &json!("Laptop")),
        "{answer}"
    );

    let [link] = &stored_threads(&db)[..] else { panic!("one thread") };
    let id = link["id"].as_str().unwrap();
    assert_eq!((thread["id"].as_str(), id.len(), &id[..2]), (Some(id), 14, "rc"));
    assert_eq!((&link["state"], &link["firstChatOnHost"]), (&json!("preparing"), &json!(true)));
    assert_eq!(
        link["skillSnapshotWarning"],
        "Skipped unavailable auto-detected skills: slow (timeout)."
    );
    let ask = json!({
        "body": {
            "requestId": id,
            "repos": [{ "url": "https://github.com/o/app" }],
            "available": [{ "url": "https://github.com/o/lib", "readOnly": true }],
            "title": "Do it",
            "origin": { "server": "me", "project": "group-p1", "instructions": "Be kind", "label": "Desk" },
            "projectExtensions": { "mcpOff": ["m"] },
            "pluginSnapshot": { "globalEnabled": true },
            "firstChat": {
                "content": "Do it\nplease", "mode": "autopilot", "provider": "codex",
                "attachments": [
                    { "name": "plan.txt", "mimeType": "text/plain", "size": 8, "dataUrl": "data:text/plain;base64,dGhlIHBsYW4=" },
                    { "name": "a.txt", "mimeType": "application/octet-stream", "size": 2, "dataUrl": "data:application/octet-stream;base64,aGk=" },
                ],
            },
        },
        "copy": [null],
        "identity": "id-far",
    });
    assert_eq!(link["ask"], ask);
    let asked = asked(&front);
    let names: Vec<_> = asked.iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(names, ["sandbox-thread-host", "sandbox-thread-extras", "sandbox-thread-ask"]);
    assert_eq!(asked[2].1, json!({ "projectId": "group-p1", "id": id }).to_string());

    // Started again with its own options, without the files sent with it.
    let again = front.rpc(AGAIN, json!({ "projectId": "group-p1", "id": id })).await;
    let [next] = &stored_threads(&db)[..] else { panic!("one thread") };
    assert_eq!(again["thread"]["id"], next["id"], "{again}");
    assert_ne!(next["id"], link["id"]);
    let chat = &next["ask"]["body"]["firstChat"];
    assert_eq!(chat["provider"], "codex");
    assert_eq!(chat["attachments"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn a_thread_that_cannot_start_says_why_and_leaves_nothing_asked() {
    let refused = |code: &str, message: &str| json!({ "code": code, "message": message });
    let none = json!({ "threads": true, "machine": "Desk", "host": "null" });
    let unregistered = "The remote server this project runs on is not registered any more";
    let extras = json!({ "extras": "{}" });
    for (known, extras, asked, answer) in [
        (
            json!({ "threads": false }),
            &extras,
            json!({}),
            refused("unavailable", "Sandbox threads are unavailable on this server"),
        ),
        (none, &extras, json!({}), refused("failed_precondition", unregistered)),
        (
            far(json!({ "reachable": false })),
            &extras,
            json!({}),
            refused("failed_precondition", "Laptop is offline"),
        ),
        (
            far(json!({})),
            &json!({ "error": "Turn the skill off" }),
            json!({}),
            refused("internal", "Turn the skill off"),
        ),
        (
            far(json!({})),
            &extras,
            json!({ "status": 429, "message": "full" }),
            refused("resource_exhausted", "full"),
        ),
    ] {
        let was_asked = asked != json!({});
        let (front, _data, db) = starting_front(known, extras.clone(), asked).await;
        let start = json!({ "projectId": "group-p1", "content": "Go" });
        assert_eq!(front.rpc(START, start).await, answer);
        // Node forgets a thread its server refused.
        assert_eq!(stored_threads(&db).len(), usize::from(was_asked), "{answer}");
    }
}
