//! N-API binding for the language-server host
//! (`coc_native_core::language_servers::host`) and the workspace
//! configuration and installs around it. `src/language-server-host.ts` wraps
//! it: Node owns the WebSockets, everything behind them runs here.

use std::collections::HashMap;

use coc_native_core::language_servers::config_store::{self, ConfigParts};
use coc_native_core::language_servers::file_identity::{self, HostFs};
use coc_native_core::language_servers::host::{
    HostCall, HostEvent, HostFacts, HostOptions, LanguageServerHost, SessionLimits,
};
use coc_native_core::language_servers::install::{install, INSTALL_TIMEOUT};
use coc_native_core::language_servers::runtimes::BUNDLED_SPECIFIERS;
use coc_native_core::language_servers::uri_mapping::PathFlavor;
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::{Env, Function, PromiseRaw};
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use napi::{Error, Result, Status};
use napi_derive::napi;
use serde_json::value::RawValue;

const EVENT_QUEUE: usize = 4096;

fn invalid(message: impl Into<String>) -> Error {
    Error::new(Status::InvalidArg, message.into())
}

/// What only Node knows about this machine.
#[napi(object)]
pub struct LanguageServerHostFacts {
    /// `process.execPath`.
    pub node_path: String,
    /// `os.homedir()`.
    pub home_dir: String,
    /// The bundled `coc-symbols-lsp`, when built for this platform.
    pub symbols_binary: Option<String>,
}

impl From<LanguageServerHostFacts> for HostFacts {
    fn from(facts: LanguageServerHostFacts) -> Self {
        Self {
            node_path: facts.node_path,
            home_dir: facts.home_dir,
            bundled: HashMap::new(),
            symbols_binary: facts.symbols_binary,
        }
    }
}

/// Timeouts are milliseconds; omitted ones take the host's defaults.
#[napi(object)]
pub struct LanguageServerHostOptions {
    pub data_dir: String,
    pub facts: LanguageServerHostFacts,
    pub start_timeout_ms: Option<f64>,
    pub request_timeout_ms: Option<f64>,
    pub idle_timeout_ms: Option<f64>,
    pub kill_grace_ms: Option<f64>,
}

/// One thing the host tells Node, in order:
///
/// - `send`: `client`, `text`, a message for that socket.
/// - `warn`: `text`, a problem for the server log.
/// - `reply`: `call`, and `text` (JSON) or `error`, the answer to a call.
#[napi(object)]
#[derive(Default)]
pub struct LanguageServerHostEvent {
    pub kind: String,
    pub client: Option<String>,
    pub text: Option<String>,
    pub call: Option<u32>,
    pub error: Option<String>,
}

impl From<HostEvent> for LanguageServerHostEvent {
    fn from(event: HostEvent) -> Self {
        match event {
            HostEvent::Send { client, text } => Self {
                kind: "send".into(),
                client: Some(client),
                text: Some(text),
                ..Self::default()
            },
            HostEvent::Warn { message } => {
                Self { kind: "warn".into(), text: Some(message), ..Self::default() }
            }
            HostEvent::Reply { call, result } => {
                let (text, error) = match result {
                    Ok(text) => (Some(text), None),
                    Err(error) => (None, Some(error)),
                };
                Self { kind: "reply".into(), call: Some(call), text, error, ..Self::default() }
            }
        }
    }
}

/// Every language server on this machine and the sockets attached to them.
/// Dropping it kills what still runs; the `dispose` call stops it properly.
#[napi]
pub struct NativeLanguageServerHost {
    inner: LanguageServerHost,
}

#[napi]
impl NativeLanguageServerHost {
    /// `resolveBundled` is asked once per package CoC ships for its path.
    /// Events do not keep Node running.
    #[napi(constructor)]
    pub fn new(
        options: LanguageServerHostOptions,
        resolve_bundled: Function<'_, String, Option<String>>,
        on_event: Function<'_, LanguageServerHostEvent, ()>,
    ) -> Result<Self> {
        let mut facts = HostFacts::from(options.facts);
        for specifier in BUNDLED_SPECIFIERS {
            if let Some(path) = resolve_bundled.call(specifier.to_owned())? {
                facts.bundled.insert(specifier.to_owned(), path);
            }
        }
        let deliver = on_event
            .build_threadsafe_function::<LanguageServerHostEvent>()
            .callee_handled::<false>()
            .max_queue_size::<EVENT_QUEUE>()
            .weak::<true>()
            .build()?;
        let inner = LanguageServerHost::start(
            HostOptions {
                data_dir: options.data_dir,
                facts,
                start_timeout_ms: options.start_timeout_ms,
                request_timeout_ms: options.request_timeout_ms,
                idle_timeout_ms: options.idle_timeout_ms,
                kill_grace_ms: options.kill_grace_ms,
            },
            move |event| {
                deliver.call(event.into(), ThreadsafeFunctionCallMode::Blocking);
            },
        );
        Ok(Self { inner })
    }

    /// A socket connected to a known workspace.
    #[napi]
    pub fn client_open(
        &self,
        client: String,
        workspace_id: String,
        workspace_root: String,
        editing_session_id: String,
    ) {
        self.inner.client_open(client, workspace_id, workspace_root, editing_session_id);
    }

