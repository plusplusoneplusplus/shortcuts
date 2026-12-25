//! With `COC_SERVICE_OWNER_EXTENSION_SERVICE=server` the front answers LLM tool
//! settings and reads the plugin store itself; Node only says which data
//! directory and settings apply. That the answers equal Node's is checked by
//! coc's `test/conformance/rust-front-services.conformance.test.ts`.

use std::convert::Infallible;
use std::path::Path;
use std::sync::{Arc, Mutex};

use bytes::Bytes;
use coc_base::service_owner::ServiceOwners;
use coc_server::rpc::Upstream;
use coc_server::services::{self, Answer, Code, Registry, Route};
use coc_server::stores::Stores;
use http_body_util::{BodyExt, Full};
use hyper::body::Incoming;
use hyper::header::{HeaderMap, HeaderValue, CONTENT_LENGTH, CONTENT_TYPE};
use hyper::{Method, Request, Response};
use hyper_util::rt::TokioIo;
use serde_json::{json, Value};
use tokio::net::TcpListener;

/// The internal calls the fake Node server got: name and body.
type Seen = Arc<Mutex<Vec<(String, Value)>>>;

/// A Node server that knows one repo, `r`.
async fn front(data_dir: &Path, plugins: bool, settings: bool) -> (Registry, Seen) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let seen = Seen::default();
    let (record, data_dir) = (seen.clone(), data_dir.to_str().unwrap().to_owned());
    tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let (record, data_dir) = (record.clone(), data_dir.clone());
            let service = hyper::service::service_fn(move |req: Request<Incoming>| {
                let (record, data_dir) = (record.clone(), data_dir.clone());
                async move {
                    assert_eq!(req.headers()["x-coc-front"], "s");
                    let name = req.uri().path().rsplit('/').next().unwrap().to_owned();
                    let body = req.into_body().collect().await.unwrap().to_bytes();
                    let body: Value = serde_json::from_slice(&body).unwrap();
                    let context = json!({
                        "dataDir": data_dir, "repoFound": body["repoId"] == "r",
                        "pluginsEnabled": plugins, "toolFlags": { "kustoEnabled": true },
                        "cwd": data_dir, "home": data_dir,
                        "tokenStore": {
                            "namespace": data_dir, "file": format!("{data_dir}/secrets.json"),
                            "coordinationDirectory": data_dir, "osStore": false,
                        },
                    });
                    let result = match name.as_str() {
                        "language-servers" => language_servers(&data_dir, &body),
                        "canvas-extension-folders" => canvas_folders(&data_dir, &body),
                        "skill-context" => skill_context(&data_dir, &body),
                        _ => context,
                    };
                    record.lock().unwrap().push((name, body));
                    let answer = json!({ "result": result }).to_string();
                    Ok::<_, Infallible>(Response::new(Full::new(Bytes::from(answer))))
                }
            });
            tokio::spawn(
                hyper::server::conn::http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), service),
            );
        }
    });
    let owners = [("COC_SERVICE_OWNER_EXTENSION_SERVICE".to_owned(), "server".to_owned())];
    let owners = ServiceOwners::from_vars(services::SERVED, owners).unwrap();
    let node = Upstream { addr, secret: HeaderValue::from_static("s") };
    let stores = Stores { settings: settings.then(Default::default), ..Stores::default() };
    (Registry::for_owners(&owners, &node, &stores), seen)
}

/// Repo `r` has the session `s1`; no language server runs for `off`.
fn language_servers(data_dir: &str, body: &Value) -> Value {
    let session = json!({
        "sessionId": "s1", "definitionId": "rust", "displayName": "Rust", "projectRoot": ".",
        "status": "failed", "lastAttemptAt": "2026-01-02T03:04:05.678Z", "restarts": 2,
    });
    json!({
        "dataDir": data_dir, "facts": { "nodePath": "node", "homeDir": data_dir },
        "sessions": if body["repoId"] == "off" { Value::Null } else { json!([session]) },
        "retried": body["retry"] == "s1",
    })
}

