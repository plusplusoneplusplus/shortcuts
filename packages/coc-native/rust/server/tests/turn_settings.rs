//! What a chat turn runs on, from the chat's records on disk and what Node says.

use crate::common;
use crate::common::{node_answering, NodeAnswer};
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_turns::{Ask, Settings};
use coc_server::rpc::Upstream;
use coc_server::turn_settings;
use coc_server::turns::Turn;
use serde_json::{json, Value};

const PIXEL: &str = "data:image/png;base64,iVBORw0KGgo=";

struct Setup {
    dir: tempfile::TempDir,
    chats: ChatDatabase,
    node: Upstream,
    seen: common::Seen,
}

/// A server with the repo `r`, in a folder of its own. `context` is laid over
/// what Node answers to `turn-context`; `models` are every provider's.
async fn setup(context: Value, models: Value) -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().join("data");
    std::fs::create_dir_all(dir.path().join("repo/.vscode")).unwrap();
    std::fs::create_dir_all(data.join("repos/r")).unwrap();
    let chats = ChatDatabase::default();
    chats.open(data.to_str().unwrap()).unwrap();
    let root = dir.path().join("repo");
    let workspace =
        json!({ "id": "r", "name": "R", "rootPath": root, "enabledMcpServers": ["on"] });
    let database = chats.get().unwrap();
    coc_native_core::store::process_ops::register_workspace_json(&database, &workspace.to_string())
        .unwrap();

    let home = dir.path().join("home");
    let answer = move |body: &str| {
        let asked: Value = serde_json::from_str(body).unwrap();
        let provider = match asked["provider"].as_str().unwrap() {
            "" => "copilot",
            provider => provider,
        };
        let mut answer = json!({
            "dataDir": data, "home": home, "provider": provider, "folder": asked["folder"],
            "timeoutMs": 1000, "idleTimeoutMs": 100, "guardCommands": true,
            "pluginsEnabled": false, "cloneFailures": [], "models": null,
            "codexBackgroundCompaction": false, "codexBaseUrl": "http://127.0.0.1:8080", "orchestratorAutoCompactTokens": 50_000,
        });
        for (key, value) in context.as_object().unwrap() {
            answer[key] = value.clone();
        }
        json!({ "result": answer }).to_string()
    };
    let model = move |body: &str| {
        let asked: Value = serde_json::from_str(body).unwrap();
        let mut models = models.as_array().unwrap().iter();
        let model = models.find(|model| model["id"] == asked["model"]);
        json!({ "result": { "model": model } }).to_string()
    };
    let answers =
        [("turn-context", NodeAnswer::reply(answer)), ("turn-model", NodeAnswer::reply(model))];
    let (node, seen) = node_answering(answers).await;
    Setup { dir, chats, node, seen }
}

impl Setup {
    fn root(&self) -> String {
        self.dir.path().join("repo").to_str().unwrap().to_owned()
    }

    fn write(&self, file: &str, value: Value) {
        std::fs::write(self.dir.path().join(file), value.to_string()).unwrap();
    }

    async fn resolve(
        &self,
        payload: Value,
        config: Value,
        chat: Value,
    ) -> Result<Settings, String> {
        let turn = Turn {
            queue: 1,
            task_id: "t".into(),
            attempt: 1,
            process_id: "p".into(),
            repo_id: "r".into(),
            root_path: self.root(),
            task_type: "chat".into(),
            kind: "chat".into(),
            provider: String::new(),
            timeout_ms: None,
            payload: payload.to_string(),
            config: config.to_string(),
        };
        let ask = Ask::new(turn, chat).unwrap();
        turn_settings::resolve(&self.node, &self.chats, &ask).await
    }

    /// The bodies Node was asked `query` with.
    fn asked(&self, query: &str) -> Vec<Value> {
        let seen = self.seen.lock().unwrap();
        let of = seen.iter().filter(|(path, _)| path.ends_with(&format!("/query/{query}")));
        of.map(|(_, body)| serde_json::from_str(body).unwrap()).collect()
    }
}

/// A chat that already ran on `provider`.
fn chat(root: &str, provider: &str, metadata: Value) -> Value {
    let mut chat = json!({
        "id": "p", "workingDirectory": root, "sdkSessionId": "s1",
        "metadata": { "workspaceId": "r", "provider": provider, "mode": "autopilot" },
    });
    for (key, value) in metadata.as_object().unwrap() {
        chat["metadata"][key] = value.clone();
    }
    chat
}

