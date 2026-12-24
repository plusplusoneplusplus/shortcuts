//! `ChatService.CompletePrompt` with the chat database and the agents' tools
//! here (`prompt_completion.rs`): when the model is asked, and by whom. What is
//! suggested is compared with Node's by coc's
//! `test/conformance/rust-front-prompt-completion.conformance.test.ts`.

mod common;

use bytes::Bytes;
use coc_base::service_owner::ServiceOwners;
use coc_base::store_owner::StoreOwners;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::insert_process_json;
use coc_server::services::{self, chat_service::COMPLETE_PROMPT, Answer, Codec, Registry};
use coc_server::stores::Stores;
use serde_json::{json, Value};

struct Server {
    registry: Registry,
    data: tempfile::TempDir,
    asked: common::Seen,
}

impl Server {
    /// With one earlier prompt, beside a Node that gives `agent`.
    async fn start(agent: Value) -> Server {
        let (node, asked) = common::node_answering([("prompt-completion", agent.into())]).await;
        let owned = |key: &str| {
            matches!(key, "COC_STORE_OWNER_SQLITE" | "COC_STORE_OWNER_AGENT_CATALOG")
                .then(|| "server".to_owned())
        };
        let stores = Stores::for_owners(&StoreOwners::from_env(owned).unwrap());
        let owners = [("COC_SERVICE_OWNER_CHAT_SERVICE".to_owned(), "server".to_owned())];
        let owners = ServiceOwners::from_vars(services::SERVED, owners).unwrap();
        let registry = Registry::for_owners(&owners, &node, &stores);

        let data = tempfile::tempdir().unwrap();
        let open = json!({ "dataDir": data.path() });
        stores.channel().get("sqlite", "open").unwrap()(open).await.unwrap();
        let database = Database::open(data.path().join("processes.db"), false).unwrap();
        let chat = json!({
            "id": "c", "type": "chat", "promptPreview": "Fix it", "fullPrompt": "Fix the login",
            "status": "completed", "startTime": "2026-01-01T00:00:00.000Z", "metadata": { "workspaceId": "w" },
        });
        insert_process_json(&database, &chat.to_string(), "[]").unwrap();
        Server { registry, data, asked }
    }

    fn prefer(&self, preference: Value) {
        let saved = json!({ "global": { "promptAutocomplete": preference } });
        std::fs::write(self.data.path().join("preferences.json"), saved.to_string()).unwrap();
    }

    async fn complete(&self, mode: &str) -> Answer {
        let request = json!({ "prefix": "fix the", "mode": mode }).to_string();
        self.registry.handler(COMPLETE_PROMPT).unwrap()(Codec::Json, Bytes::from(request)).await
    }

    /// The completion, and where it is from.
    async fn found(&self, mode: &str) -> (String, String) {
        let Answer::Message(answer) = self.complete(mode).await else { panic!("no message") };
        let answer: Value = serde_json::from_slice(&answer).unwrap();
        let text = |key: &str| answer[key].as_str().unwrap_or_default().to_owned();
        (text("completion"), text("source"))
    }

    fn questions(&self) -> usize {
        std::mem::take(&mut *self.asked.lock().unwrap()).len()
    }
}

fn pair(completion: &str, source: &str) -> (String, String) {
    (completion.to_owned(), source.to_owned())
}

#[tokio::test]
async fn nobody_is_asked_unless_the_user_turned_it_on() {
    let server = Server::start(json!({ "provider": "copilot" })).await;
    assert_eq!(server.found("hybrid").await, pair("", ""));
    server.prefer(json!({ "enabled": true }));
    assert_eq!(server.found("history").await, pair(" login", "history"));
    server.prefer(json!({ "enabled": true, "ai": { "enabled": false } }));
    assert_eq!(server.found("hybrid").await, pair(" login", "history"));
    assert_eq!(server.questions(), 0);
}

#[tokio::test]
async fn a_tool_that_does_not_start_leaves_history() {
    let server =
        Server::start(json!({ "provider": "copilot", "launch": { "error": "no Copilot" } })).await;
    server.prefer(json!({ "enabled": true }));
    assert_eq!(server.found("hybrid").await, pair(" login", "history"));
    assert_eq!(server.found("ai").await, pair("", ""));
}

#[tokio::test]
async fn node_asks_the_model_of_an_agent_that_only_it_runs() {
    let server = Server::start(json!({})).await;
    server.prefer(json!({ "enabled": true }));
    assert_eq!(server.complete("hybrid").await, Answer::Decline);
    assert_eq!(server.found("history").await, pair(" login", "history"));
}

#[tokio::test]
async fn another_agents_tool_that_does_not_start_leaves_history_too() {
    for provider in ["codex", "claude"] {
        let gone = json!({ "command": "no-such-tool", "args": [] });
        let server = Server::start(json!({ "provider": provider, "launch": gone })).await;
        server.prefer(json!({ "enabled": true }));
        assert_eq!(server.found("hybrid").await, pair(" login", "history"), "{provider}");
    }
}
