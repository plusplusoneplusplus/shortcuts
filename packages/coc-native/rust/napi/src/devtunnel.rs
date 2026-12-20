//! N-API binding for Dev Tunnels management (`coc-native/devtunnel`).
//!
//! Parsing and decisions are synchronous: each is a few regexes over CLI
//! output. Running a management command is an `AsyncTask` on a libuv worker.
//! The host child reports output and its exit through one referenced
//! threadsafe function, released with the exit, so a running host keeps Node
//! alive as Node's own `ChildProcess` did.

use std::path::Path;

use coc_native_core::devtunnel::cli::{
    self, CliResult, ConfigureResult, ErrorCategory, ReconcileStep, SpawnError,
};
use coc_native_core::devtunnel::config::{self, DevTunnelConfig};
use coc_native_core::devtunnel::host::{HostEvent, HostProcess};
use coc_native_core::devtunnel::manager::{
    DevTunnelHostInput, DevTunnelHostManagerOptions, DevTunnelHostState, DevTunnelHostTransition,
    HostManager,
};
use coc_native_core::devtunnel::recovery::HostRecovery;
use coc_native_core::devtunnel::run::run_cli;
use coc_native_core::devtunnel::timing::{compute_backoff_ms, DurationSetting};
use coc_native_core::devtunnel::url;
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::{AsyncTask, Function};
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use napi::{Error, Result, Status};
use napi_derive::napi;

use crate::task::Blocking;

const EVENT_QUEUE: usize = 1024;

/// Host lifecycle owner. All I/O effects and their completions are generation
/// scoped; stopped or replaced hosts cannot publish late results.
#[napi]
pub struct NativeDevTunnelHostManager {
    manager: HostManager,
}

#[napi]
impl NativeDevTunnelHostManager {
    #[napi(constructor)]
    pub fn new(options: DevTunnelHostManagerOptions) -> Self {
        Self { manager: HostManager::new(options) }
    }

    #[napi(getter)]
    pub fn generation(&self) -> u32 {
        self.manager.generation()
    }

    #[napi(getter)]
    pub fn state(&self) -> DevTunnelHostState {
        self.manager.state()
    }

    #[napi]
    pub fn dispatch(&mut self, input: DevTunnelHostInput) -> Result<DevTunnelHostTransition> {
        self.manager.dispatch(input).map_err(|message| Error::new(Status::InvalidArg, message))
    }
}

/// Why a command produced no exit code (Node's `execFile` error).
#[napi(object)]
pub struct DevTunnelSpawnError {
    /// `ENOENT`, `EACCES`, `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`; absent for a
    /// timeout or a signal.
    pub code: Option<String>,
    pub message: String,
}

/// The captured result of one `devtunnel` invocation.
#[napi(object)]
pub struct DevTunnelCliResult {
    /// Exit code; `-1` when the process produced none.
    pub exit_code: f64,
    pub stdout: String,
    pub stderr: String,
    pub spawn_error: Option<DevTunnelSpawnError>,
}

impl From<DevTunnelCliResult> for CliResult {
    fn from(result: DevTunnelCliResult) -> Self {
        Self {
            exit_code: result.exit_code,
            stdout: result.stdout,
            stderr: result.stderr,
            spawn_error: result
                .spawn_error
                .map(|error| SpawnError { code: error.code, message: error.message }),
        }
    }
}

impl From<CliResult> for DevTunnelCliResult {
    fn from(result: CliResult) -> Self {
        Self {
            exit_code: result.exit_code,
            stdout: result.stdout,
            stderr: result.stderr,
            spawn_error: result
                .spawn_error
                .map(|error| DevTunnelSpawnError { code: error.code, message: error.message }),
        }
    }
}

/// The outcome of reconciling the HTTP binding: `ok` with `port`, or a
/// failure `category` with a concise `message` and bounded `detail`.
#[napi(object)]
pub struct DevTunnelConfigureResult {
    pub ok: bool,
    pub port: Option<f64>,
    pub category: Option<String>,
    pub message: Option<String>,
    pub detail: Option<String>,
}

