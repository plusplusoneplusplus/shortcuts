//! Comments served by the front: the `comments` store over the internal
//! channel, and `CommentService` calls through the proxy with a fake
//! Node server that records the events it gets. The answers' bytes are
//! compared with Node's in coc's `rust-front-comments.conformance.test.ts`.

mod common;

use base64::Engine;
use serde_json::{json, Value};

use common::{Front, NodeAnswer};

fn draft(comment: &str) -> Value {
    json!({
        "comment": comment,
        "selection": {
            "kind": "area",
            "rect": { "x": 1, "y": 2, "width": 3, "height": 4 },
            "page": {
                "url": "http://localhost:3000/",
                "title": "T",
                "viewport": { "width": 8, "height": 6, "devicePixelRatio": 1 },
            },
        },
    })
}

fn target() -> Value {
    json!({ "repoId": "ws", "kind": "page", "key": "chat" })
}

#[tokio::test]
async fn node_uses_the_store_over_the_internal_channel() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().to_str().unwrap();
    let front = Front::start("COMMENT_SERVICE").await;
    assert_eq!(
        front.store("comments/open", json!({ "dataDir": data_dir })).await,
        json!({ "result": null })
    );
    let other = front.store("comments/open", json!({ "dataDir": "/elsewhere" })).await;
    assert_eq!(other["error"]["code"], "invalid_argument");

    let args = json!({ "ws": "ws", "chat": "chat", "id": "a", "now": "n", "body": draft("hi") });
    let call = |args: &Value| json!({ "dataDir": data_dir, "args": args.to_string() });
    let created = front.store("comments/create", call(&args)).await;
    // JSON text, in the record's own key order.
    let text = created["result"].as_str().unwrap();
    assert!(text.starts_with(r#"{"comment":{"id":"a","number":1,"comment":"hi","#), "{text}");
    let listed = front.store("comments/list", call(&json!({ "ws": "ws", "chat": "chat" }))).await;
    assert!(listed["result"].as_str().unwrap().starts_with(r#"[{"id":"a","number":1,"#));
    assert!(dir.path().join("repos/ws/page-comments/chat.json").exists());

    for body in
        [json!({}), json!({ "dataDir": data_dir }), json!({ "dataDir": data_dir, "args": "{" })]
    {
        assert_eq!(front.store("comments/list", body).await["error"]["code"], "invalid_argument");
    }
    assert_eq!(front.store("comments/list", call(&json!({}))).await["error"]["code"], "internal");
    assert!(front.node_got().is_empty());
}

#[tokio::test]
async fn page_comments_are_answered_here_once_the_store_is_open() {
    let front = Front::start("COMMENT_SERVICE").await;
    let list = json!({ "target": target() });
    // Until Node says where the store is, Node answers.
    assert_eq!(front.rpc("CommentService/ListComments", list.clone()).await, "node");
    front.node_got();

    let dir = tempfile::tempdir().unwrap();
    front.store("comments/open", json!({ "dataDir": dir.path().to_str().unwrap() })).await;
    assert_eq!(front.rpc("CommentService/ListComments", list.clone()).await, json!({}));

    let created = front
        .rpc("CommentService/CreateComment", json!({ "target": target(), "data": draft("hi") }))
        .await;
    let id = created["comment"]["id"].as_str().unwrap().to_owned();
    let changed = (
        "/__coc_internal/v1/event/page-comments-changed".to_owned(),
        r#"{"processId":"chat","workspaceId":"ws"}"#.to_owned(),
    );
    assert_eq!(front.node_got(), vec![changed.clone()]);

    let reply = json!({ "parentId": id, "data": { "text": "and?", "author": "You" } });
    let replied = front.rpc("CommentService/CreateComment", reply).await;
    assert_eq!(replied["comment"]["text"], "and?");
    assert_eq!(replied["parent"]["replies"][0], replied["comment"]);
    let reply_id = replied["comment"]["id"].as_str().unwrap();
    assert_eq!(
        front.rpc("CommentService/DeleteComment", json!({ "id": reply_id })).await,
        json!({})
    );

    let update =
        json!({ "comment": { "id": id, "data": { "comment": "ho" } }, "updateMask": "data" });
    assert_eq!(
        front.rpc("CommentService/UpdateComment", update).await["comment"]["data"]["comment"],
        "ho"
    );
    let got = front.rpc("CommentService/GetComment", json!({ "id": id })).await;
    assert_eq!(got["comment"]["data"]["comment"], "ho");
    assert_eq!(front.node_got(), vec![changed.clone(); 3]);

    assert_eq!(front.rpc("CommentService/DeleteComment", json!({ "id": id })).await, json!({}));
    assert_eq!(front.node_got(), [changed]);
    // A refused change is not one.
    let gone = front.rpc("CommentService/DeleteComment", json!({ "id": id })).await;
    assert_eq!(gone, json!({ "code": "not_found", "message": "Comment not found" }));
    assert!(front.node_got().is_empty());
}

#[tokio::test]
async fn task_and_diff_comments_are_answered_here_once_the_database_is_open() {
    let front = Front::start("COMMENT_SERVICE").await;
    let file = json!({ "repoId": "ws", "kind": "file", "key": "a.md" });
    let diff = json!({ "repoId": "ws", "kind": "diff" });
    for target in [&file, &diff] {
        let list = json!({ "target": target });
        assert_eq!(front.rpc("CommentService/ListComments", list).await, "node");
    }
    let data = tempfile::tempdir().unwrap();
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    front.node_got();

    let create = async |target: &Value, data: Value| {
        let created =
            front.rpc("CommentService/CreateComment", json!({ "target": target, "data": data }));
        created.await["comment"].clone()
    };
    let place = json!({ "startLine": 1, "startColumn": 1, "endLine": 1, "endColumn": 2 });
    let made = create(
        &file,
        json!({ "filePath": "a.md", "selection": place, "selectedText": "x", "comment": "hi" }),
    )
    .await;
    assert_eq!(made["data"]["comment"], "hi", "{made}");
    let counts = json!({ "target": file, "view": "COMMENT_VIEW_COUNTS" });
    let counts = front.rpc("CommentService/ListComments", counts).await;
    assert_eq!(counts, json!({ "counts": { "a.md": "1" } }));
    assert!(front.node_got().is_empty(), "no page follows task comments");

    let context =
        json!({ "repositoryId": "r", "filePath": "a.ts", "oldRef": "main", "newRef": "abc" });
    let made = create(
        &diff,
        json!({ "context": context, "selection": {}, "selectedText": "x", "comment": "hi" }),
    )
    .await;
    let (id, key) = (&made["id"], &made["target"]["key"]);
    let comment_id = |id: &Value| {
        let id = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(id.as_str().unwrap());
        serde_json::from_slice::<Value>(&id.unwrap()).unwrap()[4].clone()
    };
    let changed = |action: &str| {
        let body = json!({ "action": action, "commentId": comment_id(id), "storageKey": key, "workspaceId": "ws" });
        vec![("/__coc_internal/v1/event/diff-comment-changed".to_owned(), body.to_string())]
    };
    assert_eq!(front.node_got(), changed("added"));
    let reply = json!({ "parentId": id, "data": { "text": "and?" } });
    front.rpc("CommentService/CreateComment", reply).await;
    assert_eq!(front.node_got(), changed("updated"));
    front.rpc("CommentService/DeleteComment", json!({ "id": id })).await;
    assert_eq!(front.node_got(), changed("deleted"));
}

#[tokio::test]
async fn note_comments_need_the_workspace_node_knows() {
    let dir = tempfile::tempdir().unwrap();
    let front = Front::start("COMMENT_SERVICE").await;
    let list = json!({ "target": { "repoId": "ws", "kind": "note", "key": "a.md" } });
    assert_eq!(front.rpc("CommentService/ListComments", list.clone()).await, "node");
    front.store("comments/open", json!({ "dataDir": dir.path().to_str().unwrap() })).await;
    front.set_node_down(true);
    let answer = front.rpc("CommentService/ListComments", list).await;
    assert_eq!(
        answer,
        json!({ "code": "unavailable", "message": "the CoC server is not reachable" })
    );
    // Artifacts are read here alone.
    let list = json!({ "target": { "repoId": "ws", "kind": "artifact", "key": "a" } });
    let answer = front.rpc("CommentService/ListComments", list).await;
    assert_eq!(answer, json!({ "code": "not_found", "message": "Artifact not found" }));
}

#[tokio::test]
async fn what_node_owns_still_reaches_node() {
    let dir = tempfile::tempdir().unwrap();
    let front = Front::start("COMMENT_SERVICE").await;
    front.store("comments/open", json!({ "dataDir": dir.path().to_str().unwrap() })).await;
    let id =
        |parts: Value| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(parts.to_string());
    let page = id(json!(["ws", "page", "chat", {}, "a"]));
    let other = id(json!(["ws", "other", "a.md", {}, "a"]));
    let odd = id(json!(["ws", "page", "chat", { "root": "x" }, "a"]));
    let cases = [
        ("ListComments", json!({ "target": { "repoId": "ws", "kind": "other", "key": "a.md" } })),
        (
            "ListComments",
            json!({ "target": { "repoId": "ws", "kind": "page", "key": "c", "params": { "a": "b" } } }),
        ),
        ("GetComment", json!({ "id": other })),
        ("GetComment", json!({ "id": odd })),
        ("GetComment", json!({ "id": "not an id" })),
        ("DeleteComment", json!({ "id": other })),
        ("UpdateComment", json!({ "comment": { "id": other }, "updateMask": "data" })),
        ("CreateComment", json!({ "parentId": other, "data": { "text": "x" } })),
        ("CreateComment", json!({ "parentId": other, "askAi": true })),
        ("ResolveComments", json!({ "target": { "repoId": "ws", "kind": "other" } })),
    ];
    for (method, body) in cases {
        assert_eq!(front.rpc(method, body.clone()).await, "node", "{method} {body}");
        assert_eq!(front.node_got()[0].1, body.to_string());
    }

    // A record Node reads in its own way is left alone, and to Node.
    let file = dir.path().join("repos/ws/page-comments/chat.json");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    let stored = r#"[{"id":"a","createdAt":"yesterday"}]"#;
    std::fs::write(&file, stored).unwrap();
    assert_eq!(front.rpc("CommentService/GetComment", json!({ "id": page })).await, "node");
    assert_eq!(
        front
            .rpc(
                "CommentService/CreateComment",
                json!({ "parentId": page, "data": { "text": "x" } })
            )
            .await,
        "node"
    );
    assert_eq!(std::fs::read_to_string(&file).unwrap(), stored);
}

#[tokio::test]
async fn a_damaged_comments_file_is_an_error_here_never_left_to_node() {
    let dir = tempfile::tempdir().unwrap();
    let front = Front::start("COMMENT_SERVICE").await;
    front.store("comments/open", json!({ "dataDir": dir.path().to_str().unwrap() })).await;
    let file = dir.path().join("repos/ws/page-comments/chat.json");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, "{ not json").unwrap();
    let id = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(json!(["ws", "page", "chat", {}, "a"]).to_string());
    for (method, body) in [
        ("ListComments", json!({ "target": target() })),
        ("GetComment", json!({ "id": id })),
        ("CreateComment", json!({ "parentId": id, "data": { "text": "x" } })),
    ] {
        let answer = front.rpc(&format!("CommentService/{method}"), body).await;
        assert_eq!(answer["code"], "internal", "{method}: {answer}");
        let message = answer["message"].as_str().unwrap();
        assert!(message.starts_with("reading the comments failed: "), "{method}: {message}");
        assert!(front.node_got().is_empty(), "{method} reached Node");
    }
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "{ not json");
}

/// The `query` requests among what Node got, as JSON.
fn queries(front: &Front, name: &str) -> Vec<Value> {
    let path = format!("/__coc_internal/v1/query/{name}");
    let got = front.node_got().into_iter().filter(|(at, _)| *at == path);
    got.map(|(_, body)| serde_json::from_str(&body).unwrap()).collect()
}

#[tokio::test]
async fn page_comments_are_sent_once_and_stay_open_when_the_chat_refuses() {
    let dir = tempfile::tempdir().unwrap();
    let send = NodeAnswer::reply(|body| {
        // Long enough for a second click to arrive.
        std::thread::sleep(std::time::Duration::from_millis(300));
        let refused = body.contains("refuse me");
        let refusal = json!({ "error": "Chat not found", "status": 404 });
        json!({ "result": if refused { refusal } else { json!({}) } }).to_string()
    });
    let front = Front::start_answering("COMMENT_SERVICE", [("page-comments-send", send)]).await;
    front.store("comments/open", json!({ "dataDir": dir.path().to_str().unwrap() })).await;
    let resolve =
        async || front.rpc("CommentService/ResolveComments", json!({ "target": target() })).await;
    let create = async |text: &str| {
        let body = json!({ "target": target(), "data": draft(text) });
        front.rpc("CommentService/CreateComment", body).await["comment"]["id"].clone()
    };
    let status = async |id: &Value| {
        let got = front.rpc("CommentService/GetComment", json!({ "id": id })).await;
        got["comment"]["data"]["status"].clone()
    };

    let id = create("refuse me").await;
    assert_eq!(resolve().await, json!({ "code": "not_found", "message": "Chat not found" }));
    assert_eq!(status(&id).await, "open");
    front.rpc("CommentService/DeleteComment", json!({ "id": id })).await;

    let id = create("hi").await;
    front.node_got();
    let (first, second) = tokio::join!(resolve(), resolve());
    let (sent, twice) = if first["result"].is_object() { (first, second) } else { (second, first) };
    assert_eq!(sent, json!({ "result": { "taskId": "chat", "totalCount": 1 } }));
    let busy =
        json!({ "code": "failed_precondition", "message": "Comments are already being sent" });
    assert_eq!(twice, busy);
    assert_eq!(status(&id).await, "sent");
    let asked = queries(&front, "page-comments-send");
    assert_eq!(asked.len(), 1);
    assert_eq!((&asked[0]["workspaceId"], &asked[0]["processId"]), (&json!("ws"), &json!("chat")));
    assert_eq!(asked[0]["message"]["attachments"], json!([]));
}

#[tokio::test]
async fn the_ai_answers_a_comment_and_takes_open_ones_to_a_chat() {
    let data = tempfile::tempdir().unwrap();
    let ask = NodeAnswer::reply(|body| {
        let failed = body.contains("fail me").then(|| json!({ "error": "no", "status": 502 }));
        json!({ "result": failed.unwrap_or(json!({ "response": "Because" })) }).to_string()
    });
    let answers =
        [("comments-ask-ai", ask), ("comments-resolve-chat", json!({ "taskId": "t1" }).into())];
    let front = Front::start_answering("COMMENT_SERVICE", answers).await;
    front.store("sqlite/open", json!({ "dataDir": data.path() })).await;
    let file = json!({ "repoId": "ws", "kind": "file", "key": "a.md" });
    let place = json!({ "startLine": 1, "startColumn": 1, "endLine": 1, "endColumn": 2 });
    let comment =
        json!({ "filePath": "a.md", "selection": place, "selectedText": "x", "comment": "hi" });
    let made =
        front.rpc("CommentService/CreateComment", json!({ "target": file, "data": comment })).await;
    let id = &made["comment"]["id"];

    let ask = async |question: &str| {
        let body = json!({ "parentId": id, "askAi": true, "data": { "question": question } });
        front.rpc("CommentService/CreateComment", body).await
    };
    let failed = ask("fail me").await;
    assert_eq!(failed, json!({ "code": "unknown", "message": "no" }));
    let answered = ask("why?").await;
    assert_eq!(answered["answer"], "Because");
    assert_eq!(answered["comment"]["text"], "Because");
    assert_eq!(answered["parent"]["replies"], json!([answered["comment"]]));

    let body = json!({ "target": file, "data": { "documentContent": "x" } });
    let started = front.rpc("CommentService/ResolveComments", body).await;
    assert_eq!(started, json!({ "result": { "taskId": "t1" } }));
    let asked = queries(&front, "comments-resolve-chat");
    // Node picks the folder for a workspace the database does not have.
    assert_eq!((&asked[0]["workspaceId"], &asked[0]["rootPath"]), (&json!("ws"), &Value::Null));
    let run: Value = serde_json::from_str(asked[0]["run"].as_str().unwrap()).unwrap();
    assert_eq!(run["displayName"], "Resolve comments: a.md");
}