#[tokio::test]
async fn a_first_message_uses_the_repos_defaults_and_servers() {
    let models = json!([{ "id": "gpt-5", "name": "GPT-5", "supportedReasoningEfforts": ["low", "high"],
        "capabilities": { "supports": { "reasoningEffort": true } } }]);
    let setup = setup(json!({}), models).await;
    setup.write("data/repos/r/preferences.json", json!({ "defaultModels": { "ask": "gpt-5" } }));
    let server = json!({ "type": "stdio", "command": "x", "args": [] });
    setup.write("repo/.vscode/mcp.json", json!({ "servers": { "on": server, "off": server } }));
    let payload = json!({ "kind": "chat", "prompt": "Hi", "mode": "ask", "workspaceId": "r" });

    let config = json!({ "reasoningEffort": "high", "timeoutMs": 7 });
    let settings = setup.resolve(payload.clone(), config, json!({ "id": "p" })).await.unwrap();
    assert_eq!((settings.provider.as_str(), settings.mode.as_str()), ("copilot", "interactive"));
    assert_eq!(settings.model.as_deref(), Some("gpt-5"));
    assert!(settings.model_is_default);
    assert_eq!(settings.reasoning_effort.as_deref(), Some("high"));
    assert_eq!(settings.working_directory, setup.root());
    let servers: Vec<_> = settings.mcp_servers.unwrap().keys().cloned().collect();
    assert_eq!(servers, ["on"]);
    assert_eq!((settings.timeout_ms, settings.idle_timeout_ms), (7.0, 100.0));
    assert!(settings.guard_commands && settings.attended && !settings.pin_warm);
    assert_eq!((settings.session_id, settings.environment_variables), (None, None));
    assert_eq!(settings.codex_base_url, "http://127.0.0.1:8080");

    // A model picked for the message wins; an effort it can't run stops the turn.
    let config = json!({ "model": "gpt-5", "reasoningEffort": "xhigh" });
    let refused = setup.resolve(payload, config, json!({ "id": "p" })).await.unwrap_err();
    assert!(refused.contains("xhigh"), "{refused}");
}

#[tokio::test]
async fn chats_of_other_kinds_run_their_first_turn_once_with_nobody_to_ask() {
    let setup = setup(json!({}), json!([])).await;
    let resolve = |context: Value, mode: &str, config: Value| {
        let payload = json!({ "kind": "chat", "prompt": "Hi", "mode": mode, "workspaceId": "r", "context": context });
        setup.resolve(payload, config, json!({ "id": "p" }))
    };
    let many = json!({ "resolveDiffCommentsMulti": { "files": [] } });
    for (context, mode, ran_as) in [
        (json!({ "commitChat": { "commitHash": "a" } }), "autopilot", "interactive"),
        (json!({ "noteChat": { "notePath": "a.md" } }), "ask", "interactive"),
        (json!({ "noteChat": { "notePath": "a.md" } }), "autopilot", "autopilot"),
        (json!({ "resolveComments": { "commentIds": [] } }), "autopilot", "interactive"),
        (many, "ask", "autopilot"),
        (json!({ "taskGeneration": {} }), "ask", ""),
    ] {
        let settings = resolve(context.clone(), mode, json!({})).await.unwrap();
        assert_eq!(settings.mode, ran_as, "{context}");
        assert!(!settings.keep_warm && !settings.attended, "{context}");
        assert_eq!(settings.guard_commands, ran_as != "autopilot", "{context}");
    }

    // A note chat has a default model of its own.
    let note = || json!({ "noteChat": { "notePath": "a.md" } });
    let model = |config| {
        let settings = resolve(note(), "ask", config);
        async { settings.await.unwrap().model.unwrap() }
    };
    assert_eq!(model(json!({})).await, "claude-sonnet-4.6");
    setup.write("data/repos/r/preferences.json", json!({ "lastModels": { "note": "last" } }));
    assert_eq!(model(json!({})).await, "last");
    let both = json!({ "lastModels": { "note": "last" }, "defaultModels": { "note": "gpt-5", "ask": "o" } });
    setup.write("data/repos/r/preferences.json", both);
    assert_eq!(model(json!({})).await, "gpt-5");
    assert_eq!(model(json!({ "model": "picked" })).await, "picked");
}

#[tokio::test]
async fn a_later_message_continues_the_session_of_its_provider_only() {
    let setup = setup(json!({}), json!([])).await;
    let follow_up = |more: Value| {
        let mut payload =
            json!({ "kind": "chat", "prompt": "More", "mode": "autopilot", "processId": "p" });
        for (key, value) in more.as_object().unwrap() {
            payload[key] = value.clone();
        }
        payload
    };
    let chat = chat(&setup.root(), "copilot", json!({ "orchestrator": true, "model": "gpt-5" }));

    let same = setup.resolve(follow_up(json!({})), json!({ "timeoutMs": 7 }), chat.clone()).await;
    let same = same.unwrap();
    assert_eq!(same.session_id.as_deref(), Some("s1"));
    assert!(!same.strict_resume, "it named no session, so the chat can go on after a failure");
    assert_eq!((same.model.as_deref(), same.model_is_default), (Some("gpt-5"), false));
    assert_eq!(same.timeout_ms, 1000.0, "only a first message has its own limit");
    assert!(same.pin_warm && !same.guard_commands);
    assert_eq!(setup.asked("turn-context")[0]["left"], Value::Null);

    let other = follow_up(json!({ "provider": "claude", "context": { "source": "cron" } }));
    let other = setup.resolve(other, json!({}), chat.clone()).await.unwrap();
    assert_eq!((other.provider.as_str(), other.session_id), ("claude", None));
    assert!(!other.attended, "nobody is there when a timer starts it");
    assert_eq!(setup.asked("turn-context")[1]["left"], "copilot");

    let strict = follow_up(json!({ "resumeSessionId": "s0" }));
    let refused = setup.resolve(strict, json!({}), chat).await.unwrap_err();
    assert_eq!(
        refused,
        "Cannot continue this stopped chat because the saved SDK session changed before execution."
    );
}