impl From<ConfigureResult> for DevTunnelConfigureResult {
    fn from(result: ConfigureResult) -> Self {
        match result {
            ConfigureResult::Ok { port } => {
                Self { ok: true, port: Some(port), category: None, message: None, detail: None }
            }
            ConfigureResult::Failed { category, message, detail } => Self {
                ok: false,
                port: None,
                category: Some(category.as_str().to_owned()),
                message: Some(message),
                detail,
            },
        }
    }
}

/// The next reconcile step: `args` to run, or the final `result`.
#[napi(object)]
pub struct DevTunnelReconcileStep {
    pub args: Option<Vec<String>>,
    pub result: Option<DevTunnelConfigureResult>,
}

/// Every place the CLI is looked for, in order: each `PATH` directory, then
/// `~/.coc/bin`. `windows` selects `devtunnel.exe` and the `;` delimiter.
#[napi]
pub fn dev_tunnel_cli_candidates(
    path_value: String,
    home_dir: String,
    windows: bool,
) -> Vec<String> {
    cli::cli_candidates(&path_value, &home_dir, windows)
}

/// Run `devtunnel args…`, killing its tree after `timeoutMs`. Never rejects:
/// a missing binary, a timeout or a non-zero exit is in the result.
#[napi(ts_return_type = "Promise<DevTunnelCliResult>")]
pub fn run_dev_tunnel_cli(
    cli_path: String,
    args: Vec<String>,
    timeout_ms: f64,
) -> AsyncTask<Blocking<DevTunnelCliResult>> {
    AsyncTask::new(Blocking::new(move || {
        Ok(run_cli(Path::new(&cli_path), &args, timeout_ms).into())
    }))
}

/// Given the results of the commands run so far, the next reconcile command
/// or the outcome: create-or-reuse the tunnel, then keep exactly one HTTP
/// binding on `port`.
#[napi]
pub fn dev_tunnel_reconcile_step(
    tunnel_id: String,
    port: f64,
    results: Vec<DevTunnelCliResult>,
) -> DevTunnelReconcileStep {
    let results: Vec<CliResult> = results.into_iter().map(Into::into).collect();
    match cli::reconcile_step(&tunnel_id, port, &results) {
        ReconcileStep::Run(args) => DevTunnelReconcileStep { args: Some(args), result: None },
        ReconcileStep::Done(result) => {
            DevTunnelReconcileStep { args: None, result: Some(result.into()) }
        }
    }
}

/// The unique HTTP ports in `devtunnel port list` output (JSON or table).
#[napi]
pub fn parse_dev_tunnel_http_ports(output: String) -> Vec<f64> {
    cli::parse_http_ports(&output)
}

/// The single HTTP port in a `port list` result; `null` when the call failed
/// or there is not exactly one.
#[napi]
pub fn dev_tunnel_single_http_port(result: DevTunnelCliResult) -> Option<f64> {
    cli::single_http_port(&result.into())
}

/// The default user-facing message for a failure category.
#[napi]
pub fn dev_tunnel_error_message(category: String) -> Result<String> {
    ErrorCategory::parse(&category)
        .map(|category| category.default_message().to_owned())
        .ok_or_else(|| {
            Error::new(Status::InvalidArg, format!("unknown dev tunnel error category {category}"))
        })
}

/// A duration in milliseconds from its environment variable's raw value.
/// `setting` is `cli-timeout`, `url-timeout`, `restart-interval` or
/// `liveness-interval`.
#[napi]
pub fn resolve_dev_tunnel_duration_ms(setting: String, raw: Option<String>) -> Result<f64> {
    DurationSetting::parse(&setting).map(|setting| setting.resolve_ms(raw.as_deref())).ok_or_else(
        || Error::new(Status::InvalidArg, format!("unknown dev tunnel duration {setting}")),
    )
}

