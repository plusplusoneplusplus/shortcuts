//! With `COC_SERVICE_OWNER_CHAT_SERVICE=server` the front reads chats and
//! their messages from the chat database it owns, and leaves to Node what is not
//! there. That the answers equal Node's is checked by coc's
//! `test/conformance/rust-front-chat*.conformance.test.ts`.

use crate::common::{Front, NodeAnswer};
use base64::prelude::{Engine, BASE64_STANDARD};
use bytes::Bytes;
use coc_api::v1::{BackgroundCommand, Chat, ListChatsResponse};
use coc_api::Message;
use coc_base::service_owner::ServiceOwners;
use coc_base::store_owner::StoreOwners;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process::set_turn_deleted;
use coc_native_core::store::process_ops::{
    get_process_json, insert_process_json, register_workspace_json,
};
use coc_server::chat_database::ChatDatabase;
use coc_server::rpc::Upstream;
use coc_server::services::project_upkeep::ProjectUpkeep;
use coc_server::services::{self, Answer, Code, Codec, Registry};
use coc_server::stores::Stores;
use hyper::header::HeaderValue;
use serde_json::{json, Value};

const LIST: &str = "coc.v1.ChatService/ListMessages";
/// The workspace of chats with no project.
const GLOBAL: &str = "global-workspace-00";

/// Node's `chat-context`, its part of the asked chats: `busy` runs a command,
/// the reply of `live` is streaming.
fn chat_context(body: &str) -> String {
    let body: Value = serde_json::from_str(body).unwrap();
    let ids = body["chats"].as_array().unwrap().iter().map(|chat| chat["id"].as_str().unwrap());
    let live = (body["parts"] == "whole" && ids.clone().any(|id| id == "live"))
        .then(|| json!({ "content": "Now", "timeline": [] }).to_string());
    let command = || BackgroundCommand { id: "b".into(), ..Default::default() };
    let chat = |id: &str| Chat {
        id: id.to_owned(),
        folder_id: "folder".to_owned(),
        background_commands: (id == "busy").then(command).into_iter().collect(),
        ..Default::default()
    };
    let chats = ListChatsResponse { chats: ids.map(chat).collect(), ..Default::default() };
    let chats = BASE64_STANDARD.encode(chats.encode_to_vec());
    serde_json::json!({ "result": { "chats": chats, "running": ["busy"], "live": live } })
        .to_string()
}

/// A front that answers `ChatService`, with Node's [`chat_context`].
async fn chat_front() -> Front {
    Front::start_answering("CHAT_SERVICE", [("chat-context", NodeAnswer::reply(chat_context))])
        .await
}

async fn list(registry: &Registry, request: Value) -> Answer {
    registry.handler(LIST).unwrap()(Codec::Json, Bytes::from(request.to_string())).await
}

async fn refused(registry: &Registry, request: Value) -> Code {
    match list(registry, request).await {
        Answer::Error(error) => error.code,
        other => panic!("{other:?}"),
    }
}

async fn messages(registry: &Registry, request: Value) -> Value {
    match list(registry, request).await {
        Answer::Message(bytes) => serde_json::from_slice(&bytes).unwrap(),
        other => panic!("{other:?}"),
    }
}

/// The stores `ChatService` can't be without.
fn chat_stores() -> Stores {
    let needed = ["COC_STORE_OWNER_SQLITE", "COC_STORE_OWNER_QUEUE"];
    let owned = |key: &str| needed.contains(&key).then(|| "server".to_owned());
    Stores::for_owners(&StoreOwners::from_env(owned).unwrap())
}

fn front(stores: &Stores) -> Registry {
    let owners = [("COC_SERVICE_OWNER_CHAT_SERVICE".to_owned(), "server".to_owned())];
    let owners = ServiceOwners::from_vars(services::SERVED, owners).unwrap();
    // Nothing here asks the Node server.
    let node =
        Upstream { addr: "127.0.0.1:1".parse().unwrap(), secret: HeaderValue::from_static("s") };
    Registry::for_owners(&owners, &node, stores)
}