fn skill_context(data_dir: &str, body: &Value) -> Value {
    let repo = json!({
        "id": "r", "rootPath": format!("{data_dir}/r"), "disabledSkills": [], "configured": [],
        "extraFolders": [], "enDevVisible": false, "members": [], "projectSkillsOff": [],
        "workspaces": [],
    });
    json!({
        "dataDir": data_dir, "cwd": data_dir, "home": data_dir,
        "bundledDir": format!("{data_dir}/bundled"), "configFile": format!("{data_dir}/config.yaml"),
        "pluginsEnabled": true, "globalExtraFolders": [], "autoDetectDefaultFolders": false,
        "repo": if body["repoId"] == "r" { repo } else { Value::Null },
    })
}

fn canvas_folders(data_dir: &str, body: &Value) -> Value {
    if body["repoId"] == "off" {
        return json!([]);
    }
    json!([
        { "directory": format!("{data_dir}/missing"), "ownerWorkspaceId": "r", "repoRoot": data_dir },
        { "directory": format!("{data_dir}/extensions"), "ownerWorkspaceId": "global" },
    ])
}

async fn refusal(registry: &Registry, method: &str, body: Value) -> (Code, String) {
    match call(registry, method, body.clone()).await {
        Err(Answer::Error(error)) => (error.code, error.message),
        other => panic!("{method} {body}: {other:?}"),
    }
}

async fn call(registry: &Registry, method: &str, body: Value) -> Result<Value, Answer> {
    call_text(registry, method, body.to_string()).await
}

async fn call_text(registry: &Registry, method: &str, body: String) -> Result<Value, Answer> {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(CONTENT_LENGTH, HeaderValue::from(body.len()));
    let uri = format!("/rpc/coc.v1.ExtensionService/{method}").parse().unwrap();
    let peer = "127.0.0.1:5000".parse().unwrap();
    let caller = coc_server::services::Caller { peer, gated: false };
    let route = registry.route(&Method::POST, &uri, &headers, caller);
    let Some(Route::Call(handler, codec)) = route else { panic!("not answered here") };
    match handler(codec, Bytes::from(body)).await {
        Answer::Message(bytes) => Ok(serde_json::from_slice(&bytes).unwrap()),
        other => Err(other),
    }
}

#[tokio::test]
async fn changes_a_repos_llm_tools_and_tells_node() {
    let dir = tempfile::tempdir().unwrap();
    let list = json!({ "kinds": ["EXTENSION_KIND_LLM_TOOL"], "repoId": "r" });
    let update = json!({
        "extension": {
            "kind": "EXTENSION_KIND_LLM_TOOL",
            "llmToolPolicy": { "disabled": ["kusto_query"], "approvalRequired": ["ask_user", "browser"] },
        },
        "updateMask": "llmToolPolicy.disabled,llmToolPolicy.approvalRequired",
        "repoId": "r",
    });

    // The settings files are Node's to write.
    let (registry, _) = front(dir.path(), true, false).await;
    assert_eq!(call(&registry, "UpdateExtension", update.clone()).await, Err(Answer::Decline));

    let (registry, seen) = front(dir.path(), true, true).await;
    assert_eq!(call(&registry, "UpdateExtension", update).await.unwrap(), json!({}));
    let calls = std::mem::take(&mut *seen.lock().unwrap());
    let context = ("extension-context".to_owned(), json!({ "repoId": "r" }));
    let changed = ("repo-preferences-changed".to_owned(), json!({ "workspaceId": "r" }));
    assert_eq!(calls, [context, changed]);
    let saved = std::fs::read_to_string(dir.path().join("repos/r/preferences.json")).unwrap();
    let saved: Value = serde_json::from_str(&saved).unwrap();
    assert_eq!(saved["disabledLlmTools"], json!(["kusto_query"]));

    let answer = call(&registry, "ListExtensions", list).await.unwrap();
    // `ask_user` can never ask for approval.
    let policy = json!({ "disabled": ["kusto_query"], "approvalRequired": ["browser"] });
    assert_eq!(answer["llmToolPolicy"], policy);
    let tools = answer["extensions"].as_array().unwrap();
    let kusto = tools.iter().find(|tool| tool["name"] == "kusto_query").unwrap();
    assert_eq!(kusto.get("enabled"), None);
    // `browser` is hidden while its feature is off.
    assert!(!tools.iter().any(|tool| tool["name"] == "browser"));

    let missing = json!({ "kinds": ["EXTENSION_KIND_LLM_TOOL"], "repoId": "x" });
    let Err(Answer::Error(error)) = call(&registry, "ListExtensions", missing).await else {
        panic!("an unknown repo was listed")
    };
    assert_eq!((error.code, error.message.as_str()), (Code::NotFound, "workspace x not found"));
}