/// Reconnect delay for attempt `index`, jittered ±20% by `random` in `[0, 1)`.
#[napi]
pub fn compute_dev_tunnel_backoff_ms(index: f64, random: f64) -> f64 {
    compute_backoff_ms(index, random)
}

/// One reconnect delay and its one-based attempt number.
#[napi(object)]
pub struct DevTunnelReconnectDelay {
    pub delay_ms: f64,
    pub attempt: u32,
}

/// Reconnect episode and liveness state for one managed host.
#[napi]
pub struct NativeDevTunnelHostRecovery {
    recovery: HostRecovery,
}

#[napi]
impl NativeDevTunnelHostRecovery {
    #[napi(constructor)]
    pub fn new() -> Self {
        Self { recovery: HostRecovery::default() }
    }

    #[napi]
    pub fn end_episode(&mut self) {
        self.recovery.end_episode();
    }

    #[napi]
    pub fn reset(&mut self) {
        self.recovery.reset();
    }

    #[napi]
    pub fn nudge(&mut self) {
        self.recovery.nudge();
    }

    #[napi]
    pub fn attempt_failed(&mut self, notify_on_new_episode: bool) -> bool {
        self.recovery.attempt_failed(notify_on_new_episode)
    }

    #[napi]
    pub fn disconnected(&mut self) -> bool {
        self.recovery.disconnected()
    }

    #[napi]
    pub fn next_delay(&mut self, random: f64) -> DevTunnelReconnectDelay {
        let (delay_ms, attempt) = self.recovery.next_delay(random);
        DevTunnelReconnectDelay { delay_ms, attempt }
    }

    #[napi]
    pub fn probe_result(&mut self, hosts: Option<f64>) -> bool {
        self.recovery.probe_result(hosts)
    }
}

/// A public URL's parts.
#[napi(object)]
pub struct DevTunnelPublicUrlParts {
    pub code: String,
    pub port: u32,
    pub cluster: String,
}

#[napi]
pub fn parse_dev_tunnel_public_url(url: String) -> Option<DevTunnelPublicUrlParts> {
    url::parse_public_url(&url).map(|parts| DevTunnelPublicUrlParts {
        code: parts.code,
        port: parts.port,
        cluster: parts.cluster,
    })
}

#[napi]
pub fn canonical_dev_tunnel_public_url(url: String) -> Option<String> {
    url::canonical_public_url(&url)
}

/// The cached URL with `port` swapped in (kept when absent).
#[napi]
pub fn derive_dev_tunnel_public_url(
    known_url: Option<String>,
    port: Option<f64>,
) -> Option<String> {
    url::derive_public_url(known_url.as_deref(), port)
}

#[napi]
pub fn dev_tunnel_url_matches_port(url: String, port: f64) -> bool {
    url::url_matches_port(&url, port)
}

/// The public URL for `port` in captured `devtunnel host` output.
#[napi]
pub fn select_dev_tunnel_url(text: String, port: f64) -> Option<String> {
    url::select_url(&text, port)
}

/// The canonical URL for `port` in `devtunnel port list` output.
#[napi]
pub fn dev_tunnel_port_list_url(output: String, port: f64) -> Option<String> {
    url::port_list_url(&output, port)
}

/// Connected hosts reported by `devtunnel show <id>`.
#[napi]
pub fn parse_dev_tunnel_host_connections(output: String) -> Option<f64> {
    url::parse_host_connections(&output)
}

/// `<computer-name>-<suffix>` (suffix default `coc`).
#[napi]
pub fn default_dev_tunnel_id(computer_name: String, suffix: Option<String>) -> String {
    config::default_tunnel_id(&computer_name, suffix.as_deref())
}

/// A validated `desktop-devtunnel.json`, or the reason it is not one.
#[napi(object)]
pub struct DevTunnelConfigParse {
    pub tunnel_id: Option<String>,
    pub enabled: Option<bool>,
    pub version: Option<f64>,
    pub public_url: Option<String>,
    /// Set when the text is not a valid config; the other fields are absent.
    pub error: Option<String>,
}

