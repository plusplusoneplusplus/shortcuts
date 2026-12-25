//! Agents inside WSL: a chat whose folder belongs to a sandbox in a WSL
//! distribution has its provider's CLI run there too, as Linux programs on
//! Linux files. This process stays on Windows and talks to the CLI over stdio.
//! Ported from coc's `agents/wsl/*.ts`, which still does it for the turns Node
//! runs; the rules are core's `agent_rules::wsl`.
//!
//! - Claude and Codex keep using this computer's own config folders (through
//!   `/mnt/c`), so sign-ins and transcripts are shared with chats outside WSL.
//!   Copilot keeps its session files in the distribution, because its shared
//!   database can't be open from both sides; it gets its sign-in passed along.
//! - Programs start with `wsl.exe --exec`, which hands arguments over
//!   unchanged, and get their variables through `WSLENV`, so no secret is on a
//!   command line.
//! - The CLIs' Linux builds are installed on demand under `~/.coc/agents` of
//!   the distribution, from the npm registry, checked against the published hash.
//! - CoC's tools go through this program's own stdio bridge
//!   ([`run_tool_bridge`]), since WSL's network does not reach this computer's
//!   loopback addresses.
//!
//! Node is asked one thing, `wsl-agent`: whether a folder is a sandbox's, and
//! the version of the CLI to run. In any other WSL folder the provider's
//! Windows CLI works on the folder's UNC path ([`host_folder`]).

use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::hash::Hash;
use std::path::PathBuf;
use std::process::{ExitCode, Stdio};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use base64::prelude::{Engine, BASE64_STANDARD};
use coc_base::workspace::{translate_for_execution, ExecutionContext, Host};
use coc_native_core::agent_rules;
use coc_native_core::codex::items::COC_LLM_TOOLS_MCP_SERVER_NAME;
use coc_native_core::image_file::{is_supported_codex_image_path, MAX_IMAGE_FILE_SIZE};
use coc_native_core::mcp_bridge::stdio;
use coc_native_core::ralph::json::Js;
use serde_json::{json, Value};
use sha2::{Digest, Sha512};
use tokio::process::Command;
use tokio::sync::OnceCell;
use tokio::time::timeout;

use crate::rpc::{self, Upstream};

const PROBE_TIMEOUT: Duration = Duration::from_secs(60);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const NPM_REGISTRY: &str = "https://registry.npmjs.org";

/// The first argument that starts this program as the bridge to CoC's tools.
const TOOL_BRIDGE: &str = "tool-bridge";
const ENDPOINT_VAR: &str = "COC_LLM_TOOLS_ENDPOINT";
const TOKEN_VAR: &str = "COC_LLM_TOOLS_TOKEN";

/// Runs `$@` with the PATH of the user's login shell, which is where version
/// managers (nvm, cargo) put their tools. `--exec` alone gives the system PATH.
/// The shell gets its own session: an interactive one that is not in the
/// foreground stops until it owns the terminal, and ignores SIGTERM.
const LOGIN_PATH_SCRIPT: &str = r#"p=$(setsid timeout -k 2 15 "${SHELL:-/bin/sh}" -lic 'printf "\n__coc_path__%s\n" "$PATH"' 2>/dev/null </dev/null | sed -n "s/^__coc_path__//p" | tail -n 1)
[ -n "$p" ] && PATH=$p && export PATH
exec "$@""#;

const PROBE_SCRIPT: &str = r#"printf "home=%s\narch=%s\nnetwork=%s\n" "$HOME" "$(uname -m)" "$(wslinfo --networking-mode 2>/dev/null)"
ls /lib/ld-musl-* >/dev/null 2>&1 && echo musl=1
command -v git >/dev/null 2>&1 && echo git=1
[ -d "$1" ] && echo drives=1 && cd "$1" && ./System32/cmd.exe /c "exit 0" </dev/null >/dev/null 2>&1 && echo interop=1
exit 0"#;

