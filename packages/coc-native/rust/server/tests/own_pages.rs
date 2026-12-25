//! What the settings, pull request, terminal and editor pages get when no Node
//! server runs: each asks this process, which answers in Node's place.

use std::path::Path;
use std::sync::Arc;

use bytes::Bytes;
use coc_base::service_owner::ServiceOwners;
use coc_base::store_owner::StoreOwners;
use coc_native_core::store::process_ops::{
    get_workspaces_json, register_workspace_json, update_workspace_json,
};
use coc_server::own_answers::OwnAnswers;
use coc_server::rpc::{self, Upstream};
use coc_server::services::pull_request_actions::pull_request_scope;
use coc_server::services::{self, Answer, Caller, Registry, Route};
use coc_server::stores::Stores;
use coc_server::without_node::stand_in;
use hyper::header::{HeaderMap, HeaderValue, CONTENT_LENGTH, CONTENT_TYPE};
use hyper::Method;
use serde_json::{json, Value};

const REMOTE: &str = "https://github.com/example/repo.git";

struct Setup {
    dir: tempfile::TempDir,
    stores: Stores,
    /// Where this process answers in Node's place.
    node: Upstream,
    services: Registry,
}

/// A server with `config` and the repo `r`, whose record names no remote.
async fn setup(config: Value) -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let data = dir.path().to_str().unwrap().to_owned();
    let repo = dir.path().join("repo");
    for args in [&["init", "-q", "."][..], &["remote", "add", "origin", REMOTE]] {
        std::fs::create_dir_all(&repo).unwrap();
        let git = std::process::Command::new("git").args(args).current_dir(&repo).status();
        assert!(git.unwrap().success());
    }
    let file = dir.path().join("config.yaml");
    std::fs::write(&file, config.to_string()).unwrap();
    let stores = Stores::for_owners(&StoreOwners::from_env(|_| Some("server".to_owned())).unwrap());
    stores.settings.as_ref().unwrap().open(file.to_str().unwrap(), None).unwrap();
    let chats = stores.chats.as_ref().unwrap();
    chats.open(&data).unwrap();
    let workspace = json!({ "id": "r", "name": "Repo", "rootPath": repo });
    register_workspace_json(&chats.get().unwrap(), &workspace.to_string()).unwrap();
    // As installed: the package `coc` with its `dist`.
    let dist = dir.path().join("coc").join("dist");
    std::fs::create_dir_all(&dist).unwrap();
    let place = (data, file.to_str().unwrap().to_owned());
    let (host, build) = ("127.0.0.1".to_owned(), Default::default());
    let own = OwnAnswers::new(stores.clone(), Arc::default(), place, host, &dist, build).unwrap();
    let own = Arc::new(own);
    let addr = stand_in(Arc::clone(&own)).await.unwrap();
    let node = Upstream { addr, secret: HeaderValue::from_static("s") };
    own.start_extensions("a-node".as_ref(), false).await;
    stores.language_servers.as_ref().unwrap().connect(&node);
    let owners = ["EXTENSION_SERVICE", "GIT_SERVICE"]
        .map(|name| (format!("COC_SERVICE_OWNER_{name}"), "server".to_owned()));
    let owners = ServiceOwners::from_vars(services::SERVED, owners).unwrap();
    let services = Registry::for_owners(&owners, &node, &stores);
    Setup { dir, stores, node, services }
}

impl Setup {
    async fn ask(&self, name: &str, body: Value) -> Value {
        rpc::query(&self.node, name, &body).await.unwrap()
    }

    async fn call(&self, method: &str, body: Value) -> Result<Value, String> {
        let body = body.to_string();
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(CONTENT_LENGTH, HeaderValue::from(body.len()));
        let uri = format!("/rpc/coc.v1.{method}").parse().unwrap();
        let caller = Caller { peer: "127.0.0.1:5000".parse().unwrap(), gated: false };
        let route = self.services.route(&Method::POST, &uri, &headers, caller);
        let Some(Route::Call(handler, codec)) = route else { panic!("not answered here") };
        match handler(codec, Bytes::from(body)).await {
            Answer::Message(bytes) => Ok(serde_json::from_slice(&bytes).unwrap()),
            Answer::Error(error) => Err(error.message),
            Answer::Decline => Err("left to Node".into()),
        }
    }

    async fn providers(&self) -> Vec<Value> {
        let asked = json!({ "kinds": ["EXTENSION_KIND_PROVIDER"], "checkSdk": true });
        let mut listed = self.call("ExtensionService/ListExtensions", asked).await.unwrap();
        serde_json::from_value(listed["extensions"].take()).unwrap()
    }
}

