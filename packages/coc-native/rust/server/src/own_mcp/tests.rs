use std::sync::Mutex;

use coc_api::v1::{
    Chat, ChatListDetail, ChatMode, ChatState, ChatView, CreateChatRequest, CreateChatResponse,
    DeliveryMode, GetChatRequest, GetChatResponse, ListMessagesRequest, ListMessagesResponse,
    ListReposRequest, ListReposResponse, Message, QueueTask, QueuedMessage, Repo, Role,
    SendMessageRequest, SendMessageResponse, StopChatRequest, StopChatResponse,
};

use super::*;
use crate::json::{decode, json_struct, struct_json};
use crate::services::{Answer, Code, ConnectError};

const PROTOCOL: &str = include_str!("protocol.json");

fn tools(served: Registry) -> ChatTools {
    let known = OnceLock::new();
    let _ = known.set(served);
    ChatTools { served: Arc::new(known), agent_tools: None, remotes: None }
}

fn headers(of: &[(&'static str, &str)]) -> HeaderMap {
    of.iter()
        .map(|(name, value)| {
            (hyper::header::HeaderName::from_static(name), HeaderValue::from_str(value).unwrap())
        })
        .collect()
}

fn asked(peer: &str, sent: &[(&'static str, &str)], body: &str) -> HttpCall {
    HttpCall {
        peer: format!("{peer}:5000").parse().unwrap(),
        path: "/mcp".into(),
        query: None,
        headers: headers(sent),
        body: Bytes::from(body.to_owned()),
    }
}

async fn read(answer: Response<ProxyBody>) -> (u16, Value) {
    let status = answer.status().as_u16();
    let body = answer.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

#[tokio::test]
async fn answers_as_node_does() {
    let cases: Vec<Value> = serde_json::from_str(PROTOCOL).unwrap();
    let tools = tools(Registry::default());
    for case in &cases {
        let mut call = asked("127.0.0.1", &[("host", "localhost:4000")], "");
        for (name, value) in case["headers"].as_object().unwrap() {
            let name: hyper::header::HeaderName = name.parse().unwrap();
            call.headers.insert(name, value.as_str().unwrap().parse().unwrap());
        }
        call.body = match &case["body"] {
            Value::String(text) => text.clone().into(),
            body => body.to_string().into(),
        };
        let given = read(answer(&tools, true, &Method::POST, &call).await).await;
        let expected = (case["status"].as_u64().unwrap() as u16, case["answer"].clone());
        assert_eq!(given, expected, "{}", case["name"]);
    }
}

#[tokio::test]
async fn only_programs_of_this_machine_get_in() {
    let tools = tools(Registry::default());
    let status = |on: bool,
                  method: Method,
                  peer: &'static str,
                  sent: Vec<(&'static str, &'static str)>| {
        let tools = &tools;
        async move { answer(tools, on, &method, &asked(peer, &sent, "")).await.status().as_u16() }
    };
    let own = ("host", "127.0.0.1:4000");
    assert_eq!(status(false, Method::POST, "192.168.1.5", vec![]).await, 404);
    for (peer, sent) in [
        ("192.168.1.5", vec![own]),
        ("127.0.0.1", vec![]),
        ("127.0.0.1", vec![("host", "192.168.1.2:4000")]),
        ("127.0.0.1", vec![("host", "localhost.evil.com")]),
        ("127.0.0.1", vec![own, ("origin", "https://evil.com")]),
        ("127.0.0.1", vec![own, (crate::services::PHONE_HEADERS[0], "x")]),
    ] {
        assert_eq!(status(true, Method::GET, peer, sent.clone()).await, 403, "{peer} {sent:?}");
    }
    for (peer, sent) in [
        ("127.0.0.1", vec![own]),
        ("[::1]", vec![("host", "[::1]:4000"), ("origin", "http://localhost:5173")]),
        ("[::ffff:127.0.0.1]", vec![("host", "localhost:4000")]),
    ] {
        assert_eq!(status(true, Method::GET, peer, sent.clone()).await, 405, "{peer} {sent:?}");
    }
}

/// The text of a tool's result, as JSON when it went well.
async fn run(tools: &ChatTools, name: &str, args: Value) -> Result<Value, String> {
    let answer = call(tools, &json!({ "name": name, "arguments": args })).await.unwrap();
    let answer: Value = serde_json::from_str(&answer).unwrap();
    let text = answer["content"][0]["text"].as_str().unwrap();
    match answer["isError"] == true {
        true => Err(text.to_owned()),
        false => Ok(serde_json::from_str(text).unwrap()),
    }
}

fn not_found(message: &str) -> Answer {
    Answer::Error(ConnectError::new(Code::NotFound, message))
}

fn queued(details: Value) -> Chat {
    let details = Some(json_struct(&Js::from_value(&details)));
    let task = QueueTask { id: "t1".into(), details, ..Default::default() };
    Chat { id: "queue_t1".into(), queue: Some(task), ..Default::default() }
}

#[tokio::test]
async fn starts_a_thread_and_reads_it() {
    let mut served = Registry::default();
    served.register_unary("coc.v1.ProjectService/ListRepos", |_: ListReposRequest| async {
        let repo = Repo {
            id: "ws".into(),
            name: "Repo".into(),
            root_path: "/r".into(),
            ..Default::default()
        };
        Ok(ListReposResponse { repos: vec![repo], ..Default::default() })
    });
    let task = Arc::new(Mutex::new(Js::Undef));
    let kept = Arc::clone(&task);
    served.register_unary("coc.v1.ChatService/CreateChat", move |ask: CreateChatRequest| {
        *kept.lock().unwrap() = struct_json(&ask.task.unwrap());
        async {
            Ok(CreateChatResponse {
                chat: Some(queued(json!({ "status": "queued" }))),
                ..Default::default()
            })
        }
    });
    // First it only waits in the queue, then it runs, then it is done.
    let reads = Arc::new(Mutex::new(0));
    served.register_unary("coc.v1.ChatService/GetChat", move |ask: GetChatRequest| {
        let mut reads = reads.lock().unwrap();
        let answer = if ask.include_queue_task {
            Ok(Some(queued(json!({ "status": "queued", "displayName": "Task" }))))
        } else if *reads == 0 {
            Err(not_found("no such chat"))
        } else {
            assert_eq!(ask.view(), ChatView::Record);
            let status = if *reads == 1 { "running" } else { "completed" };
            let detail = ChatListDetail {
                status: status.into(),
                workspace_id: "ws".into(),
                prompt_preview: "Hi".into(),
                ..Default::default()
            };
            let at = prost_types::Timestamp { seconds: 1, nanos: 5_000_000 };
            Ok(Some(Chat {
                id: ask.id,
                detail: Some(detail),
                created_at: Some(at),
                ..Default::default()
            }))
        };
        if !ask.include_queue_task {
            *reads += 1;
        }
        async { answer.map(|chat| GetChatResponse { chat, ..Default::default() }) }
    });
    served.register_unary(
        "coc.v1.ChatService/ListMessages",
        |ask: ListMessagesRequest| async move {
            assert_eq!((ask.page_size, ask.tool_output_max_bytes), (2, Some(0)));
            let part = |text: &str| {
                let body = json!({ "parts": [{ "text": text }, { "text": "more" }] }).to_string();
                decode::<Message>(body.as_bytes()).unwrap_or_else(|_| panic!("{body}"))
            };
            let reply = Message { role: Role::Assistant.into(), ..part("Hello") };
            Ok(ListMessagesResponse { messages: vec![part("Hi"), reply], ..Default::default() })
        },
    );
    let tools = tools(served);

    assert_eq!(
        run(&tools, "list_workspaces", json!({})).await,
        Ok(json!({
            "workspaces": [{ "id": "ws", "name": "Repo", "rootPath": "/r", "server": "local" }],
            "servers": [{ "server": "local", "online": true }],
        }))
    );
    let args = json!({
        "content": "Hi", "workspaceId": " ws ", "title": " T ", "provider": "codex",
        "model": "m", "effortTier": "high",
    });
    let started = run(&tools, "send_message", args).await;
    assert_eq!(started, Ok(json!({ "thread": "queue_t1", "status": "queued" })));
    let task = serde_json::from_str::<Value>(&task.lock().unwrap().to_json()).unwrap();
    assert_eq!(
        task,
        json!({
            "type": "chat", "priority": "normal", "displayName": "T",
            "payload": {
                "kind": "chat", "prompt": "Hi", "mode": "autopilot", "workspaceId": "ws",
                "provider": "codex",
            },
            "config": { "effortTier": "high", "model": "m" },
        })
    );
    assert_eq!(
        run(&tools, "get_chat", json!({ "chatId": "queue_t1" })).await,
        Ok(json!({
            "chatId": "queue_t1", "title": "Task", "status": "queued", "messages": [],
        }))
    );
    let waited = json!({ "chatId": "queue_t1", "waitSeconds": 5 });
    assert_eq!(
        run(&tools, "get_chat", waited).await,
        Ok(json!({
            "chatId": "queue_t1", "title": "Hi", "status": "completed", "workspaceId": "ws",
            "startTime": "1970-01-01T00:00:01.005Z",
            "messages": [
                { "role": "user", "content": "Hi\nmore" },
                { "role": "assistant", "content": "Hello\nmore" },
            ],
        }))
    );
}

#[tokio::test]
async fn continues_and_stops_a_thread() {
    let mut served = Registry::default();
    served.register_unary("coc.v1.ChatService/SendMessage", |ask: SendMessageRequest| async move {
        assert_eq!(ask.delivery(), DeliveryMode::Steer);
        let switches = ask.mode() == ChatMode::Ask;
        assert_eq!(ask.options.is_some(), switches);
        let message = Message { id: "m".into(), ..Default::default() };
        let waiting = QueuedMessage { id: "m".into(), ..Default::default() };
        let queued = if switches { vec![waiting] } else { vec![] };
        let chat = Chat { queued, ..Default::default() };
        Ok(SendMessageResponse { message: Some(message), chat: Some(chat), ..Default::default() })
    });
    let stops = Arc::new(Mutex::new(Vec::new()));
    let kept = Arc::clone(&stops);
    served.register_unary("coc.v1.ChatService/StopChat", move |ask: StopChatRequest| {
        kept.lock().unwrap().push((ask.id.clone(), ask.reason.clone()));
        async move {
            // The first task of this one is over.
            if ask.id == "queue_old" && !ask.reason.is_empty() {
                return Err(not_found("Task not found"));
            }
            let chat = Chat { state: ChatState::Idle.into(), ..Default::default() };
            Ok(StopChatResponse { chat: Some(chat), ..Default::default() })
        }
    });
    let tools = tools(served);

    let send = |args: Value| run(&tools, "send_message", args);
    let steered = send(json!({ "thread": "c", "content": "Go on" })).await;
    assert_eq!(steered, Ok(json!({ "thread": "c", "delivery": "steered" })));
    let queued = send(json!({ "thread": "c", "content": "Why?", "mode": "ask" })).await;
    assert_eq!(queued, Ok(json!({ "thread": "c", "delivery": "queued" })));

    let cancel =
        |id: &str| run(&tools, "cancel_thread", json!({ "thread": id, "reason": "enough" }));
    assert_eq!(cancel("queue_new").await, Ok(json!({ "thread": "queue_new", "cancelled": true })));
    let stopped = |id: &str| json!({ "thread": id, "cancelled": true, "status": "idle" });
    assert_eq!(cancel("queue_old").await, Ok(stopped("queue_old")));
    assert_eq!(cancel("c").await, Ok(stopped("c")));
    let asked = [("queue_new", "enough"), ("queue_old", "enough"), ("queue_old", ""), ("c", "")];
    let asked = asked.map(|(id, why)| (id.to_owned(), why.to_owned()));
    assert_eq!(*stops.lock().unwrap(), asked);
}

#[tokio::test]
async fn says_what_it_cannot_do() {
    let mut served = Registry::default();
    served.register_unary("coc.v1.ChatService/GetChat", |_: GetChatRequest| async {
        Err::<GetChatResponse, _>(not_found("no such chat"))
    });
    let tools = tools(served);
    let why = |name: &'static str, args: Value| {
        let tools = &tools;
        async move { run(tools, name, args).await.unwrap_err() }
    };
    assert_eq!(why("get_chat", json!({ "chatId": "c" })).await, "no such chat");
    assert_eq!(why("get_chat", json!({ "chatId": "queue_t" })).await, "Task not found");
    let node = "this CoC server runs without Node, which";
    for place in
        [json!({ "project": "p" }), json!({ "repos": [{ "url": "https://github.com/a/b" }] })]
    {
        let mut args = place;
        args["content"] = json!("Hi");
        let sandbox = format!("{node} starting a thread in a sandbox still needs");
        assert_eq!(why("send_message", args).await, sandbox);
    }
    let list = format!("{node} coc.v1.ChatService/ListChats still needs");
    assert_eq!(why("list_chats", json!({})).await, list);
}