/// Ends the processes that `wsl.command` marked with the run's id, also those
/// that left its session.
const STOP_SCRIPT: &str = r#"find_run() { for e in /proc/[0-9]*/environ; do p=${e%/environ}; p=${p#/proc/}; [ "$p" = "$$" ] || { tr "\0" "\n" < "$e" | grep -qxF "$1" && echo "$p"; } 2>/dev/null; done; }
mark="COC_WSL_RUN=$1"
pids=$(find_run "$mark"); [ -z "$pids" ] && exit 0
kill -TERM $pids 2>/dev/null; sleep 1
pids=$(find_run "$mark"); [ -z "$pids" ] || kill -KILL $pids 2>/dev/null
exit 0"#;

const FIND_SCRIPT: &str = r#"[ -x "$1" ] && echo found; exit 0"#;

/// Unpack beside the final folder and rename, so a half-made install is never
/// used; versions unused for a month go.
const INSTALL_SCRIPT: &str = r#"set -e
dir=$1; tgz=$2; bin=$3; prefix=$4; new="$dir.new.$$"
mkdir -p "$new"; trap 'rm -rf "$new"' EXIT
tar -xzf "$tgz" -C "$new" --strip-components=1
chmod +x "$new/$bin"
touch "$new"
rm -rf "$dir"; mv "$new" "$dir"
find "${dir%/*}" -maxdepth 1 -name "$prefix@*" -mtime +30 -exec rm -rf {} + || true"#;

/// How a program starts: `env` is its whole environment.
#[derive(Clone, Debug)]
pub struct Launch {
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

/// What this process starts agents in WSL with.
#[derive(Clone, Debug)]
pub struct WslSettings {
    /// A program to start instead of `wsl.exe` (tests).
    pub program: Option<String>,
    /// This program, which an agent starts as the bridge to CoC's tools.
    pub bridge: PathBuf,
    /// The user's home folder.
    pub home: PathBuf,
    /// This process's environment.
    pub env: HashMap<String, String>,
}

/// Answers worked out once per key; a failure is worked out again next time.
struct Cache<K, V>(Mutex<HashMap<K, Arc<OnceCell<V>>>>);

impl<K: Eq + Hash, V: Clone> Cache<K, V> {
    async fn get<E>(&self, key: K, make: impl Future<Output = Result<V, E>>) -> Result<V, E> {
        let cell = {
            let mut cells = self.0.lock().unwrap_or_else(PoisonError::into_inner);
            Arc::clone(cells.entry(key).or_default())
        };
        cell.get_or_try_init(|| make).await.cloned()
    }
}

struct Inner {
    settings: WslSettings,
    node: Mutex<Option<Upstream>>,
    /// What is known of each distribution (`wsl.readProbe`'s answer).
    distros: Cache<String, Js>,
    /// The installed CLIs, by distribution and folder there.
    programs: Cache<(String, String), String>,
}

/// The agents this process runs in WSL distributions.
#[derive(Clone)]
pub struct WslAgents(Arc<Inner>);

fn field(value: &Js, key: &str) -> String {
    match value.prop(key) {
        Js::Str(text) => text,
        _ => String::new(),
    }
}

fn is_unc(folder: &str) -> bool {
    folder.starts_with("\\\\") || folder.starts_with("//")
}

/// `folder` as Windows programs open it: one named by its Linux path is in the
/// default distribution. Any other folder stays as it is.
pub fn host_folder(folder: &str) -> Result<String, String> {
    if is_unc(folder) {
        return Ok(folder.to_owned());
    }
    Host::current().translate_for_host_filesystem(folder, None).map_err(|error| error.0)
}

/// `attachments` of a chat in `folder`, with images of a WSL folder as this
/// computer opens them. An image must be a regular file of the same
/// distribution.
pub fn host_images(folder: &str, attachments: &[Value]) -> Result<Vec<Value>, String> {
    let host = Host::current();
    let context = host.resolve_context(Some(folder));
    if !matches!(context, ExecutionContext::Wsl { .. }) {
        return Ok(attachments.to_vec());
    }
    let image = |path: &str| {
        // Also a UNC path has to be in this distribution.
        translate_for_execution(path, &context).ok()?;
        let path = host.translate_for_host_filesystem(path, Some(&context)).ok()?;
        let file = std::fs::symlink_metadata(&path).ok()?;
        (file.is_file() && (1..=MAX_IMAGE_FILE_SIZE).contains(&file.len())).then_some(path)
    };
    let prepared = attachments.iter().map(|attachment| {
        let path = attachment["path"].as_str().unwrap_or_default();
        if attachment["type"] != "file" || !is_supported_codex_image_path(path) {
            return Ok(attachment.clone());
        }
        let path = image(path).ok_or(
            "Cannot read WSL image attachment: resend a regular image file from the same workspace (maximum 10 MB)",
        )?;
        let mut attachment = attachment.clone();
        attachment["path"] = path.into();
        Ok(attachment)
    });
    prepared.collect()
}

/// `attachments` as this computer's Copilot CLI takes them for a chat in a WSL
/// folder: images as [`host_images`] has them, any other file by its Linux
/// path, inside the folder.
pub fn copilot_files(folder: &str, attachments: &[Value]) -> Result<Vec<Value>, String> {
    let host = Host::current();
    let context = host.resolve_context(Some(folder));
    let ExecutionContext::Wsl { linux_working_directory: root, .. } = &context else {
        return Ok(attachments.to_vec());
    };
    let mut attachments = host_images(folder, attachments)?;
    for attachment in &mut attachments {
        let Some(path) = attachment["path"].as_str() else { continue };
        if attachment["type"] == "file" && is_supported_codex_image_path(path) {
            continue;
        }
        let linux = translate_for_execution(path, &context).map_err(|error| error.0)?;
        if !host.is_within_directory(&linux, root) {
            return Err(format!(
                "WSL mode currently only supports attachments inside the working directory: {path}"
            ));
        }
        attachment["path"] = linux.into();
    }
    Ok(attachments)
}

impl WslAgents {
    pub fn new(settings: WslSettings) -> Self {
        Self(Arc::new(Inner {
            settings,
            node: Mutex::default(),
            distros: Cache(Mutex::default()),
            programs: Cache(Mutex::default()),
        }))
    }