fn same(path: &Value, expected: &Path) -> bool {
    Path::new(path.as_str().unwrap()) == expected
}

#[tokio::test]
async fn a_repos_tools_and_worktrees_follow_the_settings() {
    let off = setup(json!({ "kusto": { "enabled": false } })).await;
    let on = setup(json!({
        "kusto": { "enabled": true }, "features": { "gitWorktreeExecution": true },
    }))
    .await;
    let tools = json!({ "kinds": ["EXTENSION_KIND_LLM_TOOL"], "repoId": "r" });
    for (setup, kusto) in [(&off, false), (&on, true)] {
        let listed = setup.call("ExtensionService/ListExtensions", tools.clone()).await.unwrap();
        let listed = listed["extensions"].as_array().unwrap();
        assert_eq!(listed.iter().any(|tool| tool["name"] == "kusto_query"), kusto);
        let worktrees = setup.ask("git-worktrees", json!({})).await;
        assert_eq!(worktrees["enabled"], kusto);
        let listed = setup.call("GitService/ListWorktrees", json!({ "repoId": "r" })).await;
        assert_eq!(listed, Ok(json!({})));
    }
    let unknown = json!({ "kinds": ["EXTENSION_KIND_LLM_TOOL"], "repoId": "x" });
    let refused = on.call("ExtensionService/ListExtensions", unknown).await;
    assert_eq!(refused, Err("workspace x not found".into()));
}

#[tokio::test]
async fn a_repos_pull_requests_are_those_of_its_remote() {
    let setup = setup(json!({})).await;
    let scope = pull_request_scope(&setup.node, "r").await.unwrap().unwrap();
    let context = scope.accounts.context.unwrap();
    assert_eq!((context.remote_url.as_str(), context.repo_id.as_deref()), (REMOTE, Some("r")));
    assert_eq!(scope.storage_origin_id, "gh_example_repo");
    assert_eq!(Path::new(&scope.local_path), setup.dir.path().join("repo"));
    // Found in the checkout, and kept.
    let database = setup.stores.chats.as_ref().unwrap().get().unwrap();
    let repos: Value = serde_json::from_str(&get_workspaces_json(&database).unwrap()).unwrap();
    assert_eq!(repos[0]["remoteUrl"], REMOTE);
    assert!(pull_request_scope(&setup.node, "x").await.unwrap().is_none());
}

#[tokio::test]
async fn terminals_and_dictation_follow_the_settings() {
    let voice = json!({ "enabled": true, "language": "de" });
    let on = setup(json!({ "terminal": { "enabled": true }, "voice": voice })).await;
    let answer = on.ask("terminal-context", json!({ "repoId": "r" })).await;
    assert_eq!(answer["enabled"], true);
    assert!(same(&answer["rootPath"], &on.dir.path().join("repo")));
    let answer = on.ask("terminal-context", json!({ "repoId": "x" })).await;
    assert_eq!(answer["rootPath"], Value::Null);
    let answer = on.ask("voice-context", json!({})).await;
    assert_eq!(answer["config"]["language"], "de");
    assert!(same(&answer["dataDir"], on.dir.path()));

    let off = setup(json!({ "terminal": { "enabled": false } })).await;
    let answer = off.ask("terminal-context", json!({ "repoId": "r" })).await;
    assert_eq!(answer["enabled"], false);
}

#[tokio::test]
async fn language_servers_are_listed_with_what_coc_ships() {
    let limits = json!({ "maxSessions": 7, "maxSessionsPerWorkspace": 3 });
    let setup = setup(json!({ "languageServers": limits })).await;
    let shipped = setup.dir.path().join("coc").join("node_modules").join("a").join("cli.mjs");
    std::fs::create_dir_all(shipped.parent().unwrap()).unwrap();
    std::fs::write(&shipped, "").unwrap();
    let body = json!({ "repoId": "r", "bundled": ["a/cli.mjs", "b/cli.mjs"] });
    let answer = setup.ask("language-server-context", body).await;
    assert_eq!(
        (&answer["maxSessions"], &answer["maxSessionsPerWorkspace"]),
        (&json!(7), &json!(3))
    );
    assert_eq!(answer["facts"]["nodePath"], "a-node");
    let bundled = answer["facts"]["bundled"].as_object().unwrap();
    assert_eq!(bundled.len(), 1);
    assert!(same(&bundled["a/cli.mjs"], &shipped));

    let listed = setup.call("ExtensionService/GetLanguageServers", json!({ "repoId": "r" })).await;
    assert!(listed.unwrap()["languageServers"]["effective"].as_array().unwrap().len() > 1);
}

