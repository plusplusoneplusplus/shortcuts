//! A chat turn on a CLI of coc-server's own ([`crate::copilot_clis`]): from the
//! turn's options (coc's plain `SendMessageOptions` fields, with the `wants…`
//! and `interceptTools` fields of the `run` operation) to a running turn.
//!
//! The part of Node's `RequestRunner.send` that comes before the session
//! (`agents/request-runner.ts`): the MCP servers from the user's, the folder's
//! and the turn's own config, CoC's tools, and the turn's time limit. The rest
//! is [`crate::copilot_run`], as for a turn Node prepares.

use std::path::Path;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use coc_native_core::copilot::request::{mcp_servers_choice, McpServersChoice};
use coc_native_core::mcp_config::{load_file, merge_servers, McpServers, McpSource};
use coc_native_core::ralph::json::Js;
use coc_native_core::transcripts::json::Json;
use serde_json::{Map, Value};
use tokio::sync::mpsc;

use crate::copilot_clis::{CliLease, CliRequest};
use crate::copilot_run::{Run, Shared, Writes};

/// A turn's limit when its options give none, as Node's.
const DEFAULT_TIMEOUT_MS: f64 = 8.0 * 60.0 * 60.0 * 1000.0;
const DEFAULT_IDLE_TIMEOUT_MS: f64 = 60.0 * 60.0 * 1000.0;

/// CoC's own tools for one turn, as the MCP server that answers them.
#[derive(Clone, Debug)]
pub struct CocTools {
    /// Server entries by name, over the configured ones.
    pub servers: Js,
    /// The CLI's own tools they replace.
    pub excluded_tools: Vec<String>,
}

fn text(options: &Js, key: &str) -> Option<String> {
    match options.prop(key) {
        Js::Str(text) if !text.is_empty() => Some(text),
        _ => None,
    }
}

/// The CLI the turn with these options runs on.
pub fn cli_request(options: &Js) -> CliRequest {
    let env = options.prop("environmentVariables").spread_entries();
    let warm = options.prop("keepWarm").truthy();
    CliRequest {
        working_directory: text(options, "workingDirectory"),
        env: env.into_iter().map(|(name, value)| (name, value.js_string())).collect(),
        warm_key: text(options, "warmKey").filter(|_| warm),
        pin: options.prop("pinWarm").truthy(),
        wsl: None,
    }
}

/// The MCP servers of the user's `~/.copilot/mcp-config.json`, the folder's
/// `.vscode/mcp.json` and the turn's options, later ones over earlier ones.
/// `None` leaves the choice to the CLI.
fn mcp_servers(options: &Js, home: &Path) -> Option<Js> {
    let given = options.prop("mcpServers");
    let explicit: Option<McpServers> = match given.stringify().as_deref().and_then(Json::parse) {
        Some(Json::Obj(servers)) => Some(servers),
        _ => None,
    };
    let mut layers = Vec::new();
    if options.prop("loadDefaultMcpConfig") != Js::Bool(false) {
        let mut files = vec![(home.join(".copilot/mcp-config.json"), McpSource::Global)];
        if let Some(folder) = text(options, "workingDirectory") {
            files.push((Path::new(&folder).join(".vscode/mcp.json"), McpSource::Workspace));
        }
        for (path, source) in files {
            let loaded = load_file(&path.to_string_lossy(), source);
            if let Some(error) = loaded.error {
                eprintln!("[coc-server] {}: {error}", path.display());
            }
            layers.push(loaded.servers);
        }
    }
    let merged = merge_servers(&layers, explicit.as_ref());
    match mcp_servers_choice(merged.len(), explicit.is_some_and(|servers| servers.is_empty())) {
        McpServersChoice::Use => Js::parse(&Json::Obj(merged).stringify()),
        McpServersChoice::Disable => Some(Js::Obj(Vec::new())),
        McpServersChoice::Omit => None,
    }
}

/// The MCP servers of a chat in `folder` whose own choice is `None`, by name.
pub(crate) fn configured_servers(folder: &str, home: &Path) -> Map<String, Value> {
    let options = Js::obj(vec![("workingDirectory", Js::str(folder))]);
    let servers = mcp_servers(&options, home).and_then(|servers| servers.stringify());
    servers.and_then(|servers| serde_json::from_str(&servers).ok()).unwrap_or_default()
}

