//! The plugin store's operations, replayed against what coc's
//! `PluginService` and `GitHubSource` did (`fixtures/plugin_store/`): each
//! step's answer, the GitHub requests it makes, `state.json` and every file.
//!
//! The replay is Unix only: recorded paths use `/`, and the trees hold
//! symlinks and executables.
#![cfg(unix)]

use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::Mutex;

use base64::Engine as _;
use coc_native_core::plugins::github::{http_get, HttpAnswer, PluginHost, RepoToken};
use coc_native_core::plugins::store::{Context, PluginStore};
use coc_native_core::plugins::{Json, PluginError, PluginErrorKind};
use serde_json::Value;

/// Answers with a step's recorded requests, and notes what was asked.
struct Replay<'a> {
    tokens: &'a Value,
    requests: &'a [Value],
    asked: Mutex<Vec<(String, BTreeMap<String, String>)>>,
}

impl PluginHost for Replay<'_> {
    fn token(&self, remote_url: &str) -> Result<RepoToken, PluginError> {
        let field = |key: &str| self.tokens[remote_url][key].as_str().map(str::to_owned);
        Ok(RepoToken { token: field("token"), login: field("login") })
    }

    fn get(&self, url: &str, headers: &[(&str, String)]) -> Result<HttpAnswer, PluginError> {
        let headers = headers.iter().map(|(k, v)| ((*k).to_owned(), v.clone())).collect();
        self.asked.lock().unwrap().push((url.to_owned(), headers));
        let found = self.requests.iter().find(|r| r["url"] == url);
        let found = found.unwrap_or_else(|| panic!("not requested before: {url}"));
        let body = base64::engine::general_purpose::STANDARD
            .decode(found["body"].as_str().unwrap())
            .unwrap();
        Ok(HttpAnswer { status: found["status"].as_u64().unwrap() as u16, body: Some(body) })
    }
}

fn snapshot(dir: &Path, rel: &str, out: &mut Vec<String>) {
    let Ok(entries) = fs::read_dir(dir.join(rel)) else { return };
    let mut names: Vec<String> =
        entries.map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    names.sort();
    for name in names {
        let at = if rel.is_empty() { name } else { format!("{rel}/{name}") };
        let full = dir.join(&at);
        let meta = fs::symlink_metadata(&full).unwrap();
        if ["state.json", "state.lock", "tmp"].contains(&at.as_str()) {
            continue;
        } else if meta.is_dir() {
            snapshot(dir, &at, out);
        } else if meta.is_symlink() {
            out.push(format!("{at} -> {}", fs::read_link(&full).unwrap().display()));
        } else {
            let mode = if meta.permissions().mode() & 0o111 != 0 { 'x' } else { '-' };
            out.push(format!("{at} {mode} {}", fs::read_to_string(&full).unwrap()));
        }
    }
}

fn error_name(error: &PluginError) -> &'static str {
    match error.kind {
        PluginErrorKind::Input => "PluginInputError",
        PluginErrorKind::NotFound => "PluginNotFoundError",
        PluginErrorKind::Access { .. } => "PluginSourceAccessError",
        _ => "Error",
    }
}