#[tokio::test]
async fn reads_messages_once_the_chat_database_is_open() {
    let stores = chat_stores();
    let registry = front(&stores);
    assert_eq!(refused(&registry, json!({ "chatId": "c" })).await, Code::Unavailable);

    let data = tempfile::tempdir().unwrap();
    let channel = stores.channel();
    channel.get("sqlite", "open").unwrap()(json!({ "dataDir": data.path() })).await.unwrap();
    assert_eq!(refused(&registry, json!({ "chatId": "c" })).await, Code::NotFound);

    // As Node does: another connection to the file writes the chat.
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    let time = |second: u32| format!("2026-01-01T00:00:{second:02}.000Z");
    let call = json!({
        "id": "x", "name": "Bash", "status": "completed", "startTime": time(2),
        "args": "ARGS", "result": "a.txt",
    });
    let turns = json!([
        { "role": "user", "content": "Hi", "timestamp": time(1), "turnIndex": 0, "timeline": [] },
        { "role": "assistant", "content": "Yes", "timestamp": time(4), "turnIndex": 1, "timeline": [
            { "type": "tool-complete", "timestamp": time(2), "toolCall": call },
            { "type": "content", "timestamp": time(3), "content": "Yes" },
        ] },
    ]);
    // `json!` sorts keys; the store keeps the order they came in.
    let turns = turns.to_string().replace(r#""ARGS""#, r#"{"z":1,"command":"ls"}"#);
    let mut chat = json!({
        "id": "c", "type": "chat", "promptPreview": "Hi", "fullPrompt": "Hi", "status": "completed",
        "startTime": time(0), "metadata": { "workspaceId": "w" },
    });
    insert_process_json(&node_side, &chat.to_string(), &turns).unwrap();

    let answer = messages(&registry, json!({ "chatId": "c", "workspaceId": "w" })).await;
    let shown = &answer["messages"];
    assert_eq!(shown[0]["parts"][0]["text"], "Hi");
    assert_eq!(shown[1]["createdAt"], "2026-01-01T00:00:02Z");
    assert_eq!(shown[1]["parts"][0]["toolCall"]["inputJson"], r#"{"z":1,"command":"ls"}"#);
    assert_eq!(shown[1]["parts"][1]["text"], "Yes");
    let page = messages(&registry, json!({ "chatId": "c", "pageSize": 1 })).await;
    assert_eq!(page["messages"].as_array().unwrap().len(), 2, "a page starts with the prompt");
    let full = json!({ "chatId": "queue_c", "view": "MESSAGE_VIEW_FULL" });
    let Answer::Message(full) = list(&registry, full).await else { panic!("not answered") };
    let full = String::from_utf8(full.to_vec()).unwrap();
    assert!(full.contains(r#""args":{"z":1,"command":"ls"}"#), "{full}");
    assert!(full.contains(r#""totalTurns":2"#), "{full}");

    // A deleted message leaves every client's list.
    assert_eq!(set_turn_deleted(&node_side, "c", 0, Some("2026-01-02")).unwrap(), 1);
    let left = messages(&registry, json!({ "chatId": "c" })).await;
    assert_eq!(left["messages"].as_array().unwrap().len(), 1);
    assert_eq!(left["messages"][0]["parts"][1]["text"], "Yes");

    let elsewhere = json!({ "chatId": "c", "workspaceId": "other" });
    assert_eq!(refused(&registry, elsewhere).await, Code::NotFound);
    let token = list(&registry, json!({ "chatId": "c", "pageToken": "x" })).await;
    let Answer::Error(refusal) = token else { panic!("{token:?}") };
    assert_eq!(refusal.message, "bad page_token");

    // A value that can't be read is an error, never left to Node.
    chat["id"] = json!("odd");
    chat["metadata"] = json!({ "workspaceId": "w" });
    chat["pendingAskUser"] = json!([{ "questionId": 5, "turnIndex": 1, "question": "?" }]);
    insert_process_json(&node_side, &chat.to_string(), &turns).unwrap();
    let Answer::Error(error) = list(&registry, json!({ "chatId": "odd" })).await else {
        panic!("not an error")
    };
    assert!(error.message.contains("`questionId`"), "{error:?}");
}

/// A history read with a limit answers a 1 MB tool output small, in `turn` as well as in the parts;
/// a kept tool stays whole, and one turn read without the limit gives the whole output back.
#[tokio::test]
async fn cuts_tool_output_in_turns_and_parts_when_asked() {
    let stores = chat_stores();
    let registry = front(&stores);
    let data = tempfile::tempdir().unwrap();
    stores.channel().get("sqlite", "open").unwrap()(json!({ "dataDir": data.path() }))
        .await
        .unwrap();
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    let time = |second: u32| format!("2026-01-01T00:00:{second:02}.000Z");
    let big = "line of shell output\n".repeat(50_000);
    let call = |id: &str, name: &str| {
        json!({
            "id": id, "name": name, "status": "completed", "startTime": time(2),
            "args": { "command": "cat big.log" }, "result": big,
        })
    };
    let turns = json!([
        { "role": "user", "content": "Go", "timestamp": time(1), "turnIndex": 0, "timeline": [] },
        { "role": "assistant", "content": "Done", "timestamp": time(4), "turnIndex": 1,
          "toolCalls": [call("a", "Bash"), call("b", "task_complete")], "timeline": [
            { "type": "tool-complete", "timestamp": time(2), "toolCall": call("a", "Bash") },
            { "type": "tool-complete", "timestamp": time(3), "toolCall": call("b", "task_complete") },
        ] },
    ]);
    let chat = json!({
        "id": "big", "type": "chat", "promptPreview": "Go", "fullPrompt": "Go", "status": "completed",
        "startTime": time(0), "metadata": { "workspaceId": "w" },
    });
    insert_process_json(&node_side, &chat.to_string(), &turns.to_string()).unwrap();

    let read = |extra: Value| {
        let mut request =
            json!({ "chatId": "big", "workspaceId": "w", "view": "MESSAGE_VIEW_FULL" });
        request.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        messages(&registry, request)
    };
    let cap = 16 * 1024;
    let cut = read(json!({
        "toolOutputMaxBytes": cap, "keepToolNames": ["task_complete"], "omitAttachmentData": true,
    }))
    .await;
    let reply = &cut["messages"][1];
    let results = |calls: &Value| -> Vec<usize> {
        calls.as_array().unwrap().iter().map(|c| c["result"].as_str().unwrap().len()).collect()
    };
    assert_eq!(results(&reply["turn"]["toolCalls"]), [cap, big.len()]);
    let timeline = reply["turn"]["timeline"].as_array().unwrap();
    let in_timeline: Vec<usize> =
        timeline.iter().map(|e| e["tool"]["call"]["result"].as_str().unwrap().len()).collect();
    assert_eq!(in_timeline, [cap, big.len()]);
    let parts = reply["parts"].as_array().unwrap();
    let outputs: Vec<usize> =
        parts.iter().filter_map(|p| p["toolCall"]["output"].as_str()).map(str::len).collect();
    assert_eq!(outputs, [cap, big.len()]);
    assert_eq!(reply["turn"]["toolCalls"][0]["args"]["command"], "cat big.log");

    let whole = read(json!({ "pageSize": 1, "pageToken": "2" })).await;
    // A page that starts with a reply also holds the prompt before it, as in Node; the caller picks by turn index.
    let messages = whole["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 2);
    let reply = messages.iter().find(|m| m["turn"]["turnIndex"] == 1).unwrap();
    assert_eq!(results(&reply["turn"]["toolCalls"]), [big.len(), big.len()]);
}

#[tokio::test]
async fn reads_chats_with_the_part_node_knows() {
    let data = tempfile::tempdir().unwrap();
    let front = chat_front().await;
    let get = async |id: &str| front.rpc("ChatService/GetChat", json!({ "id": id })).await;
    let list = async |request: Value| front.rpc("ChatService/ListChats", request).await;
    assert_eq!(get("idle").await["code"], "unavailable", "the database is not open yet");
    assert_eq!(list(json!({})).await["code"], "unavailable");

    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    for (second, id) in ["idle", "busy", "live"].into_iter().enumerate() {
        let chat = json!({
            "id": id, "type": "chat", "promptPreview": id, "fullPrompt": id, "status": "completed",
            "startTime": format!("2026-01-01T00:00:0{second}.000Z"),
            "metadata": { "workspaceId": "global-workspace-00" },
        });
        insert_process_json(&node_side, &chat.to_string(), "[]").unwrap();
    }
    let idle = get("idle").await;
    assert_eq!(idle["chat"]["title"], "idle");
    assert_eq!(idle["chat"]["state"], "CHAT_STATE_IDLE");
    assert_eq!(idle["chat"]["folderId"], "folder");
    let busy = get("busy").await;
    assert_eq!(busy["chat"]["state"], "CHAT_STATE_WORKING");
    assert_eq!(busy["chat"]["backgroundCommands"][0]["id"], "b");
    assert_eq!(get("live").await["chat"]["title"], "live");
    assert_eq!(get("none").await["code"], "not_found");

    let ids = |answer: &Value| -> Vec<String> {
        let chats = answer["chats"].as_array().unwrap().iter();
        chats.map(|chat| chat["id"].as_str().unwrap().to_owned()).collect()
    };
    let all = list(json!({})).await;
    assert_eq!(ids(&all), ["live", "busy", "idle"]);
    let working = json!({ "states": ["CHAT_STATE_WORKING"] });
    assert_eq!(ids(&list(working).await), ["busy"]);
    let page = list(json!({ "pageSize": 2, "pageToken": "1" })).await;
    assert_eq!(ids(&page), ["busy", "idle"]);
    let feed = list(json!({ "projectId": "p", "projectFeed": {} })).await;
    assert_eq!(feed["code"], "not_found", "{feed}");
}

#[tokio::test]
async fn reads_whole_records_and_the_lists_the_dashboard_shows() {
    let data = tempfile::tempdir().unwrap();
    let front = chat_front().await;
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    let ralph =
        |phase: &str| json!({ "workspaceId": "ws", "ralph": { "sessionId": "s", "phase": phase } });
    for (second, (id, over)) in [
        ("parent", json!({ "result": "Done", "groupMetadata": { "type": "g" } })),
        ("child", json!({ "parentProcessId": "parent", "pinnedAt": "2026-01-02T00:00:00.000Z" })),
        ("working", json!({ "metadata": ralph("executing") })),
        ("interview", json!({ "metadata": ralph("grilling") })),
        ("live", json!({ "status": "running" })),
    ]
    .into_iter()
    .enumerate()
    {
        let mut chat = json!({
            "id": id, "type": "chat", "promptPreview": id, "fullPrompt": format!("All of {id}"),
            "status": "completed", "startTime": format!("2026-01-01T00:00:0{second}.000Z"),
            "endTime": "2026-01-01T00:01:00.000Z", "metadata": { "workspaceId": "ws" },
        });
        for (key, value) in over.as_object().unwrap() {
            chat[key] = value.clone();
        }
        insert_process_json(&node_side, &chat.to_string(), "[]").unwrap();
    }
    let get = async |request: Value| front.rpc("ChatService/GetChat", request).await;
    let list = async |request: Value| front.rpc("ChatService/ListChats", request).await;

    let full = get(json!({ "id": "queue_parent", "view": "CHAT_VIEW_FULL" })).await;
    let detail = &full["chat"]["detail"];
    assert_eq!(full["chat"]["id"], "parent");
    assert_eq!(full["chat"]["folderId"], "folder");
    assert_eq!(detail["fullPrompt"], "All of parent");
    assert_eq!(detail["result"], "Done");
    assert_eq!(detail["extra"]["groupMetadata"]["type"], "g");
    // A chat without turns shows its prompt, though a page of turns was asked for.
    let page = json!({ "id": "parent", "view": "CHAT_VIEW_FULL", "turnsLimit": 5 });
    assert_eq!(get(page).await["chat"]["detail"]["fullPrompt"], "All of parent");
    let record = json!({ "id": "parent", "view": "CHAT_VIEW_RECORD", "includeChildren": true });
    let record = get(record).await;
    assert_eq!(record["chat"]["detail"].get("fullPrompt"), None);
    assert_eq!(record["children"][0]["id"], "child");
    let live = get(json!({ "id": "live", "view": "CHAT_VIEW_RECORD" })).await;
    assert_eq!(live["chat"]["state"], "CHAT_STATE_WORKING", "a record has no text to miss");
    let interview = get(json!({ "id": "interview", "view": "CHAT_VIEW_RECORD" })).await;
    assert_eq!(interview["chat"]["id"], "interview");
    let preview = json!({ "id": "parent", "jobPreview": true, "workspaceId": "ws" });
    let preview = get(preview).await["chat"]["detail"]["jobPreview"].take();
    assert_eq!((&preview["excerpt"], &preview["source"]), (&json!("Done"), &json!("result")));
    for elsewhere in [
        json!({ "id": "parent", "workspaceId": "other" }),
        json!({ "id": "none", "view": "CHAT_VIEW_FULL", "turnsLimit": 5 }),
    ] {
        assert_eq!(get(elsewhere).await["code"], "not_found");
    }

    let ids = |answer: &Value| -> Vec<String> {
        let chats = answer["chats"].as_array().unwrap().iter();
        chats.map(|chat| chat["id"].as_str().unwrap().to_owned()).collect()
    };
    let repo = list(json!({ "repoId": "ws", "includeDetail": true, "pageSize": 4 })).await;
    assert_eq!(ids(&repo), ["live", "interview", "working", "child"]);
    assert_eq!(repo["nextPageToken"], "4");
    assert_eq!(repo["chats"][2]["detail"]["ralph"]["phase"], "executing");
    let pinned = list(json!({ "repoId": "ws", "pinnedOnly": true })).await;
    assert_eq!(ids(&pinned), ["child"]);
    let index = json!({ "allWorkspaces": true, "statusIn": ["running", "odd"] });
    let index = list(index).await;
    assert_eq!((ids(&index), &index["total"]), (vec!["live".to_owned()], &json!(1)));
}

#[tokio::test]
async fn changes_a_chat_and_tells_node() {
    let data = tempfile::tempdir().unwrap();
    let front = chat_front().await;
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    for id in ["idle", "live"] {
        let chat = json!({
            "id": id, "type": "chat", "promptPreview": id, "fullPrompt": id, "status": "completed",
            "startTime": "2026-01-01T00:00:00.000Z", "metadata": { "workspaceId": "ws" },
        });
        let turn = json!([{
            "role": "user", "content": "Hi", "timestamp": "2026-01-01T00:00:00.000Z",
            "turnIndex": 0, "timeline": [],
        }]);
        insert_process_json(&node_side, &chat.to_string(), &turn.to_string()).unwrap();
    }
    let events = |front: &Front| -> Vec<(String, Value)> {
        let got = front.node_got().into_iter();
        got.filter_map(|(path, body)| {
            let name = path.strip_prefix("/__coc_internal/v1/event/")?.to_owned();
            Some((name, serde_json::from_str(&body).unwrap()))
        })
        .collect()
    };
    let update = async |id: &str, mask: &str, fields: Value| {
        let mut chat = fields;
        chat["id"] = json!(id);
        front.rpc("ChatService/UpdateChat", json!({ "chat": chat, "updateMask": mask })).await
    };

    let named = update("idle", "title,pinned", json!({ "title": " New ", "pinned": true })).await;
    assert_eq!((&named["chat"]["title"], &named["chat"]["pinned"]), (&json!("New"), &json!(true)));
    let renamed = json!({ "chatId": "idle", "change": "renamed" });
    assert_eq!(events(&front), [("chat-changed".to_owned(), renamed)]);
    update("idle", "pinned", json!({})).await;
    let listed = ("chat-list-changed".to_owned(), json!({}));
    assert_eq!(events(&front), [listed], "the lists show the pin");

    // One transaction: the title of a refused change is not kept.
    let refused = json!({ "title": "Other", "folderId": "none" });
    assert_eq!(update("idle", "title,folderId", refused).await["code"], "not_found");
    let chat = front.rpc("ChatService/GetChat", json!({ "id": "idle" })).await;
    assert_eq!(chat["chat"]["title"], "New");
    assert_eq!(events(&front), []);

    // Also while the chat's reply streams in Node.
    let live = update("live", "title", json!({ "title": "Live" })).await;
    assert_eq!(live["chat"]["title"], "Live");
    let renamed = json!({ "chatId": "live", "change": "renamed" });
    assert_eq!(events(&front), [("chat-changed".to_owned(), renamed)]);

    // Node makes this change, and this one has no answer: nothing may be written here.
    let failed = update("idle", "title,metadata", json!({ "title": "x" })).await;
    assert_eq!(failed["code"], "internal", "{failed}");
    let written = node_side.prepare("SELECT id FROM processes WHERE custom_title = 'x'");
    assert!(written.get(&Default::default()).unwrap().is_none());

    let message = json!({ "chatId": "idle", "id": "t0", "pinned": true });
    let request = json!({ "message": message, "updateMask": "pinned" });
    let marked = front.rpc("ChatService/UpdateMessage", request).await;
    assert_eq!(marked["message"]["pinned"], true);
    let [(name, body)] = &events(&front)[..] else { panic!("one event") };
    assert_eq!((name.as_str(), &body["mark"]), ("message-marked", &json!("pinned")));
}

#[tokio::test]
async fn lists_the_commands_of_a_chats_repo() {
    let data = tempfile::tempdir().unwrap();
    let root = data.path().to_str().unwrap().to_owned();
    let skill = |path: &str| {
        let dir = data.path().join(path);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("SKILL.md"), format!("---\ndescription: In {path}\n---\n"))
            .unwrap();
    };
    ["skills/zeta", "skills/model", "skills/off"].into_iter().for_each(skill);
    ["Beta", "alpha", "off"].iter().for_each(|name| skill(&format!("r/.github/skills/{name}")));
    let context = move |body: &str| {
        let body: Value = serde_json::from_str(body).unwrap();
        let repo = json!({
            "id": "r", "rootPath": format!("{root}/r"), "disabledSkills": ["off", "gone"],
            "configured": [], "extraFolders": [], "enDevVisible": false, "members": [],
            "projectSkillsOff": [], "workspaces": [],
        });
        let context = json!({
            "dataDir": root, "cwd": root, "home": root, "bundledDir": format!("{root}/none"),
            "configFile": format!("{root}/config.yaml"), "pluginsEnabled": true,
            "globalExtraFolders": [], "autoDetectDefaultFolders": false,
            "repo": if body["repoId"] == "r" { repo } else { Value::Null },
        });
        json!({ "result": context }).to_string()
    };
    let front =
        Front::start_answering("CHAT_SERVICE", [("skill-context", NodeAnswer::reply(context))])
            .await;
    let list = async |request: Value| front.rpc("ChatService/ListCommands", request).await;
    let names = |answer: &Value| -> Vec<String> {
        let commands = answer["commands"].as_array().unwrap().iter();
        commands.map(|command| command["name"].as_str().unwrap().to_owned()).collect()
    };
    let early = list(json!({ "chatId": "c" })).await;
    assert_eq!(early["code"], "unavailable", "the database is not open yet");

    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    for (id, workspace) in [("c", "r"), ("thread", "group-1"), ("free", "global-workspace-00")] {
        let chat = json!({
            "id": id, "type": "chat", "promptPreview": id, "fullPrompt": id, "status": "completed",
            "startTime": "2026-01-01T00:00:00.000Z", "metadata": { "workspaceId": workspace },
        });
        insert_process_json(&node_side, &chat.to_string(), "[]").unwrap();
    }
    let of_chat = list(json!({ "chatId": "c", "repoId": "other" })).await;
    assert_eq!(names(&of_chat), ["compact", "model", "alpha", "Beta", "zeta"]);
    assert_eq!(of_chat["commands"][0]["argsHint"], "[instructions]");
    let alpha = json!({
        "name": "alpha", "description": "In r/.github/skills/alpha", "kind": "COMMAND_KIND_SKILL",
    });
    assert_eq!(of_chat["commands"][2], alpha);
    assert_eq!(list(json!({ "repoId": "r" })).await, of_chat);
    for elsewhere in [json!({}), json!({ "chatId": "thread" }), json!({ "chatId": "free" })] {
        assert_eq!(names(&list(elsewhere).await), ["compact", "model", "off", "zeta"]);
    }
    for (request, message) in [
        (json!({ "repoId": "other" }), "repo other not found"),
        (json!({ "chatId": "none" }), "chat none not found"),
    ] {
        let refused = list(request).await;
        assert_eq!((&refused["code"], &refused["message"]), (&json!("not_found"), &json!(message)));
    }
}

/// Another CoC server may search the chats here (`peer_rpc::METHODS`), because
/// it may already list and read them: a search finds no more than those do.
#[tokio::test]
async fn a_search_finds_only_what_can_be_listed_and_read() {
    let front = chat_front().await;
    let data = tempfile::tempdir().unwrap();
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let database = Database::open(data.path().join("processes.db"), false).unwrap();
    let at = "2026-01-01T00:00:00.000Z";
    let turn = |index: u32, role: &str, more: Value| {
        let mut turn = json!({
            "role": role, "content": format!("zebra {index}"), "timestamp": at,
            "turnIndex": index, "timeline": [],
        });
        turn.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        turn
    };
    for (id, kind, workspace, archived) in [
        ("open", "chat", "w", false),
        ("other", "chat", "group-p", false),
        ("job", "ralph", "w", false),
        ("nowhere", "chat", "", false),
        ("archived", "chat", "w", true),
    ] {
        let chat = json!({
            "id": id, "type": kind, "promptPreview": "zebra", "fullPrompt": "zebra",
            "status": "completed", "startTime": at, "archived": archived,
            "metadata": { "type": kind, "workspaceId": workspace },
        });
        let turns = json!([
            turn(0, "user", json!({})),
            turn(1, "assistant", json!({})),
            turn(2, "user", json!({})),
            turn(3, "assistant", json!({ "interrupted": true })),
        ]);
        insert_process_json(&database, &chat.to_string(), &turns.to_string()).unwrap();
        set_turn_deleted(&database, id, 2, Some(at)).unwrap();
    }
    let ask = async |method: &str, request: Value| {
        front.rpc(&format!("ChatService/{method}"), request).await
    };

    let search = json!({ "query": "zebra", "messagesOnly": true, "limit": 100 });
    let found = ask("SearchChats", search).await;
    let prefix = ask("SearchChats", json!({ "query": "zebr", "messagesOnly": true })).await;
    assert_eq!(prefix["total"], 8);
    assert!(prefix["results"][0]["rawSnippet"].as_str().unwrap().contains("<mark>zebra</mark>"));
    let whole = ask("SearchChats", json!({ "query": "zebr ", "messagesOnly": true })).await;
    assert_eq!(whole.get("total"), None);
    let listed = ask("ListChats", json!({ "allWorkspaces": true, "pageSize": 100 })).await;
    let listed: Vec<&Value> =
        listed["chats"].as_array().unwrap().iter().map(|chat| &chat["id"]).collect();
    let found = found["results"].as_array().unwrap();
    assert_eq!(found.len(), 4 * 2, "no archived chat, deleted message or interrupted reply");
    for hit in found {
        let id = &hit["chat"]["id"];
        assert!(listed.contains(&id), "{id} is found and not listed");
        let read = ask("ListMessages", json!({ "chatId": id, "pageSize": 100 })).await;
        let readable = read["messages"].as_array().unwrap().iter();
        let readable: Vec<&Value> = readable.map(|message| &message["id"]).collect();
        let message = &hit["messageId"];
        assert!(readable.contains(&message), "{id} {message} is found, only {readable:?} is read");
    }
}

/// One result a chat, in every workspace: chats whose title has the words
/// first, newest first, whatever their age, then chats whose messages have
/// them. Titles are matched in SQL, with `%` and `_` as typed.
#[tokio::test]
async fn a_search_finds_old_chats_by_title_in_repos_projects_and_outside_any() {
    let front = chat_front().await;
    let data = tempfile::tempdir().unwrap();
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let database = Database::open(data.path().join("processes.db"), false).unwrap();
    for (id, workspace, title, active, archived, reply) in [
        ("repo-old", "repo-1", "Quarterly ledger cleanup", "2024-01-05", false, "nothing here"),
        ("project-old", "group-p", "Ledger of the project", "2024-01-04", false, "nothing here"),
        ("global-old", "global-workspace-00", "The LEDGER outside", "2024-01-03", false, "nothing"),
        ("both", "repo-1", "ledger in both", "2024-01-02", false, "the ledger again"),
        ("message-only", "repo-2", "Other words", "2026-01-01", false, "the ledger is here"),
        ("archived", "repo-1", "ledger archived", "2026-01-02", true, "the ledger"),
        ("percent", "repo-2", "Sale 100% off_now", "2024-01-01", false, "nothing"),
        ("decoy", "repo-2", "Sale 100 X offXnow", "2026-01-03", false, "nothing"),
    ] {
        let at = format!("{active}T00:00:00.000Z");
        let chat = json!({
            "id": id, "type": "chat", "title": title, "promptPreview": "start",
            "fullPrompt": "start", "status": "completed", "startTime": "2023-01-01T00:00:00.000Z",
            "lastEventAt": at, "archived": archived,
            "metadata": { "type": "chat", "workspaceId": workspace },
        });
        let turn = |index: u32, role: &str, content: &str| {
            json!({
                "role": role, "content": content, "timestamp": at, "turnIndex": index,
                "timeline": [],
            })
        };
        let turns = json!([turn(0, "user", "start"), turn(1, "assistant", reply)]);
        insert_process_json(&database, &chat.to_string(), &turns.to_string()).unwrap();
    }
    let search = async |query: &str, project: &str| {
        let request = json!({ "query": query, "projectId": project });
        let found = front.rpc("ChatService/SearchChats", request).await;
        let found = found["results"].as_array().cloned().unwrap_or_default();
        let found = found.into_iter().map(|hit| {
            let field = |key: &str| hit[key].as_str().unwrap_or_default().to_owned();
            (
                hit["chat"]["id"].as_str().unwrap().to_owned(),
                field("messageId"),
                field("rawSnippet"),
            )
        });
        found.collect::<Vec<_>>()
    };
    let ids = |found: &[(String, String, String)]| {
        found.iter().map(|(id, ..)| id.clone()).collect::<Vec<_>>()
    };

    let found = search("ledger", "").await;
    assert_eq!(
        ids(&found),
        ["repo-old", "project-old", "global-old", "both", "message-only"],
        "titles first, one row a chat, no archived chat"
    );
    assert!(found[..4].iter().all(|(_, message, _)| message.is_empty()), "{found:?}");
    let (_, message, snippet) = &found[4];
    assert_eq!(message, "t1");
    assert!(snippet.contains("<mark>ledger</mark>"), "{snippet}");

    assert_eq!(ids(&search("ledger", "repo-1").await), ["repo-old", "both"]);
    assert_eq!(ids(&search("ledger", "group-p").await), ["project-old"]);
    assert_eq!(ids(&search("LEDGER OUT", "global-workspace-00").await), ["global-old"]);

    assert_eq!(ids(&search("100% off_now", "").await), ["percent"]);
    assert_eq!(ids(&search("%", "").await), ["percent"]);
    assert_eq!(ids(&search("_", "").await), ["percent"]);
    assert!(search("archived", "").await.is_empty());
}

/// A chat as Node stores it, started `second` seconds into 2026; `over`
/// replaces its fields.
fn store_chat(database: &Database, id: &str, workspace: &str, second: u32, over: Value) {
    let mut chat = json!({
        "id": id, "type": "chat", "promptPreview": id, "fullPrompt": id, "status": "completed",
        "startTime": format!("2026-01-01T00:00:{second:02}.000Z"),
        "metadata": { "workspaceId": workspace },
    });
    for (key, value) in over.as_object().unwrap() {
        chat[key] = value.clone();
    }
    insert_process_json(database, &chat.to_string(), "[]").unwrap();
}

/// A project's file, which stays when the project is deleted.
fn project_file(data: &std::path::Path, id: &str, file: Value) {
    let folder = data.join("repos").join(id);
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("group.json"), file.to_string()).unwrap();
}

/// Registers a repo, or a project (`virtual`), as Node does.
fn register(data: &std::path::Path, database: &Database, id: &str, is_virtual: bool) {
    let root = data.join(id);
    std::fs::create_dir_all(&root).unwrap();
    let workspace = json!({ "id": id, "name": id, "rootPath": root, "virtual": is_virtual });
    register_workspace_json(database, &workspace.to_string()).unwrap();
}

fn listed(answer: &Value) -> Vec<String> {
    let chats = answer["chats"].as_array().unwrap_or_else(|| panic!("{answer}")).iter();
    chats.map(|chat| chat["id"].as_str().unwrap().to_owned()).collect()
}

fn stored_workspace(database: &Database, id: &str) -> Value {
    let chat: Value =
        serde_json::from_str(&get_process_json(database, id).unwrap().unwrap()).unwrap();
    chat["metadata"]["workspaceId"].clone()
}

/// `DeleteProject` keeps the project's chats where they are. Its own chats,
/// running and waiting ones too, are then listed as chats with no project,
/// in every list of those, and can be opened there. Those of its only repo go
/// back to the repo once they are idle; until then they are chats with no
/// project too.
#[tokio::test]
async fn a_deleted_projects_chats_are_listed_as_chats_with_no_project() {
    let data = tempfile::tempdir().unwrap();
    let front = chat_front().await;
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let projects = Front::start("PROJECT_SERVICE").await;
    projects.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    register(data.path(), &node_side, "ws", false);
    project_file(data.path(), "group-a", json!({ "name": "A", "members": ["ws"] }));
    register(data.path(), &node_side, "group-a", true);
    let next = json!([{ "id": "m1", "content": "Next", "createdAt": "2026-01-01T00:01:00.000Z" }]);
    let of_repo = json!({ "workspaceId": "group-a", "migratedFromWorkspaceId": "ws" });
    store_chat(&node_side, "outside", GLOBAL, 0, json!({}));
    store_chat(&node_side, "own-idle", "group-a", 1, json!({}));
    store_chat(
        &node_side,
        "own-working",
        "group-a",
        2,
        json!({ "status": "running", "pendingMessages": next }),
    );
    store_chat(&node_side, "own-queued", "group-a", 3, json!({ "status": "queued" }));
    store_chat(&node_side, "repo-idle", "group-a", 4, json!({ "metadata": of_repo.clone() }));
    store_chat(
        &node_side,
        "repo-working",
        "group-a",
        5,
        json!({ "status": "running", "metadata": of_repo }),
    );
    let list = async |request: Value| front.rpc("ChatService/ListChats", request).await;
    let get = async |request: Value| front.rpc("ChatService/GetChat", request).await;
    let index = json!({ "allWorkspaces": true, "workspaceId": GLOBAL });
    let project = ["repo-working", "repo-idle", "own-queued", "own-working", "own-idle"];
    let working = json!({ "id": "own-working", "view": "CHAT_VIEW_FULL", "workspaceId": GLOBAL });

    assert_eq!(listed(&list(json!({})).await), ["outside"]);
    assert_eq!(listed(&list(json!({ "projectId": "group-a" })).await), project);
    assert_eq!(listed(&list(index.clone()).await), ["outside"]);
    assert_eq!(get(working.clone()).await["code"], "not_found", "it is the project's");

    let deleted = projects.rpc("ProjectService/DeleteProject", json!({ "id": "group-a" })).await;
    assert_eq!(deleted, json!({}));
    let no_project = [&project[..], &["outside"]].concat();
    let shown = list(json!({})).await;
    assert_eq!(listed(&shown), no_project);
    for chat in shown["chats"].as_array().unwrap() {
        assert_eq!(chat["kind"], "CHAT_KIND_CHAT", "{chat}");
        assert_eq!((chat.get("projectId"), chat.get("parentChatId")), (None, None), "{chat}");
    }
    assert_eq!(shown["chats"][2]["state"], "CHAT_STATE_WORKING", "a waiting chat still waits");
    assert_eq!(shown["chats"][3]["state"], "CHAT_STATE_WORKING");
    assert_eq!(listed(&list(json!({ "allProjects": true })).await), no_project);
    assert_eq!(listed(&list(json!({ "includeDone": true })).await), no_project);
    let working_only = json!({ "states": ["CHAT_STATE_WORKING"] });
    assert_eq!(listed(&list(working_only).await), ["repo-working", "own-queued", "own-working"]);
    // The sidebar's recents read the index of chats with no project.
    let recents = list(index.clone()).await;
    let mut found = listed(&recents);
    found.sort();
    let mut expected: Vec<String> = no_project.iter().map(|id| (*id).to_owned()).collect();
    expected.sort();
    assert_eq!((found, &recents["total"]), (expected, &json!(6)));
    // Opened from there, it is found, with its waiting message.
    let opened = get(working).await;
    assert_eq!(opened["chat"]["state"], "CHAT_STATE_WORKING", "{opened}");
    assert_eq!(opened["chat"]["queued"][0]["text"], "Next");
    assert_eq!(opened["chat"].get("projectId"), None);
    let messages = json!({ "chatId": "own-idle", "workspaceId": GLOBAL });
    let messages = front.rpc("ChatService/ListMessages", messages).await;
    assert_eq!(messages.get("code"), None, "{messages}");
    let elsewhere = json!({ "id": "outside", "view": "CHAT_VIEW_FULL", "workspaceId": "group-a" });
    assert_eq!(get(elsewhere).await["code"], "not_found");
    // Nothing stored changed.
    assert_eq!(stored_workspace(&node_side, "own-working"), "group-a");

    // Chats of the repo go back to it once idle.
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let upkeep = ProjectUpkeep::new(chats);
    assert_eq!(upkeep.reconcile_chats().await.ok(), Some((0, 1)));
    assert_eq!(listed(&list(json!({ "repoId": "ws" })).await), ["repo-idle"]);
    let rest = ["repo-working", "own-queued", "own-working", "own-idle", "outside"];
    assert_eq!(listed(&list(json!({})).await), rest);
    node_side.exec("UPDATE processes SET status = 'completed' WHERE id = 'repo-working'").unwrap();
    assert_eq!(upkeep.reconcile_chats().await.ok(), Some((0, 1)));
    assert_eq!(listed(&list(json!({ "repoId": "ws" })).await), ["repo-working", "repo-idle"]);
    assert_eq!(
        listed(&list(json!({})).await),
        ["own-queued", "own-working", "own-idle", "outside"]
    );
    assert_eq!(stored_workspace(&node_side, "repo-working"), "ws");
}

/// A project deleted before its chats were listed this way: its stored chats
/// are not changed, and every list of chats with no project shows them.
#[tokio::test]
async fn chats_of_a_project_deleted_earlier_are_chats_with_no_project() {
    let data = tempfile::tempdir().unwrap();
    let front = chat_front().await;
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let node_side = Database::open(data.path().join("processes.db"), false).unwrap();
    // Its folder and file stay; only the registration went.
    project_file(
        data.path(),
        "group-old",
        json!({ "name": "Old", "orchestratorProcessId": "old-main" }),
    );
    project_file(data.path(), "group-kept", json!({ "name": "Kept" }));
    register(data.path(), &node_side, "group-kept", true);
    store_chat(&node_side, "outside", GLOBAL, 0, json!({}));
    store_chat(&node_side, "old-main", "group-old", 1, json!({}));
    store_chat(&node_side, "old-thread", "group-old", 2, json!({ "parentProcessId": "old-main" }));
    store_chat(&node_side, "kept-thread", "group-kept", 3, json!({}));
    let list = async |request: Value| front.rpc("ChatService/ListChats", request).await;

    let shown = list(json!({})).await;
    assert_eq!(listed(&shown), ["old-thread", "old-main", "outside"]);
    for chat in shown["chats"].as_array().unwrap() {
        assert_eq!(chat["kind"], "CHAT_KIND_CHAT", "{chat}");
        assert_eq!((chat.get("projectId"), chat.get("parentChatId")), (None, None), "{chat}");
    }
    assert_eq!(shown["chats"][1]["title"], "old-main", "not the project chat of a project");
    let all = list(json!({ "allProjects": true })).await;
    assert_eq!(listed(&all), ["kept-thread", "old-thread", "old-main", "outside"]);
    assert_eq!(all["chats"][0]["projectId"], "group-kept");
    assert_eq!(listed(&list(json!({ "projectId": "group-kept" })).await), ["kept-thread"]);
    let recents = list(json!({ "allWorkspaces": true, "workspaceId": GLOBAL })).await;
    assert_eq!(recents["total"], 3, "{recents}");
    let get = json!({ "id": "old-thread", "view": "CHAT_VIEW_RECORD", "workspaceId": GLOBAL });
    let opened = front.rpc("ChatService/GetChat", get).await;
    assert_eq!(opened["chat"]["kind"], "CHAT_KIND_CHAT", "{opened}");
    for id in ["old-main", "old-thread"] {
        assert_eq!(stored_workspace(&node_side, id), "group-old");
    }
}