#[tokio::test]
async fn reads_the_plugin_store_for_projects_and_sandboxes() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("plugins")).unwrap();
    let source = json!({ "kind": "github", "host": "github.com", "owner": "o", "repo": "m" });
    let state = json!({
        "marketplaces": [{
            "name": "m", "source": source, "fetchedAt": "2026-01-02T03:04:05.000Z",
            "catalog": [{ "name": "new", "source": { "kind": "path", "path": "new" } }],
        }],
    });
    std::fs::write(dir.path().join("plugins/state.json"), state.to_string()).unwrap();

    let (registry, _) = front(dir.path(), true, false).await;
    let answer = call(&registry, "ListExtensions", json!({ "available": true })).await.unwrap();
    let ids: Vec<_> = answer["extensions"].as_array().unwrap().iter().map(|e| &e["id"]).collect();
    assert_eq!(ids, ["plugin:global@coc", "plugin:new@m", "marketplace:m"]);
    // A sandbox that came with none of its own has this server's.
    let list = json!({ "kinds": ["EXTENSION_KIND_PLUGIN"], "projectId": "sandbox-1" });
    let answer = call(&registry, "ListExtensions", list).await.unwrap();
    let ids: Vec<_> = answer["extensions"].as_array().unwrap().iter().map(|e| &e["id"]).collect();
    assert_eq!(ids, ["plugin:global@coc"]);
    let off = json!({
        "extension": { "id": "plugin:global@coc", "projectSetting": "EXTENSION_SETTING_OFF" },
        "updateMask": "projectSetting", "projectId": "sandbox-1",
    });
    let answer = call(&registry, "UpdateExtension", off).await.unwrap();
    assert_eq!(answer["extension"]["projectSetting"], "EXTENSION_SETTING_OFF");

    let (registry, _) = front(dir.path(), false, false).await;
    let Err(Answer::Error(error)) = call(&registry, "ListExtensions", json!({})).await else {
        panic!("plugins were listed while they are off")
    };
    assert_eq!(error.code, Code::FailedPrecondition);
}

/// The error comes before any request to GitHub, with or without other accounts.
#[tokio::test]
async fn a_download_never_replaces_the_chosen_account() {
    let dir = tempfile::tempdir().unwrap();
    let account = |id: &str, login: &str| {
        json!({
            "id": id, "provider": "github", "host": "github.com", "login": login,
            "source": "oauth",
            "addedAt": "2026-01-01T00:00:00.000Z",
        })
    };
    let accounts = json!({
        "version": 1,
        "accounts": [account("a1", "chosen"), account("a2", "other")],
        "defaults": { "github.com": "chosen" }, "rules": [], "bindings": [],
    });
    std::fs::write(dir.path().join("accounts.json"), accounts.to_string()).unwrap();
    let (registry, _) = front(dir.path(), true, false).await;
    for kind in ["EXTENSION_KIND_PLUGIN", "EXTENSION_KIND_MARKETPLACE"] {
        let request = json!({ "kind": kind, "source": "o/private" });
        let Err(Answer::Error(error)) = call(&registry, "InstallExtension", request).await else {
            panic!("installed without the chosen account")
        };
        assert_eq!(error.code, Code::FailedPrecondition, "{}", error.message);
        assert!(error.message.contains("\"chosen\" (its token is missing"), "{}", error.message);
    }
    assert!(!dir.path().join("plugins/state.json").exists());
}

