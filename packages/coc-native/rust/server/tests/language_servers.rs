//! With `COC_STORE_OWNER_LANGUAGE_SERVERS=server` the front runs the language
//! servers: their sessions, `/ws/language-server`, and the same operations for
//! Node and for ExtensionService. What the host itself does is tested in coc
//! (`test/server/language-servers`).

mod common;

use std::path::{Path, PathBuf};
use std::time::Duration;

use coc_server::language_servers::LanguageServers;
use common::Front;
use futures_util::{SinkExt, StreamExt};
use hyper::StatusCode;
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{Error, Message};
use tokio_tungstenite::WebSocketStream;

const EDITOR: &str = "workspaceId=ws&editingSessionId=tab";

struct Editor(WebSocketStream<TcpStream>);

impl Editor {
    async fn open(front: &Front, on_channel: bool, query: &str) -> Result<Editor, Error> {
        let path =
            if on_channel { "/__coc_internal/v1/language-server" } else { "/ws/language-server" };
        let address = front.socket(on_channel, &format!("{path}?{query}"));
        let mut request = address.into_client_request().unwrap();
        if on_channel {
            request.headers_mut().insert("x-coc-front", "s".parse().unwrap());
        }
        let stream = TcpStream::connect(request.uri().authority().unwrap().as_str()).await.unwrap();
        let (socket, _) = tokio_tungstenite::client_async(request, stream).await?;
        Ok(Editor(socket))
    }

    async fn send(&mut self, message: Value) {
        self.0.send(Message::text(message.to_string())).await.unwrap();
    }

    async fn next(&mut self) -> Message {
        let next = tokio::time::timeout(Duration::from_secs(20), self.0.next());
        next.await.expect("a message in time").expect("an open socket").unwrap()
    }

    /// The first message of this type.
    async fn until(&mut self, kind: &str) -> Value {
        loop {
            let message: Value =
                serde_json::from_str(self.next().await.to_text().unwrap()).unwrap();
            if message["type"] == kind {
                return message;
            }
        }
    }

    /// Opens a document and answers its attachment.
    async fn attach(&mut self, path: &str) -> String {
        self.send(json!({ "type": "lsp-attach", "requestId": path, "path": path })).await;
        self.until("lsp-attached").await["attachmentId"].as_str().unwrap().to_owned()
    }

    async fn echo(&mut self, attachment: &str, params: Value) -> Value {
        let (id, method) = ("1", "echo");
        self.send(json!({ "type": "lsp-request", "attachmentId": attachment, "id": id, "method": method, "params": params })).await;
        self.until("lsp-response").await["result"].clone()
    }

    async fn closed(&mut self) -> (u16, String) {
        loop {
            if let Message::Close(Some(frame)) = self.next().await {
                return (frame.code.into(), frame.reason.to_string());
            }
        }
    }
}

/// A repo `ws` whose `.fixture` files coc's echo server serves.
struct Repo {
    data: tempfile::TempDir,
    root: tempfile::TempDir,
}

impl Repo {
    fn new() -> Self {
        let repo = Repo { data: tempfile::tempdir().unwrap(), root: tempfile::tempdir().unwrap() };
        let folder = repo.data.path().join("repos/ws");
        std::fs::create_dir_all(&folder).unwrap();
        let echo = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../coc/test/server/language-servers/fixtures/echo-language-server.mjs");
        let definition = json!({
            "id": "echo", "displayName": "Echo", "languageIds": ["fixture"],
            "filePatterns": ["**/*.fixture"], "command": "node",
            "args": [echo, "--pid-file", repo.pid_file()], "rootMarkers": [],
        });
        let config = json!({ "definitions": [definition] }).to_string();
        std::fs::write(folder.join("language-servers.json"), config).unwrap();
        std::fs::write(repo.root.path().join("a.fixture"), "x\n").unwrap();
        repo
    }

    fn pid_file(&self) -> PathBuf {
        self.data.path().join("pid")
    }

    fn pid(&self) -> String {
        std::fs::read_to_string(self.pid_file()).unwrap()
    }

    async fn front(&self, servers: &LanguageServers) -> Front {
        let (data, root) = (self.data.path().to_owned(), self.root.path().to_owned());
        Front::with_language_servers(servers.clone(), move |body| {
            let body: Value = serde_json::from_str(body).unwrap();
            let root = match body["repoId"].as_str().unwrap() {
                "ws" => Some(&root),
                "broken" => return json!({ "error": "no store" }).to_string(),
                _ => None,
            };
            let context = json!({
                "dataDir": data, "facts": { "nodePath": "node", "homeDir": data, "bundled": {} },
                "rootPath": root, "maxSessions": 4, "maxSessionsPerWorkspace": 2,
            });
            json!({ "result": context }).to_string()
        })
        .await
    }
}

