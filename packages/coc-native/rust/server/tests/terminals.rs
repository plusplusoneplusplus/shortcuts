//! With `COC_STORE_OWNER_TERMINALS=server` the front runs the web terminal:
//! the shells, `/ws/terminal`, the terminal methods of `ServerService`, and the
//! same operations for Node. The session rules are tested in coc-native-core.
#![cfg(unix)]

mod common;

use coc_server::terminals::Terminals;
use common::Front;
use futures_util::{SinkExt, StreamExt};
use hyper::StatusCode;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{Error, Message};
use tokio_tungstenite::WebSocketStream;

struct Page(WebSocketStream<TcpStream>);

impl Page {
    async fn open(
        front: &Front,
        on_channel: bool,
        headers: &[(&str, &str)],
    ) -> Result<Page, Error> {
        let path = if on_channel { "/__coc_internal/v1/terminal" } else { "/ws/terminal" };
        Self::open_path(front, on_channel, &format!("{path}?workspaceId=ws"), headers).await
    }

    async fn open_path(
        front: &Front,
        on_channel: bool,
        path: &str,
        headers: &[(&str, &str)],
    ) -> Result<Page, Error> {
        let mut request = front.socket(on_channel, path).into_client_request().unwrap();
        for (name, value) in headers {
            let name = hyper::header::HeaderName::from_bytes(name.as_bytes()).unwrap();
            request.headers_mut().insert(name, value.parse().unwrap());
        }
        let stream = TcpStream::connect(request.uri().authority().unwrap().as_str()).await.unwrap();
        let (socket, _) = tokio_tungstenite::client_async(request, stream).await?;
        Ok(Page(socket))
    }

    async fn send(&mut self, message: Value) {
        self.0.send(Message::text(message.to_string())).await.unwrap();
    }

    async fn next(&mut self) -> Message {
        let next = tokio::time::timeout(Duration::from_secs(20), self.0.next());
        next.await.expect("a message in time").expect("an open socket").unwrap()
    }

    async fn json(&mut self) -> Value {
        serde_json::from_str(self.next().await.to_text().unwrap()).unwrap()
    }

    /// The first message of this type.
    async fn until(&mut self, kind: &str) -> Value {
        loop {
            let message = self.json().await;
            if message["type"] == kind {
                return message;
            }
        }
    }

    /// Reads output until it has `text`.
    async fn shows(&mut self, text: &str) {
        let mut shown = String::new();
        while !shown.contains(text) {
            shown.push_str(self.until("terminal-output").await["data"].as_str().unwrap());
        }
    }

    async fn create(&mut self) -> String {
        self.send(json!({ "type": "terminal-create" })).await;
        let created = self.until("terminal-created").await;
        assert_eq!(created["session"]["status"], "running");
        assert_eq!(
            (&created["session"]["cols"], &created["session"]["rows"]),
            (&json!(80), &json!(24))
        );
        created["session"]["id"].as_str().unwrap().to_owned()
    }

    async fn input(&mut self, id: &str, data: &str) {
        self.send(json!({ "type": "terminal-input", "sessionId": id, "data": data })).await;
    }
}

fn context(data: &tempfile::TempDir, root: &tempfile::TempDir) -> Value {
    json!({ "enabled": true, "dataDir": data.path(), "rootPath": root.path() })
}

#[tokio::test]
async fn runs_a_shell_that_outlives_its_page() {
    let (data, root) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let front = Front::with_terminals(Terminals::default(), context(&data, &root)).await;
    let origin = [("origin", "http://localhost:3000")];
    let mut page = Page::open(&front, false, &origin).await.unwrap();
    let id = page.create().await;
    page.input(&id, "echo \"sum $((40 + 2)) $TERM\"\n").await;
    page.shows("sum 42 xterm-256color").await;
    page.send(json!({ "type": "terminal-resize", "sessionId": id, "cols": 100, "rows": 30 })).await;
    page.input(&id, "stty size\n").await;
    page.shows("30 100").await;
    drop(page);

    // Another page finds it as it was, handed on by Node.
    let secret = [("x-coc-front", "s")];
    let mut page = Page::open(&front, true, &secret).await.unwrap();
    page.send(json!({ "type": "terminal-attach", "sessionId": id })).await;
    assert_eq!(page.json().await["session"]["cols"], 100);
    let replay = page.json().await;
    assert_eq!(replay["type"], "terminal-replay");
    assert!(replay["data"].as_str().unwrap().contains("sum 42"));

    let listed = front.rpc("ServerService/ListTerminals", json!({ "repoId": "ws" })).await;
    assert_eq!(listed["terminals"][0]["id"], json!(id));
    assert!(listed["terminals"][0]["pid"].as_u64().unwrap() > 0);
    let running = json!({ "repoId": "ws", "id": id });
    let refused = front.rpc("ServerService/RestartTerminal", running.clone()).await;
    let still = format!("Terminal session is still running: {id}");
    assert_eq!(refused, json!({ "code": "failed_precondition", "message": still }));
    let refused = front.store("terminals/restart", running).await;
    let refusal = json!({ "error": { "kind": "running", "message": still } });
    assert_eq!(refused, json!({ "result": refusal }));

    page.input(&id, "exit 3\n").await;
    let exit = page.until("terminal-exit").await;
    assert_eq!((&exit["sessionId"], &exit["exitCode"]), (&json!(id), &json!(3)));
    assert!(front.node_got().iter().all(|(path, _)| path.ends_with("/query/terminal-context")));
}