#[tokio::test]
async fn the_providers_are_listed_and_their_install_is_followed() {
    let config = json!({
        "defaultProvider": "claude",
        "claude": { "enabled": true }, "freehand": { "enabled": true },
        "codex": { "enabled": false },
    });
    let setup = setup(config).await;
    let listed = setup.providers().await;
    let ids: Vec<&Value> = listed.iter().map(|provider| &provider["id"]).collect();
    assert_eq!(ids, ["provider:copilot", "provider:codex", "provider:claude", "provider:freehand"]);
    let agent = |id: usize| &listed[id]["agentProvider"];
    assert_eq!((&agent(0)["available"], &agent(0)["locked"]), (&json!(true), &json!(true)));
    // Off, but the check looked for it, on this computer.
    assert_eq!(listed[1].get("enabled"), None);
    assert_eq!(agent(1).get("unavailableReason"), None);
    assert!(agent(1)["sdkAvailable"] == true || agent(1)["sdkError"].is_string());
    assert_eq!(listed[2]["enabled"], true);
    assert_eq!(agent(2).get("available"), None);
    let why = agent(2)["unavailableReason"].as_str().unwrap();
    assert!(why.starts_with("Claude Code is not installed"), "{why}");
    assert_eq!(agent(2)["installStatus"], "not-installed");
    let why = agent(3)["unavailableReason"].as_str().unwrap();
    assert!(why.contains("runs without Node, which Freehand still needs"), "{why}");

    let plan = setup.ask("provider-install", json!({ "provider": "claude" })).await;
    assert!(plan["spec"].as_str().unwrap().starts_with("@anthropic-ai/claude-agent-sdk-"));
    assert!(same(&plan["folder"], &setup.dir.path().join("coc")));
    assert_eq!(plan["status"], "not-installed");
    let refused = json!({ "kind": "EXTENSION_KIND_PROVIDER", "source": "other" });
    let refused = setup.call("ExtensionService/InstallExtension", refused).await;
    assert_eq!(refused, Err("Unknown provider: other. Known providers: codex, claude".into()));

    for (state, plan) in [
        (json!({ "status": "installing" }), "installing"),
        // It can be tried again.
        (json!({ "status": "install-failed", "error": "no network" }), "not-installed"),
    ] {
        let body = json!({ "provider": "claude", "state": state.to_string() });
        assert!(rpc::send_event(&setup.node, "provider-install", &body).await);
        let listed = setup.providers().await;
        let claude = &listed[2]["agentProvider"];
        assert_eq!(claude["installStatus"], state["status"]);
        assert_eq!(claude.get("installError"), state.get("error"));
        let next = setup.ask("provider-install", json!({ "provider": "claude" })).await;
        assert_eq!(next["status"], plan);
    }
}

#[tokio::test]
async fn a_repos_mcp_servers_are_listed_with_their_state() {
    // Freehand's sign-ins are not CoC's to read.
    let setup = setup(json!({ "defaultProvider": "freehand" })).await;
    let folder = setup.dir.path().join("repo").join(".vscode");
    std::fs::create_dir_all(&folder).unwrap();
    let mine = json!({ "type": "http", "url": "http://127.0.0.1:1/mcp" });
    std::fs::write(folder.join("mcp.json"), json!({ "servers": { "mine": mine } }).to_string())
        .unwrap();
    // Only it is connected to, not what this computer's user has.
    let database = setup.stores.chats.as_ref().unwrap().get().unwrap();
    let only = json!({ "enabledMcpServers": ["mine"] }).to_string();
    update_workspace_json(&database, "r", &only, &["enabledMcpServers".to_owned()]).unwrap();
    for (discover, status) in [(false, "unknown"), (true, "err")] {
        let asked = json!({
            "kinds": ["EXTENSION_KIND_MCP_SERVER"], "repoId": "r", "discoverTools": discover,
        });
        let listed = setup.call("ExtensionService/ListExtensions", asked).await.unwrap();
        let all = listed["extensions"].as_array().unwrap();
        let mine = all.iter().find(|server| server["name"] == "mine").unwrap();
        assert_eq!(mine["mcp"]["status"], status, "{mine}");
        assert_eq!(mine["mcp"]["discoveryError"].is_string(), discover);
    }
    let setup = setup.ask("mcp-sign-in", json!({ "launch": true })).await;
    assert_eq!((&setup["copilot"], setup.get("launch")), (&json!(false), None));
}