    /// For this process.
    pub fn for_process() -> Result<Self, String> {
        let env = std::env::vars_os()
            .filter_map(|(key, value)| Some((key.into_string().ok()?, value.into_string().ok()?)));
        Ok(Self::new(WslSettings {
            program: None,
            bridge: std::env::current_exe().map_err(|error| error.to_string())?,
            home: coc_base::paths::home_dir().ok_or("the home folder is not known")?,
            env: env.collect(),
        }))
    }

    /// Ask `node` from now on.
    pub fn connect(&self, node: &Upstream) {
        *self.0.node.lock().unwrap_or_else(PoisonError::into_inner) = Some(node.clone());
    }

    /// The agent for a chat of `provider` in `folder` when that is a sandbox's
    /// in WSL. `None` runs the CLI on this computer.
    pub async fn find(
        &self,
        provider: &'static str,
        folder: &str,
    ) -> Result<Option<Arc<WslAgent>>, String> {
        self.find_with(provider, folder, self.ask_version(provider, folder)).await
    }

    /// The version to run in WSL for `folder`; `None` when it isn't a sandbox's.
    async fn ask_version(&self, provider: &str, folder: &str) -> Result<Option<String>, String> {
        let node = self.0.node.lock().unwrap_or_else(PoisonError::into_inner).clone();
        let node = node.ok_or("The Node server is not up yet.")?;
        let asked = json!({ "provider": provider, "folder": folder });
        let answer = rpc::query(&node, "wsl-agent", &asked).await.map_err(|error| {
            format!("The Node server did not say how the agent in WSL starts: {error}")
        })?;
        if let Some(error) = answer["error"].as_str() {
            return Err(error.to_owned());
        }
        Ok(answer["version"].as_str().map(str::to_owned))
    }