#[tokio::test]
async fn restarts_and_deletes_what_a_stop_left() {
    let (data, root) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let terminals = Terminals::default();
    let front = Front::with_terminals(terminals.clone(), context(&data, &root)).await;
    let mut page = Page::open(&front, false, &[]).await.unwrap();
    let id = page.create().await;
    page.input(&id, "echo $((40 + 2))\n").await;
    page.shows("42").await;
    terminals.stop();
    page.send(json!({ "type": "terminal-create" })).await;
    assert_eq!(page.until("terminal-error").await["message"], "the CoC server is stopping");

    // The next start finds it in the files; its folder is gone by then.
    let moved = tempfile::tempdir().unwrap();
    drop(root);
    let front = Front::with_terminals(Terminals::default(), context(&data, &moved)).await;
    let any = front.store("terminals/has-any", json!({ "repoId": "ws" })).await;
    assert_eq!(any, json!({ "result": { "value": true } }));
    let listed = front.store("terminals/list", json!({ "repoId": "ws" })).await;
    let session = &listed["result"]["value"][0];
    assert_eq!((&session["status"], &session["pid"]), (&json!("exited"), &Value::Null));

    let asked = json!({ "repoId": "ws", "id": id });
    let restarted = front.rpc("ServerService/RestartTerminal", asked.clone()).await;
    let folder = moved.path().to_str().unwrap();
    let notice = format!("Previous directory is gone; started in {folder} instead.");
    assert_eq!(restarted["notice"], json!(notice));
    let terminal = &restarted["terminal"];
    assert_eq!((&terminal["status"], &terminal["cwd"]), (&json!("running"), &json!(folder)));
    let new = json!({ "repoId": "ws", "id": terminal["id"] });
    assert_eq!(front.rpc("ServerService/DeleteTerminal", new.clone()).await, json!({}));
    let gone = json!({ "code": "not_found", "message": "Terminal session not found" });
    assert_eq!(front.rpc("ServerService/DeleteTerminal", new).await, gone);
    assert_eq!(front.rpc("ServerService/RestartTerminal", asked).await, gone);
    let any = front.store("terminals/has-any", json!({ "repoId": "ws" })).await;
    assert_eq!(any, json!({ "result": { "value": false } }));
}

#[tokio::test]
async fn refuses_what_node_refuses() {
    let (data, root) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let front = Front::with_terminals(Terminals::default(), context(&data, &root)).await;
    let mut page = Page::open(&front, false, &[]).await.unwrap();
    page.send(json!({ "type": "terminal-create", "cols": 0, "rows": 5 })).await;
    let message = "resizing must be done using positive cols and rows";
    let refused = json!({ "type": "terminal-error", "sessionId": null, "message": message });
    assert_eq!(page.json().await, refused);
    page.send(json!({ "type": "terminal-attach", "sessionId": "none" })).await;
    assert_eq!(page.json().await["message"], "Terminal session not found");
    for invalid in [
        Value::Null,
        json!({ "type": "terminal-attach" }),
        json!({ "type": "terminal-close", "sessionId": {} }),
        json!({ "type": "terminal-input", "sessionId": "none" }),
        json!({ "type": "terminal-resize", "sessionId": "none", "cols": 0, "rows": 5 }),
        json!({ "type": "terminal-other", "sessionId": "none" }),
    ] {
        page.send(invalid).await;
        let message = "Invalid terminal message";
        let refused = json!({ "type": "terminal-error", "sessionId": null, "message": message });
        assert_eq!(page.json().await, refused);
    }

    let mut page = Page::open_path(&front, false, "/ws/terminal", &[]).await.unwrap();
    assert_eq!(page.json().await["message"], "Missing workspaceId parameter");
    let Message::Close(Some(close)) = page.next().await else { panic!("not closed") };
    assert_eq!((u16::from(close.code), close.reason.as_str()), (4001, "Missing workspaceId"));

    let unknown = json!({ "enabled": true, "dataDir": data.path() });
    let front = Front::with_terminals(Terminals::default(), unknown).await;
    let mut page = Page::open(&front, false, &[]).await.unwrap();
    assert_eq!(page.json().await["message"], "Unknown workspace");
    let listed = front.rpc("ServerService/ListTerminals", json!({ "repoId": "ws" })).await;
    assert_eq!(listed, json!({ "code": "not_found", "message": "Repo ws not found" }));

    let off = json!({ "enabled": false, "dataDir": data.path() });
    let front = Front::with_terminals(Terminals::default(), off).await;
    let listed = front.rpc("ServerService/ListTerminals", json!({ "repoId": "ws" })).await;
    assert_eq!(listed, json!({}));
    front.set_node_down(true);
    let mut page = Page::open(&front, false, &[]).await.unwrap();
    assert_eq!(page.json().await["message"], "Failed to validate workspace");
}

/// Only this computer's own pages skip Node's checks, and only Node gets in
/// through the channel.
#[tokio::test]
async fn leaves_other_pages_and_phones_to_node() {
    let (data, root) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let front = Front::with_terminals(Terminals::default(), context(&data, &root)).await;
    for header in [("origin", "http://evil.example"), ("x-coc-phone", "1"), ("x-coc-device", "d")] {
        assert!(Page::open(&front, false, &[header]).await.is_err(), "{header:?}");
        assert!(front.node_got().iter().any(|(path, _)| path == "/ws/terminal"), "{header:?}");
    }
    let forwarded = [("x-coc-front", "s"), ("x-forwarded-for", "10.0.0.1")];
    for headers in [&[][..], &[("x-coc-front", "wrong")], &forwarded] {
        let refused = Page::open(&front, true, headers).await.err();
        let Some(Error::Http(answer)) = refused else { panic!("{headers:?}: let in") };
        assert_eq!(answer.status(), StatusCode::UNAUTHORIZED);
    }
}