    /// A message arrived on a socket. The limits are the live bounds on
    /// sessions, across workspaces and in one.
    #[napi]
    pub fn client_text(
        &self,
        client: String,
        text: String,
        max_sessions: f64,
        max_sessions_per_workspace: f64,
    ) {
        let limits =
            SessionLimits { total: max_sessions, per_workspace: max_sessions_per_workspace };
        self.inner.client_text(client, text, limits);
    }

    /// A socket is gone.
    #[napi]
    pub fn client_closed(&self, client: String) {
        self.inner.client_closed(client);
    }

    /// Ask the host something; the answer is the `reply` event for `call`:
    /// `states` and `retry` (`workspaceId`, `sessionId`), `configChanged` and
    /// `disposeWorkspace` (`workspaceId`), or `dispose`.
    #[napi]
    pub fn call(
        &self,
        call: u32,
        op: String,
        workspace_id: Option<String>,
        session_id: Option<String>,
    ) -> Result<()> {
        let workspace = |id: Option<String>| id.ok_or_else(|| invalid("workspaceId is required"));
        let op = match op.as_str() {
            "states" => HostCall::States(workspace_id),
            "retry" => HostCall::Retry {
                workspace_id: workspace(workspace_id)?,
                session_id: session_id.ok_or_else(|| invalid("sessionId is required"))?,
            },
            "configChanged" => HostCall::ConfigChanged(workspace(workspace_id)?),
            "disposeWorkspace" => HostCall::DisposeWorkspace(workspace(workspace_id)?),
            "dispose" => HostCall::Dispose,
            _ => return Err(invalid(format!("unknown language-server call {op}"))),
        };
        self.inner.call(call, op);
        Ok(())
    }
}

// ------------------------------------------------------------ configuration

/// `<dataDir>/repos/<workspaceId>/language-servers.json`.
#[napi]
pub fn language_server_config_path(data_dir: String, workspace_id: String) -> String {
    config_store::config_path(&data_dir, &workspace_id)
}

/// The stored configuration as JSON text: `{ value, status, warnings }`.
#[napi]
pub fn read_language_server_config(data_dir: String, workspace_id: String) -> Result<String> {
    serde_json::to_string(&config_store::read_config(&data_dir, &workspace_id))
        .map_err(|e| Error::from_reason(e.to_string()))
}

/// Validates and stores a configuration (`{ definitions?, searchPaths?,
/// disabled? }` as JSON text). An omitted part keeps what is stored with
/// `keepOmitted`, and is emptied without. Answers `{ ok: true, config }`, or
/// `{ ok: false, errors }` with nothing written.
#[napi]
pub fn write_language_server_config(
    data_dir: String,
    workspace_id: String,
    config: String,
    keep_omitted: Option<bool>,
) -> Result<String> {
    let parts: HashMap<String, Box<RawValue>> =
        serde_json::from_str(&config).map_err(|e| invalid(e.to_string()))?;
    let part = |key: &str| parts.get(key).map(|part| part.as_ref());
    let result = config_store::write_config(
        &data_dir,
        &workspace_id,
        ConfigParts {
            definitions: part("definitions"),
            search_paths: part("searchPaths"),
            disabled: part("disabled"),
        },
        keep_omitted.unwrap_or(false),
    )
    .map_err(Error::from_reason)?;
    serde_json::to_string(&result).map_err(|e| Error::from_reason(e.to_string()))
}

/// What settings render for a workspace, as JSON text. `runtimes` is what the
/// host's `states` call answered.
#[napi]
pub fn language_server_config_response(
    data_dir: String,
    workspace_id: String,
    runtimes: String,
    facts: LanguageServerHostFacts,
) -> String {
    let facts = HostFacts::from(facts);
    let ctx = facts.context(&data_dir, Some(&workspace_id), None);
    let runtimes = Json::parse(&runtimes).unwrap_or(Json::Null);
    config_store::config_response(&data_dir, &workspace_id, &runtimes, &ctx, &facts)
}

/// Installs a definition's server into CoC's data folder. Resolves with null,
/// or the message to show when it failed.
#[napi(ts_return_type = "Promise<string | null>")]
pub fn install_language_server<'env>(
    env: &'env Env,
    data_dir: String,
    definition_id: String,
    facts: LanguageServerHostFacts,
) -> Result<PromiseRaw<'env, Option<String>>> {
    let facts = HostFacts::from(facts);
    let ctx = facts.context(&data_dir, None, None);
    let installing = install(data_dir, definition_id, ctx, facts, INSTALL_TIMEOUT);
    env.spawn_future(async move {
        Ok(match installing.await {
            Ok(result) => result.err(),
            Err(_) => Some("Install was stopped".to_owned()),
        })
    })
}

/// The directory spelling of a workspace file; throws with the reason.
#[napi]
pub fn resolve_language_server_file_identity(root: String, relative: String) -> Result<String> {
    let cwd =
        std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default();
    file_identity::resolve_file_identity(
        &HostFs,
        PathFlavor { win32: cfg!(windows), cwd: &cwd },
        &root,
        &relative,
    )
    .map_err(|message| Error::new(Status::GenericFailure, message))
}