    /// [`find`](Self::find) with the answer of `version` for the version.
    pub async fn find_with(
        &self,
        provider: &'static str,
        folder: &str,
        version: impl Future<Output = Result<Option<String>, String>>,
    ) -> Result<Option<Arc<WslAgent>>, String> {
        let context = Host { win32: false, default_distro: None }.resolve_context(Some(folder));
        let ExecutionContext::Wsl { distro: Some(name), linux_working_directory: cwd, .. } =
            context
        else {
            return Ok(None);
        };
        let Some(version) = version.await? else { return Ok(None) };
        let distro = self.0.distros.get(name.clone(), self.probe(&name)).await?;
        let program = self.program(provider, &version, &distro).await?;
        Ok(Some(Arc::new(WslAgent {
            agents: self.clone(),
            provider,
            name,
            distro,
            program,
            cwd,
            run_id: uuid::Uuid::new_v4().to_string(),
            stopped: OnceCell::new(),
        })))
    }

    fn system_root(&self) -> Option<&str> {
        let env = &self.0.settings.env;
        let root = env.iter().find(|(name, _)| name.eq_ignore_ascii_case("SystemRoot"));
        root.map(|(_, root)| root.as_str())
    }

    fn server_env(&self) -> Js {
        env_object(self.0.settings.env.iter())
    }

    /// The `wsl.exe` command that runs `argv` in `cwd`, with only the variables
    /// in `env` handed over.
    fn command(
        &self,
        distro: &str,
        argv: &[&str],
        cwd: &str,
        env: Js,
        run_id: &str,
    ) -> Result<Launch, String> {
        let made = agent_rules::run(
            "wsl.command",
            &Js::obj(vec![
                ("distro", Js::str(distro)),
                ("argv", Js::Arr(argv.iter().map(|arg| Js::str(*arg)).collect())),
                ("cwd", Js::str(cwd)),
                ("env", env),
                ("serverEnv", self.server_env()),
                ("runId", Js::str(run_id)),
            ]),
        )?;
        let args = match made.prop("args") {
            Js::Arr(args) => args.iter().map(Js::js_string).collect(),
            _ => Vec::new(),
        };
        let env = made.prop("env").spread_entries().into_iter();
        Ok(Launch {
            command: self.0.settings.program.clone().unwrap_or_else(|| field(&made, "command")),
            args,
            env: env.map(|(name, value)| (name, value.js_string())).collect(),
        })
    }

    /// Run a script in the distribution to its end: whether it succeeded, and
    /// its output. `Err` when it could not start or took too long.
    async fn run(
        &self,
        distro: &str,
        script: &[&str],
        cwd: &str,
        limit: Duration,
    ) -> Result<(bool, String), String> {
        let run_id = uuid::Uuid::new_v4().to_string();
        let argv = [&["/bin/sh", "-c"], script].concat();
        let launch = self.command(distro, &argv, cwd, Js::Obj(Vec::new()), &run_id)?;
        let Ok(ended) = timeout(limit, process(&launch).output()).await else {
            self.stop_run(distro, &run_id).await;
            return Err(format!("no answer in {} seconds", limit.as_secs()));
        };
        let ended = ended.map_err(|error| format!("{}: {error}", launch.command))?;
        let output = [ended.stdout, ended.stderr].concat();
        Ok((ended.status.success(), String::from_utf8_lossy(&output).into_owned()))
    }

    /// End every process of a run, including those that detached from it.
    async fn stop_run(&self, distro: &str, run_id: &str) {
        let argv = ["/bin/sh", "-c", STOP_SCRIPT, "coc-stop", run_id];
        // A run of its own, or it would stop itself.
        let own = uuid::Uuid::new_v4().to_string();
        let ended = match self.command(distro, &argv, "/", Js::Obj(Vec::new()), &own) {
            Ok(launch) => process(&launch).output().await.map_err(|error| error.to_string()),
            Err(error) => Err(error),
        };
        if let Err(error) = ended {
            eprintln!("[coc-server] An agent in WSL was not stopped: {error}");
        }
    }

