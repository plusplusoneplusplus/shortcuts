//! That canvas extensions never outlive their reason to run
//! (`canvas_extensions.rs`), with a plain `node` process for the extension
//! (skipped when `node` is missing). What a real extension does is checked by
//! coc's `rust-front-canvas-extensions.conformance.test.ts`.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use crate::common;
use crate::common::{Answers, Front};
use coc_server::canvas_extensions::CanvasExtensions;
use coc_server::chat_database::ChatDatabase;
use coc_server::stores::Stores;
use serde_json::{json, Value};

const WAIT: Duration = Duration::from_secs(20);
/// Touches `beat` as long as it lives, and never joins.
const BEATS: &str = "import { writeFileSync } from 'node:fs';
setInterval(() => writeFileSync('beat', process.env.CANVAS_TEST + Date.now()), 20);";

struct Server {
    front: Front,
    extensions: CanvasExtensions,
    /// Holds the repo, whose one extension beats.
    data: tempfile::TempDir,
}

/// A server whose extensions are on, or nothing without `node`.
async fn start() -> Option<Server> {
    if !Command::new("node").arg("--version").output().is_ok_and(|out| out.status.success()) {
        eprintln!("skipped: node not found");
        return None;
    }
    let data = tempfile::tempdir().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.path().to_str().unwrap()).unwrap();
    let database = chats.get().unwrap();
    let repo = data.path().join("repo");
    let folder = repo.join("extensions");
    std::fs::create_dir_all(folder.join("beats")).unwrap();
    std::fs::write(folder.join("beats/extension.mjs"), BEATS).unwrap();
    database
        .exec("INSERT INTO workspaces (id, name, root_path) VALUES ('ws', 'ws', '/none')")
        .unwrap();
    for chat in ["one", "two"] {
        database
            .exec(&format!(
                "INSERT INTO processes (id, type, prompt_preview, full_prompt, status, start_time, workspace_id, metadata) \
                 VALUES ('{chat}', 'chat', '', '', 'completed', '2026-01-01T00:00:00.000Z', 'ws', '{}')",
                json!({ "type": "chat", "workspaceId": "ws" })
            ))
            .unwrap();
    }
    let extensions = CanvasExtensions::new(chats.clone(), common::delivery(&chats));
    let stores = Stores {
        chats: Some(chats),
        canvas_extensions: Some(extensions.clone()),
        ..Stores::default()
    };
    let folders = json!([{ "directory": folder, "ownerWorkspaceId": "ws", "repoRoot": repo }]);
    let answers = Answers::from([("canvas-extension-folders", folders.into())]);
    let front = Front::start_with("CHAT_SERVICE", stores, answers, None).await;
    extensions.connect(&front.node);
    let server = Server { front, extensions, data };
    server.configure(true).await;
    Some(server)
}

impl Server {
    async fn call(&self, op: &str, body: Value) -> Value {
        self.front.store(&format!("canvas_extensions/{op}"), body).await
    }

    async fn configure(&self, enabled: bool) {
        let runtime = json!({
            "command": "node", "args": [], "env": [["CANVAS_TEST", "set"]], "protocolVersion": 3,
        });
        let done = self.call("configure", json!({ "enabled": enabled, "runtime": runtime })).await;
        assert_eq!(done, json!({ "result": null }));
    }

    /// Starts the chat's extension, which is still starting when this answers.
    async fn session(&self, chat: &str) -> Value {
        self.call("session", json!({ "workspaceId": "ws", "processId": chat, "waitMs": 100 })).await
    }

    fn beat(&self) -> PathBuf {
        self.data.path().join("repo/beat")
    }
}

async fn beats(beat: &Path) {
    let deadline = tokio::time::Instant::now() + WAIT;
    while !std::fs::read_to_string(beat).is_ok_and(|text| text.starts_with("set")) {
        assert!(tokio::time::Instant::now() < deadline, "the extension never ran");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// Nothing touches the file any more.
async fn dead(beat: &Path) {
    let before = std::fs::read_to_string(beat).unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(std::fs::read_to_string(beat).unwrap(), before, "the extension still runs");
    std::fs::remove_file(beat).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn an_extension_ends_when_its_chat_goes_or_extensions_are_turned_off() {
    let Some(server) = start().await else { return };
    let beat = server.beat();
    assert_eq!(server.session("one").await, json!({ "result": "[]" }));
    beats(&beat).await;
    let gone = json!({ "workspaceId": "ws", "processId": "one", "deleted": false });
    assert_eq!(server.call("stop-chat", gone).await, json!({ "result": null }));
    dead(&beat).await;

    server.session("two").await;
    beats(&beat).await;
    server.configure(false).await;
    dead(&beat).await;
    server.session("two").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!beat.exists(), "an extension ran while they are off");
}

#[tokio::test(flavor = "multi_thread")]
async fn stopping_ends_every_extension_and_starts_none() {
    let Some(server) = start().await else { return };
    let beat = server.beat();
    server.session("one").await;
    server.session("two").await;
    beats(&beat).await;
    server.extensions.stop().await;
    dead(&beat).await;
    server.session("one").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(!beat.exists(), "an extension ran after the stop");
}

/// Windows ends a process without telling it.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_chat_reopened_while_its_extension_ends_gets_a_new_one() {
    let Some(server) = start().await else { return };
    let (beat, ending) = (server.beat(), server.data.path().join("repo/ending"));
    let slow = format!(
        "{BEATS}\nprocess.on('SIGTERM', () => {{\n  writeFileSync('ending', '');\n  setTimeout(() => process.exit(), 300);\n}});"
    );
    std::fs::write(server.data.path().join("repo/extensions/beats/extension.mjs"), slow).unwrap();
    server.session("one").await;
    beats(&beat).await;
    let stop = json!({ "workspaceId": "ws", "processId": "one", "deleted": false });
    let reopen = async {
        while !ending.exists() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        server.session("one").await
    };
    let (stopped, _) = tokio::join!(server.call("stop-chat", stop), reopen);
    assert_eq!(stopped, json!({ "result": null }));
    std::fs::remove_file(&beat).unwrap();
    beats(&beat).await;
}