#[tokio::test]
async fn saves_language_servers_and_tells_node() {
    let dir = tempfile::tempdir().unwrap();
    let (registry, seen) = front(dir.path(), true, false).await;
    // As text: `json!` would sort the settings.
    let definition = r#"{"id":"echo","displayName":"Echo","languageIds":["plaintext"],
        "filePatterns":["**/*.txt"],"command":"node","args":[],"rootMarkers":[],
        "settings":{"z":1,"a":{"c":2,"b":3}}}"#;
    let body = format!(
        r#"{{"repoId":"r","languageServers":{{"definitions":[{definition}],"disabled":["go"]}}}}"#
    );
    let answer = call_text(&registry, "UpdateLanguageServers", body).await.unwrap();
    let servers = &answer["languageServers"];
    assert_eq!((&servers["status"], &servers["disabled"]), (&json!("ok"), &json!(["go"])));
    assert_eq!(
        servers["sessions"],
        json!([{
            "id": "s1", "definitionId": "rust", "displayName": "Rust", "projectRoot": ".",
            "status": "failed", "lastAttemptAt": "2026-01-02T03:04:05.678Z",
        }])
    );
    let calls: Vec<_> = seen.lock().unwrap().iter().map(|(name, _)| name.clone()).collect();
    assert_eq!(calls, ["language-servers", "language-servers-changed", "language-servers"]);
    let file = dir.path().join("repos/r/language-servers.json");
    let saved = std::fs::read_to_string(&file).unwrap();
    let (z, a) = (saved.find("\"z\"").unwrap(), saved.find("\"a\"").unwrap());
    let (c, b) = (saved.find("\"c\"").unwrap(), saved.find("\"b\"").unwrap());
    assert!(z < a && a < c && c < b, "the settings keep their order: {saved}");

    // Only what the mask names changes, and a refused save changes nothing.
    let paths = json!({
        "repoId": "r", "languageServers": { "searchPaths": ["~/bin"] }, "updateMask": "searchPaths",
    });
    let answer = call(&registry, "UpdateLanguageServers", paths).await.unwrap();
    assert_eq!(answer["languageServers"]["disabled"], json!(["go"]));
    let saved = std::fs::read_to_string(&file).unwrap();
    seen.lock().unwrap().clear();
    let invalid = json!({ "repoId": "r", "languageServers": { "definitions": [{ "id": "x" }] } });
    let (code, message) = refusal(&registry, "UpdateLanguageServers", invalid).await;
    assert_eq!(
        (code, message.as_str()),
        (Code::InvalidArgument, "Invalid language-server configuration")
    );
    let unknown = json!({ "updateMask": "status,sessions" });
    let (_, message) = refusal(&registry, "UpdateLanguageServers", unknown).await;
    assert_eq!(message, "cannot update status, sessions");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), saved);
    assert!(seen.lock().unwrap().iter().all(|(name, _)| name == "language-servers"));
}

#[tokio::test]
async fn restarts_a_session_in_node() {
    let dir = tempfile::tempdir().unwrap();
    let (registry, seen) = front(dir.path(), true, false).await;
    let session = |repo: &str, id: &str| json!({ "repoId": repo, "sessionId": id });
    let answer = call(&registry, "RetryLanguageServer", session("r", "s1")).await.unwrap();
    assert_eq!(answer["languageServers"]["sessions"][0]["id"], "s1");
    let asked = ("language-servers".to_owned(), json!({ "repoId": "r", "retry": "s1" }));
    assert_eq!(*seen.lock().unwrap(), [asked]);
    for (request, code, message) in [
        (session("r", "s2"), Code::NotFound, "Language-server session was not found"),
        (session("off", "s1"), Code::Unavailable, "Language-server runtime is unavailable"),
        (session("r", ""), Code::InvalidArgument, "sessionId is required"),
        (session("", "s1"), Code::InvalidArgument, "repo_id is required"),
    ] {
        let refused = refusal(&registry, "RetryLanguageServer", request).await;
        assert_eq!(refused, (code, message.to_owned()));
    }
    let install = json!({ "repoId": "r", "definitionId": "no-such-server" });
    let (code, message) = refusal(&registry, "InstallLanguageServer", install).await;
    assert_eq!(code, Code::InvalidArgument);
    assert_eq!(message, "CoC cannot install this language server on this machine");
}

