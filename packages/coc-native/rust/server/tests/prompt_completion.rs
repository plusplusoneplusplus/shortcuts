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
    channel: coc_server::internal::Registry,
    data: tempfile::TempDir,
    asked: common::Seen,
}

impl Server {
    /// With one earlier prompt, beside a Node that gives `agent`.
    async fn start(agent: Value) -> Server {
        Self::with_owners(agent, true, true).await
    }

    async fn with_owners(agent: Value, chat_owned: bool, settings_owned: bool) -> Server {
        let data = tempfile::tempdir().unwrap();
        let context = json!({
            "dataDir": data.path(), "configPath": data.path().join("config.yaml"),
            "revision": 0, "trustedDirs": []
        });
        let (node, asked) = common::node_answering([
            ("prompt-completion", agent.into()),
            ("settings-context", context.into()),
        ])
        .await;
        let owned = |key: &str| {
            matches!(key, "COC_STORE_OWNER_SQLITE" | "COC_STORE_OWNER_AGENT_CATALOG")
                .then(|| "server".to_owned())
        };
        let stores = Stores::for_owners(&StoreOwners::from_env(owned).unwrap());
        let owners = [
            (
                "COC_SERVICE_OWNER_CHAT_SERVICE".to_owned(),
                if chat_owned { "server" } else { "node" }.to_owned(),
            ),
            (
                "COC_SERVICE_OWNER_SETTING_SERVICE".to_owned(),
                if settings_owned { "server" } else { "node" }.to_owned(),
            ),
        ];
        let owners = ServiceOwners::from_vars(services::SERVED, owners).unwrap();
        let registry = Registry::for_owners(&owners, &node, &stores);

        let open = json!({ "dataDir": data.path() });
        stores.channel().get("sqlite", "open").unwrap()(open).await.unwrap();
        let database = Database::open(data.path().join("processes.db"), false).unwrap();
        let chat = json!({
            "id": "c", "type": "chat", "promptPreview": "Fix it", "fullPrompt": "Fix the login",
            "status": "completed", "startTime": "2026-01-01T00:00:00.000Z", "metadata": { "workspaceId": "w" },
        });
        insert_process_json(&database, &chat.to_string(), "[]").unwrap();
        Server { registry, channel: stores.channel(), data, asked }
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

    async fn status(&self) -> Value {
        let request = json!({
            "scope": { "kind": "SETTING_SCOPE_KIND_SERVER" },
            "keys": ["promptAutocomplete.status"]
        });
        let handler =
            self.registry.handler(coc_server::services::setting_service::GET_SETTINGS).unwrap();
        let Answer::Message(answer) = handler(Codec::Json, Bytes::from(request.to_string())).await
        else {
            panic!("no status");
        };
        let answer: Value = serde_json::from_slice(&answer).unwrap();
        answer["values"]["promptAutocomplete.status"].clone()
    }

    async fn internal_status(&self) -> Value {
        self.channel.get("prompt_completion", "status").unwrap()(Value::Null).await.unwrap()
    }
}

fn pair(completion: &str, source: &str) -> (String, String) {
    (completion.to_owned(), source.to_owned())
}

#[tokio::test]
async fn settings_name_a_missing_model_while_typing_stays_quiet() {
    let cli = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../core/tests/fixtures/copilot/fake-cli.cjs");
    let server = Server::start(json!({
        "provider": "copilot", "launch": { "command": "node", "args": [cli] }
    }))
    .await;
    server.prefer(json!({ "enabled": true }));
    assert_eq!(server.status().await, json!({ "model": "fake-small" }));
    server.prefer(json!({ "enabled": true, "ai": { "model": "retired-model" } }));
    assert_eq!(
        server.status().await,
        json!({
            "model": "retired-model", "error": "Model \"retired-model\" is not available."
        })
    );
    assert_eq!(server.found("ai").await, pair("", ""));
    assert_eq!(server.found("hybrid").await, pair(" login", "history"));
    server.prefer(json!({ "enabled": false }));
    assert_eq!(server.status().await, json!({}));
}

#[tokio::test]
async fn settings_keep_a_model_failure_that_the_catalog_did_not_predict() {
    let cli = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../core/tests/fixtures/copilot/fake-cli.cjs");
    let server = Server::start(json!({
        "provider": "copilot",
        "launch": { "command": "node", "args": [cli],
            "set": { "FAKE_COPILOT_UNAVAILABLE_MODEL": "fake-small" } }
    }))
    .await;
    server.prefer(json!({ "enabled": true }));
    assert_eq!(server.found("ai").await, pair("", ""));
    let status = server.status().await;
    assert_eq!(status["model"], "fake-small");
    assert!(status["error"].as_str().unwrap().contains("not available"));
    assert_eq!(server.internal_status().await, json!({ "status": status }));
}

#[tokio::test]
async fn diagnostics_follow_the_completion_owner_with_mixed_service_owners() {
    let node_chat = Server::with_owners(json!({ "provider": "copilot" }), false, true).await;
    node_chat.prefer(json!({ "enabled": true }));
    assert_eq!(node_chat.internal_status().await, json!({ "status": null }));
    let request = json!({
        "scope": { "kind": "SETTING_SCOPE_KIND_SERVER" },
        "keys": ["promptAutocomplete.status"]
    });
    let handler =
        node_chat.registry.handler(coc_server::services::setting_service::GET_SETTINGS).unwrap();
    assert_eq!(handler(Codec::Json, Bytes::from(request.to_string())).await, Answer::Decline);

    let cli = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../core/tests/fixtures/copilot/fake-cli.cjs");
    let server_chat = Server::with_owners(
        json!({
            "provider": "copilot", "launch": { "command": "node", "args": [cli] }
        }),
        true,
        false,
    )
    .await;
    server_chat.prefer(json!({ "enabled": true, "ai": { "model": "retired-model" } }));
    assert_eq!(
        server_chat.internal_status().await,
        json!({ "status": {
        "model": "retired-model", "error": "Model \"retired-model\" is not available."
    } })
    );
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