#[test]
fn replays_the_typescript_plugin_service() {
    let golden =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/plugin_store/golden.json");
    let text = fs::read_to_string(golden).unwrap();
    let ordered = Json::parse(&text).unwrap();
    let scenarios: Vec<Value> = serde_json::from_str(&text).unwrap();
    for (at, scenario) in scenarios.iter().enumerate() {
        let temp = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(temp.path()).unwrap();
        let root_text = root.to_str().unwrap();
        for (file, content) in scenario["files"].as_object().unwrap() {
            let file = root.join(file);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, content.as_str().unwrap()).unwrap();
        }
        let plugins = root.join("plugins");
        let store = PluginStore::new(plugins.to_str().unwrap());
        let ordered_steps = ordered.as_array().unwrap()[at].get("steps").unwrap();
        for (number, step) in scenario["steps"].as_array().unwrap().iter().enumerate() {
            let op = step["op"].as_str().unwrap();
            let what = format!("{} #{number} {op} {}", scenario["name"], step["args"]);
            let requests = step["requests"].as_array().unwrap();
            let host = Replay { tokens: &scenario["tokens"], requests, asked: Mutex::default() };
            let args = Json::parse(&step["args"].to_string().replace("<ROOT>", root_text)).unwrap();
            let cwd = std::env::current_dir().unwrap();
            let context = Context {
                host: &host,
                cwd: cwd.to_str().unwrap(),
                home: "/home/u",
                now: "2026-12-12T00:00:00.000Z",
            };
            let unsub = |text: String| text.replace(root_text, "<ROOT>");
            let expected = ordered_steps.as_array().unwrap()[number].get("result").unwrap();
            match store.run(op, &args, &context) {
                Ok(value) => {
                    let expected = expected.get("ok").map(Json::stringify);
                    assert_eq!(Some(unsub(value.stringify())), expected, "{what}");
                }
                Err(error) => {
                    assert_eq!(step["result"]["error"], unsub(error.message.clone()), "{what}");
                    assert_eq!(step["result"]["name"], error_name(&error), "{what}");
                }
            }
            let mut asked = host.asked.into_inner().unwrap();
            asked.sort();
            let recorded: Vec<(String, BTreeMap<String, String>)> = requests
                .iter()
                .map(|r| {
                    let headers = serde_json::from_value(r["headers"].clone()).unwrap();
                    (r["url"].as_str().unwrap().to_owned(), headers)
                })
                .collect();
            assert_eq!(asked, recorded, "{what}");
            let state = fs::read_to_string(plugins.join("state.json")).ok().map(unsub);
            assert_eq!(state.as_deref(), step["state"].as_str(), "{what}");
            let mut files = Vec::new();
            snapshot(&plugins, "", &mut files);
            let files: Vec<String> = files.into_iter().map(unsub).collect();
            assert_eq!(serde_json::json!(files), step["files"], "{what}");
            // Nothing half-downloaded stays behind, whatever the outcome.
            let left = fs::read_dir(plugins.join("tmp")).map_or(0, Iterator::count);
            assert_eq!(left, 0, "{what}");
        }
    }
}

/// Serves one marketplace, `acme/market`, from the recorded answers.
fn recorded(scenario: &str, step: usize) -> (Value, Vec<Value>) {
    let golden =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/plugin_store/golden.json");
    let all: Vec<Value> = serde_json::from_str(&fs::read_to_string(golden).unwrap()).unwrap();
    let found = all.into_iter().find(|s| s["name"] == scenario).unwrap();
    let requests = found["steps"][step]["requests"].as_array().unwrap().clone();
    (found["tokens"].clone(), requests)
}

fn run(
    store: &PluginStore,
    host: &dyn PluginHost,
    op: &str,
    args: Value,
) -> Result<Json, PluginError> {
    let context = Context { host, cwd: "/", home: "/", now: "2026-12-12T00:00:00.000Z" };
    store.run(op, &Json::parse(&args.to_string()).unwrap(), &context)
}

#[test]
fn installing_the_same_commit_again_keeps_the_installed_files() {
    let temp = tempfile::tempdir().unwrap();
    let store = PluginStore::new(temp.path().to_str().unwrap());
    let (tokens, requests) = recorded("direct", 0);
    let host = Replay { tokens: &tokens, requests: &requests, asked: Mutex::default() };
    let args = serde_json::json!({ "spec": "acme/mono:tools/mono#feature/x" });
    let plugin = run(&store, &host, "install", args.clone()).unwrap();
    let error = run(&store, &host, "install", args).unwrap_err();
    assert!(error.message.contains("already installed"));
    let dir = plugin.get("dir").and_then(Json::as_str).unwrap();
    assert!(Path::new(dir).join("commands/go.md").exists());
}