#[tokio::test]
async fn lists_the_canvas_extensions_of_nodes_folders() {
    let dir = tempfile::tempdir().unwrap();
    let extension = dir.path().join("extensions/viewer");
    std::fs::create_dir_all(&extension).unwrap();
    std::fs::write(extension.join("extension.mjs"), "").unwrap();
    std::fs::write(extension.join("package.json"), r#"{"description":" Shows "}"#).unwrap();
    let (registry, _) = front(dir.path(), true, false).await;
    let list = |repo: &str| json!({ "kinds": ["EXTENSION_KIND_CANVAS_EXTENSION"], "repoId": repo });
    let answer = call(&registry, "ListExtensions", list("r")).await.unwrap();
    assert_eq!(
        answer,
        json!({ "extensions": [{
            "id": "canvas-extension:global:viewer", "kind": "EXTENSION_KIND_CANVAS_EXTENSION",
            "name": "viewer", "description": "Shows",
            "installed": true, "supported": true, "enabled": true,
        }] })
    );
    assert_eq!(call(&registry, "ListExtensions", list("off")).await.unwrap(), json!({}));
    let (code, _) = refusal(&registry, "ListExtensions", list("")).await;
    assert_eq!(code, Code::InvalidArgument);
}

#[tokio::test]
async fn installs_deletes_and_turns_off_skills_and_tells_node() {
    let dir = tempfile::tempdir().unwrap();
    let write = |file: &str, text: &str| {
        let file = dir.path().join(file);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    };
    write("bundled/cron/SKILL.md", "---\nname: cron\ndescription: B\n---\nBody");
    write("config.yaml", "parallel: 3\n");
    let (registry, seen) = front(dir.path(), true, true).await;
    let told = |seen: &Seen| {
        let calls = std::mem::take(&mut *seen.lock().unwrap());
        calls.iter().filter(|(name, _)| name == "skills-changed").count()
    };

    let install = json!({ "kind": "EXTENSION_KIND_SKILL", "source": "bundled" });
    let answer = call(&registry, "InstallExtension", install).await.unwrap();
    assert_eq!(
        answer["results"],
        json!([{ "name": "cron", "action": "INSTALL_ACTION_INSTALLED" }])
    );
    assert_eq!(told(&seen), 1);
    let list = json!({ "kinds": ["EXTENSION_KIND_SKILL"], "repoId": "r" });
    let answer = call(&registry, "ListExtensions", list).await.unwrap();
    assert_eq!(answer["extensions"][0]["id"], "skill:cron");
    assert_eq!(told(&seen), 0);

    let off = json!({
        "extension": { "id": "skill:cron", "globalSetting": "EXTENSION_SETTING_OFF" },
        "updateMask": "globalSetting",
    });
    let answer = call(&registry, "UpdateExtension", off).await.unwrap();
    assert_eq!(answer["extension"]["globalSetting"], "EXTENSION_SETTING_OFF");
    let saved = std::fs::read_to_string(dir.path().join("preferences.json")).unwrap();
    let saved: Value = serde_json::from_str(&saved).unwrap();
    assert_eq!(saved, json!({ "globalDisabledSkills": ["cron"] }));

    let folder = json!({ "kind": "EXTENSION_KIND_SKILL_FOLDER", "source": "/x" });
    call(&registry, "InstallExtension", folder).await.unwrap();
    let detect = json!({
        "extension": { "autoDetect": "EXTENSION_SETTING_ON" }, "updateMask": "autoDetect",
    });
    call(&registry, "UpdateExtension", detect).await.unwrap();
    assert_eq!(told(&seen), 2);
    let saved = std::fs::read_to_string(dir.path().join("config.yaml")).unwrap();
    let skills = "skills:\n  globalExtraFolders:\n    - /x\n  autoDetectDefaultFolders: true\n";
    assert_eq!(saved, format!("parallel: 3\n{skills}"));

    call(&registry, "DeleteExtension", json!({ "id": "skill:cron" })).await.unwrap();
    assert!(!dir.path().join("skills/cron").exists());
    assert_eq!(told(&seen), 1);
    let (code, _) =
        refusal(&registry, "GetExtension", json!({ "id": "skill:cron", "repoId": "x" })).await;
    assert_eq!(code, Code::NotFound);
}

/// The chat database and the settings files are Node's to write.
#[tokio::test]
async fn leaves_skill_settings_to_node_while_it_owns_their_stores() {
    let dir = tempfile::tempdir().unwrap();
    let (registry, _) = front(dir.path(), true, false).await;
    let off = |path: &str, repo: &str| json!({ "extension": { "id": "skill:b" }, "updateMask": path, "repoId": repo });
    for (method, body) in [
        ("UpdateExtension", off("globalSetting", "")),
        ("UpdateExtension", off("repoSetting", "r")),
        ("InstallExtension", json!({ "kind": "EXTENSION_KIND_SKILL_FOLDER", "source": "/x" })),
        ("DeleteExtension", json!({ "id": "skill-folder:/x", "repoId": "r" })),
    ] {
        let answer = call(&registry, method, body.clone()).await;
        assert_eq!(answer, Err(Answer::Decline), "{method} {body}");
    }
    assert!(!dir.path().join("preferences.json").exists());
}