#[tokio::test]
async fn an_orchestrator_gets_and_keeps_a_default_compaction_threshold() {
    let limits = json!({ "limits": { "max_context_window_tokens": 100_000 }, "supports": {} });
    let models = json!([{ "id": "gpt-5", "name": "GPT-5", "capabilities": limits }]);
    let setup = setup(json!({}), models).await;
    let chat = chat(&setup.root(), "copilot", json!({ "orchestrator": true, "model": "gpt-5" }));
    let row = json!({ "id": "p", "type": "chat", "promptPreview": "", "fullPrompt": "", "status": "running",
        "startTime": "2026-01-01T00:00:00.000Z", "metadata": chat["metadata"] });
    let database = setup.chats.get().unwrap();
    coc_native_core::store::process_ops::insert_process_json(&database, &row.to_string(), "[]")
        .unwrap();

    let payload = json!({ "kind": "chat", "prompt": "More", "mode": "ask", "processId": "p" });
    let settings = setup.resolve(payload, json!({}), chat).await.unwrap();
    assert_eq!(
        settings.infinite_sessions,
        json!({ "enabled": true, "backgroundCompactionThreshold": 0.5 })
    );
    let saved = coc_native_core::store::process_ops::get_process_json(&database, "p");
    let saved = saved.unwrap().unwrap();
    assert!(saved.contains("50000"), "{saved}");
}

#[tokio::test]
async fn images_need_a_model_that_sees_them_and_leave_nothing_behind() {
    let sees = |vision: bool| json!({ "supports": { "vision": vision } });
    let models = json!([{ "id": "eyes", "capabilities": sees(true) }, { "id": "blind", "capabilities": sees(false) }]);
    let setup = setup(json!({}), models).await;
    let payload = json!({ "kind": "chat", "prompt": "Look", "mode": "ask", "workspaceId": "r", "images": [PIXEL] });
    let run = |model: &str| {
        setup.resolve(payload.clone(), json!({ "model": model }), json!({ "id": "p" }))
    };

    let settings = run("eyes").await.unwrap();
    let dir = settings.attachments_dir.unwrap();
    let file = settings.attachments[0]["path"].as_str().unwrap();
    assert!(std::path::Path::new(file).starts_with(&dir) && std::path::Path::new(file).exists());
    std::fs::remove_dir_all(dir).unwrap();

    for (model, says) in [("blind", "cannot receive image"), ("other", "could not be confirmed")] {
        let refused = run(model).await.unwrap_err();
        assert!(refused.contains(says), "{refused}");
        let asked = setup.asked("turn-context");
        let dir = asked.last().unwrap()["attachmentsDir"].as_str().unwrap();
        assert!(!std::path::Path::new(dir).exists());
    }
}

#[tokio::test]
async fn why_node_cannot_prepare_the_turn_is_told_as_it_is() {
    let setup =
        setup(json!({ "error": "Claude provider is currently disabled." }), json!([])).await;
    let payload =
        json!({ "kind": "chat", "prompt": "Hi", "provider": "claude", "workspaceId": "r" });
    let refused = setup.resolve(payload, json!({}), json!({ "id": "p" })).await.unwrap_err();
    assert_eq!(refused, "Claude provider is currently disabled.");
}

#[tokio::test]
async fn a_sandbox_runs_with_its_own_plugins_only_where_plugins_are_on() {
    let sent = json!([{ "dir": "/a", "providers": ["claude"] }, { "dir": "/b", "providers": ["copilot"] }]);
    let payload = json!({ "kind": "chat", "prompt": "Hi", "workspaceId": "sandbox-1" });
    let on = setup(json!({ "pluginsEnabled": true, "sandboxPlugins": sent }), json!([])).await;
    let settings = on.resolve(payload.clone(), json!({}), json!({ "id": "p" })).await.unwrap();
    assert_eq!(settings.plugin_directories.unwrap(), ["/b"]);

    let off = setup(json!({ "sandboxPlugins": sent }), json!([])).await;
    let refused = off.resolve(payload, json!({}), json!({ "id": "p" })).await.unwrap_err();
    assert_eq!(refused, "Remote sandbox plugins require plugins.enabled on this server");
}