/// The request [`Run`] takes for a turn that starts now.
pub fn run_request(options: &Js, tools: Option<&CocTools>, home: &Path) -> Js {
    let mut request = options.clone();
    let mut servers = mcp_servers(options, home);
    if let Some(tools) = tools {
        let all = servers.get_or_insert_with(|| Js::Obj(Vec::new()));
        for (name, server) in tools.servers.spread_entries() {
            all.set(&name, server);
        }
        if !tools.excluded_tools.is_empty() {
            let mut excluded = match options.prop("excludedTools") {
                Js::Arr(names) => names,
                _ => Vec::new(),
            };
            excluded.extend(tools.excluded_tools.iter().map(Js::str));
            request.set("excludedTools", Js::Arr(excluded));
        }
    }
    request.set("mcpServers", servers.unwrap_or(Js::Undef));
    let limit = |key: &str, default: f64| match options.prop(key) {
        Js::Num(ms) => ms,
        _ => default,
    };
    let timeout = limit("timeoutMs", DEFAULT_TIMEOUT_MS);
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as f64;
    let folder = |path: &Path| Js::str(path.to_string_lossy());
    request.set("timeoutMs", Js::Num(timeout));
    request.set("idleTimeoutMs", Js::Num(limit("idleTimeoutMs", DEFAULT_IDLE_TIMEOUT_MS)));
    request.set("deadline", Js::Num(now + timeout));
    request.set("cwd", folder(&std::env::current_dir().unwrap_or_default()));
    request.set("cocHome", folder(&home.join(".coc")));
    request.set("tempDir", folder(&std::env::temp_dir()));
    request
}