#[tokio::test]
async fn serves_editors_and_the_sessions_they_start() {
    let repo = Repo::new();
    let servers = LanguageServers::default();
    let front = repo.front(&servers).await;
    let of_repo = json!({ "repoId": "ws" });
    assert_eq!(front.store("language_servers/states", of_repo.clone()).await["result"], json!([]));

    // What an editor sends at once waits for the welcome.
    let mut editor = Editor::open(&front, false, EDITOR).await.unwrap();
    editor.send(json!({ "type": "ping" })).await;
    let welcome = editor.until("lsp-welcome").await;
    assert_eq!(
        (&welcome["workspaceId"], &welcome["editingSessionId"]),
        (&json!("ws"), &json!("tab"))
    );
    editor.until("pong").await;
    let attachment = editor.attach("a.fixture").await;
    assert_eq!(editor.echo(&attachment, json!({ "n": 1 })).await, json!({ "n": 1 }));

    // Node hands on another editor of the same tab: the server is shared.
    let mut other = Editor::open(&front, true, EDITOR).await.unwrap();
    let shared = other.attach("a.fixture").await;
    assert_eq!(other.echo(&shared, json!([2])).await, json!([2]));
    let states = front.store("language_servers/states", of_repo.clone()).await["result"].clone();
    assert_eq!((states.as_array().unwrap().len(), &states[0]["status"]), (1, &json!("ready")));

    // Settings show the session and restart it.
    let request = json!({ "repoId": "ws", "sessionId": states[0]["sessionId"] });
    let first = repo.pid();
    let shown = front.rpc("ExtensionService/RetryLanguageServer", request.clone()).await;
    assert_eq!(shown["languageServers"]["sessions"][0]["status"], "ready", "{shown}");
    assert_ne!(repo.pid(), first);
    assert_eq!(front.store("language_servers/retry", request).await["result"], json!(true));
    let gone = json!({ "repoId": "ws", "sessionId": "gone" });
    let refused = front.rpc("ExtensionService/RetryLanguageServer", gone.clone()).await;
    assert_eq!(refused["code"], "not_found");
    assert_eq!(front.store("language_servers/retry", gone).await["result"], json!(false));

    // A changed definition ends its session, and so does removing the repo.
    let change = json!({ "repoId": "ws", "languageServers": { "definitions": [] } });
    front.rpc("ExtensionService/UpdateLanguageServers", change).await;
    editor.until("lsp-detached").await;
    front.store("language_servers/dispose", of_repo.clone()).await;
    assert_eq!(front.store("language_servers/states", of_repo).await["result"], json!([]));
}

#[tokio::test]
async fn refuses_what_it_cannot_place() {
    let servers = LanguageServers::default();
    let front = Repo::new().front(&servers).await;
    let missing = "Missing workspaceId or editingSessionId parameter";
    for (query, message, code, reason) in [
        ("workspaceId=ws", missing, 4001, "Missing parameters"),
        ("editingSessionId=tab", missing, 4001, "Missing parameters"),
        ("workspaceId=no&editingSessionId=t", "Unknown workspace", 4001, "Unknown workspace"),
        (
            "workspaceId=broken&editingSessionId=t",
            "Failed to validate workspace",
            4002,
            "Failed to validate workspace",
        ),
    ] {
        let mut editor = Editor::open(&front, false, query).await.unwrap();
        assert_eq!(editor.until("lsp-error").await["message"], message);
        assert_eq!(editor.closed().await, (code, reason.to_owned()));
    }
    let request = front.socket(true, "/__coc_internal/v1/language-server?workspaceId=ws");
    let address = request.clone().into_client_request().unwrap();
    let stream = TcpStream::connect(address.uri().authority().unwrap().as_str()).await.unwrap();
    match tokio_tungstenite::client_async(request, stream).await {
        Err(Error::Http(answer)) => assert_eq!(answer.status(), StatusCode::UNAUTHORIZED),
        other => panic!("without the secret: {other:?}"),
    }
}

#[tokio::test]
async fn ends_everything_when_it_stops() {
    let repo = Repo::new();
    let servers = LanguageServers::default();
    let front = repo.front(&servers).await;
    let mut editor = Editor::open(&front, false, EDITOR).await.unwrap();
    let attachment = editor.attach("a.fixture").await;
    editor.echo(&attachment, json!(1)).await;
    servers.stop().await;
    assert_eq!(editor.closed().await, (1001, "Server shutting down".to_owned()));
    #[cfg(target_os = "linux")]
    assert!(!Path::new("/proc").join(repo.pid()).exists());
}