/// Each store stands for another process: they share nothing but the folder.
#[test]
fn changes_from_several_stores_are_all_kept() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("plugins");
    std::thread::scope(|scope| {
        for number in 0..16 {
            let folder = temp.path().join(format!("p{number}"));
            fs::create_dir_all(folder.join("commands")).unwrap();
            fs::write(folder.join("commands/go.md"), "go").unwrap();
            let root = root.to_str().unwrap();
            scope.spawn(move || {
                let host = Replay { tokens: &Value::Null, requests: &[], asked: Mutex::default() };
                let args = serde_json::json!({ "spec": folder });
                run(&PluginStore::new(root), &host, "install", args).unwrap();
            });
        }
    });
    let state: Value =
        serde_json::from_str(&fs::read_to_string(root.join("state.json")).unwrap()).unwrap();
    assert_eq!(state["plugins"].as_array().unwrap().len(), 16);
}

#[test]
fn refuses_a_catalog_commit_that_is_not_hex() {
    let temp = tempfile::tempdir().unwrap();
    let market = temp.path().join("market");
    fs::create_dir_all(&market).unwrap();
    let source =
        serde_json::json!({ "source": "github", "repo": "acme/mono", "sha": "../../../../x" });
    let catalog =
        serde_json::json!({ "name": "bad", "plugins": [{ "name": "p", "source": source }] });
    fs::write(market.join("marketplace.json"), catalog.to_string()).unwrap();
    let store = PluginStore::new(temp.path().join("plugins").to_str().unwrap());
    let host = Replay { tokens: &Value::Null, requests: &[], asked: Mutex::default() };
    run(&store, &host, "addMarketplace", serde_json::json!({ "spec": market })).unwrap();
    for (op, args) in [("install", "spec"), ("preview", "id")] {
        let error = run(&store, &host, op, serde_json::json!({ args: "p@bad" })).unwrap_err();
        assert_eq!(error.kind, PluginErrorKind::Input, "{op}");
    }
}

#[test]
fn a_repo_over_the_size_limit_is_refused() {
    struct Large;
    impl PluginHost for Large {
        fn token(&self, _: &str) -> Result<RepoToken, PluginError> {
            Ok(RepoToken::default())
        }
        fn get(&self, _: &str, headers: &[(&str, String)]) -> Result<HttpAnswer, PluginError> {
            assert!(headers.iter().all(|(name, _)| *name != "Authorization"));
            Ok(HttpAnswer { status: 200, body: None })
        }
    }
    let temp = tempfile::tempdir().unwrap();
    let store = PluginStore::new(temp.path().to_str().unwrap());
    let args = serde_json::json!({
        "source": { "host": "github.com", "owner": "o", "repo": "r", "sha": "a".repeat(40) },
        "dir": temp.path().join("out"),
    });
    let error = run(&store, &Large, "download", args).unwrap_err();
    assert_eq!(error.message, "o/r is larger than 256 MB");
}

/// Answers each connection with the next reply; gives back the requests.
fn serve(replies: Vec<String>) -> (u16, std::thread::JoinHandle<Vec<String>>) {
    use std::io::{BufRead, BufReader, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let served = std::thread::spawn(move || {
        let answer = |reply: String| {
            let (mut stream, _) = listener.accept().unwrap();
            let lines = BufReader::new(stream.try_clone().unwrap()).lines();
            let request: Vec<String> =
                lines.map(Result::unwrap).take_while(|line| !line.is_empty()).collect();
            stream.write_all(reply.as_bytes()).unwrap();
            request.join("\n").to_lowercase()
        };
        replies.into_iter().map(answer).collect()
    });
    (port, served)
}

#[tokio::test]
async fn downloads_follow_redirects_without_the_token() {
    let body = "HTTP/1.1 200 OK\r\nContent-Length: 4\r\nConnection: close\r\n\r\ndata";
    let (files, file_requests) = serve(vec![body.into()]);
    let redirect = format!("HTTP/1.1 302 Found\r\nLocation: http://localhost:{files}/t\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    let (api, api_requests) = serve(vec![redirect]);
    let headers =
        [("Authorization", "Bearer t".to_owned()), ("User-Agent", "coc-plugins".to_owned())];
    let answer = http_get(&format!("http://127.0.0.1:{api}/x"), &headers).await.unwrap();
    assert_eq!((answer.status, answer.body.as_deref()), (200, Some(&b"data"[..])));
    assert!(api_requests.join().unwrap()[0].contains("authorization: bearer t"));
    assert!(!file_requests.join().unwrap()[0].contains("authorization"));
}