/// Run a turn on `cli`. Its lines are those of the `run` operation, `done`
/// last; `shared` is the same for every turn of the process.
pub(crate) fn start(
    cli: &CliLease,
    shared: &Shared,
    request: Js,
    writes: Option<Writes>,
) -> (Arc<Run>, mpsc::UnboundedReceiver<Vec<Value>>) {
    let (lines, out) = mpsc::unbounded_channel();
    let run = Run::new(cli.conn(), shared.clone(), request, lines, writes);
    tokio::spawn(Arc::clone(&run).drive());
    (run, out)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::copilot_clis::tests::{node, setup};

    fn js(value: Value) -> Js {
        Js::from_value(&value)
    }

    fn value(js: &Js) -> Value {
        serde_json::from_str(&js.stringify().unwrap()).unwrap()
    }

    #[test]
    fn a_chat_that_chose_none_gets_the_configured_servers() {
        let home = tempfile::tempdir().unwrap();
        let none = home.path().to_string_lossy().into_owned();
        assert!(configured_servers(&none, home.path()).is_empty());
        std::fs::create_dir(home.path().join(".copilot")).unwrap();
        let config =
            json!({ "mcpServers": { "Microsoft Teams": { "type": "http", "url": "https://t" } } });
        std::fs::write(home.path().join(".copilot/mcp-config.json"), config.to_string()).unwrap();
        let servers = configured_servers(&none, home.path());
        assert_eq!(servers["Microsoft Teams"]["url"], "https://t");
    }

    #[test]
    fn mcp_servers_merge_the_users_the_folders_and_the_turns() {
        let home = tempfile::tempdir().unwrap();
        let repo = home.path().join("repo");
        std::fs::create_dir_all(home.path().join(".copilot")).unwrap();
        std::fs::create_dir_all(repo.join(".vscode")).unwrap();
        let server = |command: &str| json!({ "type": "local", "command": command, "args": [] });
        let global = json!({ "mcpServers": { "a": server("global"), "b": server("global") } });
        std::fs::write(home.path().join(".copilot/mcp-config.json"), global.to_string()).unwrap();
        let folder = json!({ "servers": { "b": server("folder") } });
        std::fs::write(repo.join(".vscode/mcp.json"), folder.to_string()).unwrap();

        let commands = |options: Value| {
            let servers = mcp_servers(&js(options), home.path())?;
            let entries = servers.spread_entries().into_iter();
            Some(
                entries
                    .map(|(name, s)| format!("{name}={}", s.prop("command").js_string()))
                    .collect::<Vec<_>>()
                    .join(" "),
            )
        };
        let repo = repo.to_string_lossy();
        assert_eq!(commands(json!({})).unwrap(), "a=global b=global");
        assert_eq!(commands(json!({ "workingDirectory": repo })).unwrap(), "a=global b=folder");
        let own = json!({ "workingDirectory": repo, "mcpServers": { "a": server("turn") } });
        assert_eq!(commands(own).unwrap(), "a=turn b=folder");
        assert_eq!(commands(json!({ "mcpServers": {} })).unwrap(), "", "turned off");
        let only = |servers: Value| json!({ "loadDefaultMcpConfig": false, "mcpServers": servers });
        assert_eq!(commands(only(json!({ "c": server("turn") }))).unwrap(), "c=turn");
        assert_eq!(commands(json!({ "loadDefaultMcpConfig": false })), None);
    }

    #[test]
    fn cocs_tools_come_on_top_and_limits_have_defaults() {
        let home = tempfile::tempdir().unwrap();
        let tools = CocTools {
            servers: js(json!({ "coc_llm_tools": { "type": "http", "url": "http://x" } })),
            excluded_tools: vec!["builtin:ask_user".into()],
        };
        let options =
            json!({ "prompt": "hi", "excludedTools": ["store_memory"], "mcpServers": {} });
        let request = value(&run_request(&js(options), Some(&tools), home.path()));
        assert_eq!(request["prompt"], "hi");
        assert_eq!(request["mcpServers"]["coc_llm_tools"]["url"], "http://x");
        assert_eq!(request["excludedTools"], json!(["store_memory", "builtin:ask_user"]));
        assert_eq!(request["timeoutMs"], 28_800_000);
        assert_eq!(request["idleTimeoutMs"], 3_600_000);
        assert!(request["deadline"].as_f64().unwrap() > 28_800_000.0);

        let options = json!({ "prompt": "hi", "timeoutMs": 5, "loadDefaultMcpConfig": false });
        let request = value(&run_request(&js(options), None, home.path()));
        assert_eq!(request["timeoutMs"], 5);
        assert!(request.get("mcpServers").is_none() && request.get("excludedTools").is_none());
    }

    #[test]
    fn a_cli_is_kept_only_when_the_turn_asks() {
        let options = json!({
            "workingDirectory": "/w", "warmKey": "chat", "pinWarm": true,
            "environmentVariables": { "A": "1" },
        });
        let cold = cli_request(&js(options.clone()));
        assert_eq!((cold.warm_key, cold.working_directory), (None, Some("/w".into())));
        assert_eq!(cold.env.get("A").unwrap(), "1");
        let mut warm = options;
        warm["keepWarm"] = json!(true);
        let warm = cli_request(&js(warm));
        assert!(warm.pin);
        assert_eq!(warm.warm_key.as_deref(), Some("chat"));
    }

    #[tokio::test]
    async fn a_chats_turns_run_one_after_another_on_its_own_cli() {
        let Some(node) = node() else { return eprintln!("skipped: node not found") };
        let log = tempfile::NamedTempFile::new().unwrap();
        let log = log.path().to_string_lossy().into_owned();
        let setup = setup(node, &[("FAKE_COPILOT_LOG", &log)]);
        let shared = Shared::default();
        let options = |prompt: &str, session: Option<&str>| {
            js(json!({
                "prompt": prompt, "sessionId": session, "keepWarm": true, "warmKey": "chat",
                "wantsChunks": true, "mcpServers": { "mine": { "type": "http", "url": "http://x" } },
            }))
        };
        let mut pids = Vec::new();
        for (prompt, session) in [("one", None), ("two", Some("known"))] {
            let options = options(prompt, session);
            let cli = setup.clis.acquire(&cli_request(&options)).await.unwrap();
            pids.push(cli.pid());
            let request = run_request(&options, None, setup.home.path());
            let (_run, mut lines) = start(&cli, &shared, request, None);
            let mut result = Value::Null;
            while result.is_null() {
                for line in lines.recv().await.unwrap() {
                    if line["kind"] == "done" {
                        result = serde_json::from_str(line["result"].as_str().unwrap()).unwrap();
                    }
                }
            }
            assert_eq!(result["success"], true, "{result}");
            assert_eq!(result["response"], format!("echo: {prompt}"));
            cli.release(true).await;
        }
        assert_eq!(pids[0], pids[1]);
        let sent: Vec<Value> = std::fs::read_to_string(&log)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        let created = sent.iter().find(|m| m["method"] == "session.create").unwrap();
        assert_eq!(created["params"]["mcpServers"]["mine"]["url"], "http://x");
        let resumed = sent.iter().find(|m| m["method"] == "session.resume").unwrap();
        assert_eq!(resumed["params"]["sessionId"], "known");
        setup.clis.evict("chat").await;
    }
}