    /// Check that a distribution can run agents. The error says what to fix.
    async fn probe(&self, name: &str) -> Result<Js, String> {
        if !cfg!(windows) && self.0.settings.program.is_none() {
            return Err("WSL sandboxes need a server running on Windows".into());
        }
        let root = to_linux(name, self.system_root().unwrap_or("C:\\Windows"));
        let probe = self.run(name, &[PROBE_SCRIPT, "coc-probe", &root], "/", PROBE_TIMEOUT).await;
        let output = match probe {
            Ok((true, output)) => output,
            Ok((false, why)) | Err(why) => {
                let why: String = why.trim().chars().take(500).collect();
                return Err(format!("WSL distribution \"{name}\" could not start: {why}"));
            }
        };
        let read = vec![("name", Js::str(name)), ("output", Js::Str(output))];
        agent_rules::run("wsl.readProbe", &Js::obj(read))
    }

    /// The CLI's Linux path in the distribution, installed first when it is
    /// missing.
    async fn program(&self, provider: &str, version: &str, distro: &Js) -> Result<String, String> {
        let found = agent_rules::run(
            "wsl.cliPackage",
            &Js::obj(vec![
                ("provider", Js::str(provider)),
                ("arch", distro.prop("arch")),
                ("musl", distro.prop("musl")),
                ("version", Js::str(version)),
            ]),
        )?;
        let (package, version) = (field(&found, "name"), field(&found, "version"));
        let binary = field(&found, "binary");
        let name = field(distro, "name");
        let prefix = package.trim_start_matches('@').replace('/', "-");
        let dir = format!("{}/.coc/agents/{prefix}@{version}", field(distro, "home"));
        let key = (name.clone(), dir.clone());
        let install = async {
            let program = format!("{dir}/{binary}");
            let look = [FIND_SCRIPT, "coc-find", &program];
            let (looked, found) = self.run(&name, &look, "~", PROBE_TIMEOUT).await?;
            if !looked {
                return Err(found.trim().to_owned());
            }
            if found.contains("found") {
                return Ok(program);
            }
            eprintln!("[coc-server] Installing {package} {version} in WSL distribution \"{name}\"");
            let installed = async {
                let tarball = self.download(&package, &version).await?;
                let file =
                    std::env::temp_dir().join(format!("coc-{prefix}-{}.tgz", uuid::Uuid::new_v4()));
                let write = tokio::fs::write(&file, tarball).await;
                let path = to_linux(&name, &file.to_string_lossy());
                let script = [INSTALL_SCRIPT, "coc-install", &dir, &path, &binary, &prefix];
                let ran = match write {
                    Ok(()) => self.run(&name, &script, "~", INSTALL_TIMEOUT).await,
                    Err(error) => Err(error.to_string()),
                };
                let _ = tokio::fs::remove_file(&file).await;
                match ran? {
                    (true, _) => Ok(()),
                    (false, output) => Err(output.trim().to_owned()),
                }
            };
            installed.await.map_err(|error: String| {
                format!(
                    "Could not install {package} {version} in WSL distribution \"{name}\": {error}"
                )
            })?;
            Ok(program)
        };
        self.0.programs.get(key, install).await
    }

    /// A package's tarball, checked against the registry's hash.
    async fn download(&self, package: &str, version: &str) -> Result<Vec<u8>, String> {
        let registry = self.0.settings.env.get("npm_config_registry").filter(|url| !url.is_empty());
        let registry = registry.map_or(NPM_REGISTRY, |url| url.trim_end_matches('/'));
        let text = |error: reqwest::Error| error.to_string();
        let client = reqwest::Client::builder().timeout(INSTALL_TIMEOUT).build().map_err(text)?;
        let fetch = async |url: &str| {
            let answer = client.get(url).send().await.map_err(text)?;
            let status = answer.status();
            if !status.is_success() {
                return Err(format!("{url} answered {}", status.as_u16()));
            }
            answer.bytes().await.map_err(text)
        };
        let about = fetch(&format!("{registry}/{}/{version}", package.replace('/', "%2f"))).await?;
        let about: Value = serde_json::from_slice(&about).unwrap_or_default();
        let hashes = about["dist"]["integrity"].as_str().unwrap_or_default();
        let hash = hashes.split_whitespace().find_map(|hash| hash.strip_prefix("sha512-"));
        let (Some(tarball), Some(hash)) = (about["dist"]["tarball"].as_str(), hash) else {
            return Err("the registry gave no tarball or hash for it".into());
        };
        let tarball = fetch(tarball).await?;
        if BASE64_STANDARD.encode(Sha512::digest(&tarball)) != hash {
            return Err("the download does not match its published hash".into());
        }
        Ok(tarball.into())
    }
}

fn env_object<'a>(env: impl Iterator<Item = (&'a String, &'a String)>) -> Js {
    let mut all = Js::Obj(Vec::new());
    for (name, value) in env {
        all.set(name, Js::str(value));
    }
    all
}