impl From<std::result::Result<DevTunnelConfig, config::ConfigError>> for DevTunnelConfigParse {
    fn from(result: std::result::Result<DevTunnelConfig, config::ConfigError>) -> Self {
        match result {
            Ok(config) => Self {
                tunnel_id: Some(config.tunnel_id),
                enabled: Some(config.enabled),
                version: Some(config.version),
                public_url: config.public_url,
                error: None,
            },
            Err(error) => Self {
                tunnel_id: None,
                enabled: None,
                version: None,
                public_url: None,
                error: Some(error.0),
            },
        }
    }
}

/// Parse and validate the file's text (`invalid JSON` is an error too).
#[napi]
pub fn parse_dev_tunnel_config_text(text: String) -> DevTunnelConfigParse {
    config::parse_config_text(&text).into()
}

/// Validate a value given as JSON text (`JSON.stringify(value)`); `null` or
/// absent text is "not a JSON object".
#[napi]
pub fn parse_dev_tunnel_config_value(json: Option<String>) -> DevTunnelConfigParse {
    let value = json.as_deref().and_then(Json::parse).unwrap_or(Json::Null);
    config::parse_config_value(&value).into()
}

/// The file's bytes for a valid config given as JSON text, or the
/// validation error.
#[napi(object)]
pub struct DevTunnelConfigFormat {
    pub text: Option<String>,
    pub error: Option<String>,
}

#[napi]
pub fn format_dev_tunnel_config(json: Option<String>) -> DevTunnelConfigFormat {
    let value = json.as_deref().and_then(Json::parse).unwrap_or(Json::Null);
    match config::parse_config_value(&value) {
        Ok(config) => {
            DevTunnelConfigFormat { text: Some(config::format_config(&config)), error: None }
        }
        Err(error) => DevTunnelConfigFormat { text: None, error: Some(error.0) },
    }
}

/// One host event. `kind` is `"output"` (with `data`) or `"exit"` (with
/// `code`, or `signal` such as `"SIGKILL"` on Unix).
#[napi(object)]
pub struct DevTunnelHostEvent {
    pub kind: String,
    pub data: Option<String>,
    pub code: Option<i32>,
    pub signal: Option<String>,
}

impl From<HostEvent> for DevTunnelHostEvent {
    fn from(event: HostEvent) -> Self {
        match event {
            HostEvent::Output(data) => {
                Self { kind: "output".into(), data: Some(data), code: None, signal: None }
            }
            HostEvent::Exit { code, signal } => {
                Self { kind: "exit".into(), data: None, code, signal }
            }
        }
    }
}

/// A running `devtunnel host` child.
#[napi]
pub struct NativeDevTunnelHost {
    process: HostProcess,
}

#[napi]
impl NativeDevTunnelHost {
    /// Spawn `cliPath args…`. Output and the exit (last, once) arrive through
    /// `onEvent`. Throws when the program cannot be started.
    #[napi(constructor)]
    pub fn new(
        cli_path: String,
        args: Vec<String>,
        on_event: Function<'_, DevTunnelHostEvent, ()>,
    ) -> Result<Self> {
        let deliver = on_event
            .build_threadsafe_function::<DevTunnelHostEvent>()
            .callee_handled::<false>()
            .max_queue_size::<EVENT_QUEUE>()
            .build()?;
        let process = HostProcess::spawn(Path::new(&cli_path), &args, move |event| {
            deliver.call(event.into(), ThreadsafeFunctionCallMode::Blocking);
        })
        .map_err(|error| {
            Error::new(Status::GenericFailure, format!("spawn {cli_path} failed: {error}"))
        })?;
        Ok(Self { process })
    }

    #[napi(getter)]
    pub fn pid(&self) -> u32 {
        self.process.pid()
    }

    /// Kill the whole process tree. Best-effort; a no-op after the exit.
    #[napi]
    pub fn kill(&self) {
        self.process.kill();
    }
}