/// A child of this process that ends with its handle.
fn process(launch: &Launch) -> Command {
    let mut command = Command::new(&launch.command);
    command.args(&launch.args).env_clear().envs(launch.env.iter().cloned());
    command.stdin(Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    command
}

/// `value`, when it is a whole Windows path, as the distribution opens it.
fn to_linux(distro: &str, value: &str) -> String {
    let args = Js::obj(vec![("distro", Js::str(distro)), ("value", Js::str(value))]);
    agent_rules::run("wsl.toLinux", &args)
        .map_or_else(|_| value.to_owned(), |path| path.js_string())
}

/// One provider's CLI in one distribution, for one chat's process.
pub struct WslAgent {
    agents: WslAgents,
    provider: &'static str,
    /// The distribution, and what is known of it.
    name: String,
    distro: Js,
    program: String,
    /// The chat's folder there.
    cwd: String,
    /// Marks everything the CLI starts.
    run_id: String,
    stopped: OnceCell<()>,
}

impl fmt::Debug for WslAgent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WslAgent").field("distro", &self.name).field("cwd", &self.cwd).finish()
    }
}

impl WslAgent {
    /// The chat's folder in the distribution.
    pub fn cwd(&self) -> &str {
        &self.cwd
    }

    /// `value`, when it is a whole Windows path, as the distribution opens it.
    pub fn path(&self, value: &str) -> String {
        to_linux(&self.name, value)
    }

    /// [`path`](Self::path) of every text in `value`.
    pub fn to_linux(&self, value: &Value) -> Value {
        match value {
            Value::String(text) => self.path(text).into(),
            Value::Array(items) => items.iter().map(|item| self.to_linux(item)).collect(),
            Value::Object(fields) => {
                fields.iter().map(|(key, item)| (key.clone(), self.to_linux(item))).collect()
            }
            other => other.clone(),
        }
    }

    /// The system message with a note that says where the agent runs and how
    /// Windows paths in its messages map.
    pub fn with_note(&self, message: Option<&Value>) -> Value {
        let home = self.agents.0.settings.home.to_string_lossy();
        let note = agent_rules::run(
            "wsl.note",
            &Js::obj(vec![
                ("distro", Js::str(&self.name)),
                ("homeDir", Js::str(home)),
                ("cwd", Js::str(&self.cwd)),
            ]),
        );
        let note = note.map(|note| note.js_string()).unwrap_or_default();
        let content = message.and_then(|message| message["content"].as_str());
        let mut noted = message.cloned().unwrap_or_else(|| json!({ "mode": "append" }));
        noted["content"] = match content.filter(|content| !content.is_empty()) {
            Some(content) => format!("{content}\n\n{note}").into(),
            None => note.into(),
        };
        noted
    }

    /// The bridge to CoC's tools in place of `server`, their HTTP address.
    fn bridged(&self, server: &Value) -> Option<Value> {
        let endpoint = server["url"].as_str()?.strip_suffix("/mcp")?;
        let headers = ["headers", "http_headers"].iter().find_map(|key| server.get(key))?;
        let token = headers["Authorization"].as_str()?.strip_prefix("Bearer ")?;
        let mut bridge = server.clone();
        let fields = bridge.as_object_mut()?;
        fields.retain(|key, _| !matches!(key.as_str(), "url" | "headers" | "http_headers"));
        if let Some(kind) = fields.get_mut("type") {
            *kind = "stdio".into();
        }
        bridge["command"] = self.agents.0.settings.bridge.to_string_lossy().into();
        bridge["args"] = json!([TOOL_BRIDGE]);
        bridge["env"] = json!({ ENDPOINT_VAR: endpoint, TOKEN_VAR: token });
        Some(bridge)
    }

    /// MCP servers, by name, as the CLI in WSL can use them. Windows programs
    /// keep their arguments, which they read themselves.
    pub fn mcp_servers(&self, servers: &Value) -> Result<Value, String> {
        let mut servers = servers.clone();
        if let Some(tools) = servers.get_mut(COC_LLM_TOOLS_MCP_SERVER_NAME) {
            if let Some(bridge) = self.bridged(tools) {
                *tools = bridge;
            }
        }
        let mapped = agent_rules::run(
            "wsl.mcpServers",
            &Js::obj(vec![
                ("servers", Js::from_value(&servers)),
                ("distro", self.distro.clone()),
                ("systemRoot", Js::opt_str(self.agents.system_root())),
            ]),
        )?;
        if let Js::Arr(skipped) = mapped.prop("skipped") {
            for name in skipped.iter().map(Js::js_string) {
                eprintln!(
                    "[coc-server] The MCP server \"{name}\" is left out in WSL distribution \"{}\": \
                     WSL reaches this computer's loopback addresses only with mirrored networking",
                    self.name
                );
            }
        }
        serde_json::from_str(&mapped.prop("servers").to_json()).map_err(|error| error.to_string())
    }

    /// How to start the CLI with `args`. `env` is the environment it would get
    /// on Windows: what differs from this process's own, and what configures
    /// the agent, goes along.
    pub fn launch<'a>(
        &self,
        args: &[String],
        env: impl Iterator<Item = (&'a String, &'a String)>,
    ) -> Result<Launch, String> {
        let config = self.agents.0.settings.home.join(format!(".{}", self.provider));
        let passed = agent_rules::run(
            "wsl.launchEnv",
            &Js::obj(vec![
                ("provider", Js::str(self.provider)),
                ("distro", self.distro.clone()),
                ("env", env_object(env)),
                ("serverEnv", self.agents.server_env()),
                ("configDir", Js::str(config.to_string_lossy())),
            ]),
        )?;
        let argv: Vec<&str> =
            ["/bin/sh", "-c", LOGIN_PATH_SCRIPT, "coc-agent", self.program.as_str()]
                .into_iter()
                .chain(args.iter().map(String::as_str))
                .collect();
        self.agents.command(&self.name, &argv, &self.cwd, passed, &self.run_id)
    }

    /// End everything the CLI started, also what outlived it. Once: whoever
    /// calls again waits for the same.
    pub async fn stop(&self) {
        self.stopped.get_or_init(|| self.agents.stop_run(&self.name, &self.run_id)).await;
    }
}

/// Whether this program was started as the bridge to CoC's tools.
pub fn is_tool_bridge(first: Option<&std::ffi::OsStr>) -> bool {
    first.is_some_and(|first| first == TOOL_BRIDGE)
}

/// An agent's MCP server over stdio, whose tools are CoC's, until its input ends.
pub fn run_tool_bridge() -> ExitCode {
    let var = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
    let (Some(endpoint), Some(token)) = (var(ENDPOINT_VAR), var(TOKEN_VAR)) else {
        eprintln!("coc-server {TOOL_BRIDGE}: {ENDPOINT_VAR} and {TOKEN_VAR} are required");
        return ExitCode::from(2);
    };
    let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("coc-server {TOOL_BRIDGE}: {error}");
            return ExitCode::FAILURE;
        }
    };
    let input = std::io::BufReader::new(std::io::stdin());
    let log = |line| eprintln!("coc-server {TOOL_BRIDGE}: {line}");
    runtime.block_on(stdio::run(&endpoint, &token, input, std::io::stdout(), log));
    ExitCode::SUCCESS
}
