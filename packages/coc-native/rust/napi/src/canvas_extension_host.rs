//! N-API binding for the host of one running canvas extension
//! (`coc_native_core::canvas_extensions::host`). `src/canvas-extension-host.ts`
//! wraps it: Node answers what only CoC's services know, everything else
//! about the extension's session runs here.

use coc_native_core::canvas_extensions::host::script_tools;
use coc_native_core::canvas_extensions::host::{
    ExtensionHost, HostEvent, HostOptions, HostRequest,
};
use coc_native_core::jsonrpc_stdio::SpawnOptions;
use coc_native_core::transcripts::json::Json;
use napi::bindgen_prelude::Function;
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use napi::{Error, Result, Status};
use napi_derive::napi;

const EVENT_QUEUE: usize = 4096;

#[napi(object)]
pub struct CanvasExtensionHostStart {
    /// The Node executable, its arguments and the whole environment
    /// (`[name, value]` pairs).
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<Vec<String>>,
    pub cwd: String,
    pub workspace_id: String,
    pub process_id: String,
    pub data_dir: String,
    pub extension_key: String,
    pub extension_path: String,
    pub generated_id: Option<String>,
    /// The installed Copilot SDK's protocol version.
    pub protocol_version: f64,
    /// Replaces every request deadline.
    pub timeout_ms: Option<f64>,
    /// The `call` methods this caller answers.
    pub callbacks: Vec<String>,
}

/// One thing the host tells Node, in order:
///
/// - `log`: `text`, a line for the server log.
/// - `joined`: `text`, JSON `{ declarations, tools, commands }`.
/// - `startFailed`: `error`; the process is gone.
/// - `stopped`: `running` is false from now on; comes before the failures of
///   what was pending.
/// - `call`: `id`, `method` and `text` (JSON params); answer with `answer`.
/// - `abort`: `id`, and `error`, the reason when there is one.
/// - `reply`: `id`, and `text` (JSON) or `error` (JSON `{ message, code?,
///   data? }`), the outcome of a request.
#[napi(object)]
#[derive(Default)]
pub struct CanvasExtensionHostEvent {
    pub kind: String,
    pub id: Option<u32>,
    pub method: Option<String>,
    pub text: Option<String>,
    pub error: Option<String>,
}

impl From<HostEvent> for CanvasExtensionHostEvent {
    fn from(event: HostEvent) -> Self {
        let kind = |kind: &str| Self { kind: kind.to_owned(), ..Self::default() };
        match event {
            HostEvent::Log { line } => Self { text: Some(line), ..kind("log") },
            HostEvent::Joined { registrations } => {
                Self { text: Some(registrations), ..kind("joined") }
            }
            HostEvent::StartFailed { message } => {
                Self { error: Some(message), ..kind("startFailed") }
            }
            HostEvent::Stopped => kind("stopped"),
            HostEvent::Call { id, method, params } => Self {
                id: Some(id),
                method: Some(method.to_owned()),
                text: Some(params),
                ..kind("call")
            },
            HostEvent::Abort { id, reason } => {
                Self { id: Some(id), error: reason, ..kind("abort") }
            }
            HostEvent::Reply { request, result } => {
                let (text, error) = match result {
                    Ok(text) => (Some(text), None),
                    Err(error) => (None, Some(error)),
                };
                Self { id: Some(request), text, error, ..kind("reply") }
            }
        }
    }
}

/// One running canvas extension. Dropping it kills the process.
#[napi]
pub struct NativeCanvasExtensionHost {
    inner: ExtensionHost,
}

#[napi]
impl NativeCanvasExtensionHost {
    /// Starts the extension. Events do not keep Node running.
    #[napi(constructor)]
    pub fn new(
        options: CanvasExtensionHostStart,
        on_event: Function<'_, CanvasExtensionHostEvent, ()>,
    ) -> Result<Self> {
        let deliver = on_event
            .build_threadsafe_function::<CanvasExtensionHostEvent>()
            .callee_handled::<false>()
            .max_queue_size::<EVENT_QUEUE>()
            .weak::<true>()
            .build()?;
        let env = options.env.into_iter().filter_map(|pair| {
            let mut pair = pair.into_iter();
            Some((pair.next()?, pair.next()?))
        });
        let options = HostOptions {
            spawn: SpawnOptions {
                command: options.command,
                args: options.args,
                cwd: Some(options.cwd.clone()),
                env: Some(env.collect()),
            },
            workspace_id: options.workspace_id,
            process_id: options.process_id,
            data_dir: options.data_dir,
            extension_key: options.extension_key,
            extension_path: options.extension_path,
            working_directory: options.cwd,
            generated_id: options.generated_id,
            protocol_version: options.protocol_version,
            timeout_ms: options.timeout_ms,
            callbacks: options.callbacks,
        };
        let inner = ExtensionHost::start(options, move |event| {
            deliver.call(event.into(), ThreadsafeFunctionCallMode::Blocking);
        });
        Ok(Self { inner })
    }

    /// Whether the extension still takes requests.
    #[napi(getter)]
    pub fn running(&self) -> bool {
        self.inner.running()
    }

    /// Ask the extension for `op` (`open`, `invoke`, `close`, `callTool`,
    /// `runCommand` or `dispose`) with JSON `params`. The outcome is the
    /// `reply` event for `id`.
    #[napi]
    pub fn request(&self, id: u32, op: String, params: String) -> Result<()> {
        let op = match op.as_str() {
            "open" => HostRequest::Open,
            "invoke" => HostRequest::Invoke,
            "close" => HostRequest::Close,
            "callTool" => HostRequest::CallTool,
            "runCommand" => HostRequest::RunCommand,
            "dispose" => HostRequest::Dispose,
            _ => {
                let message = format!("unknown canvas extension request {op}");
                return Err(Error::new(Status::InvalidArg, message));
            }
        };
        self.inner.request(id, op, params);
        Ok(())
    }

    /// Give up on a `callTool` or `runCommand` request.
    #[napi]
    pub fn cancel(&self, id: u32) {
        self.inner.cancel(id);
    }

    /// Answer a `call` with JSON text, or with the `error` it failed with.
    #[napi]
    pub fn answer(&self, id: u32, result: Option<String>, error: Option<String>) {
        let result = match error {
            Some(error) => Err(error),
            None => Ok(result.unwrap_or_else(|| "null".to_owned())),
        };
        self.inner.answer(id, result);
    }

    /// One process output event of the owning conversation, as JSON text,
    /// with the conversation snapshot the event needs.
    #[napi]
    pub fn output(&self, event: String, snapshot: Option<String>) {
        self.inner.output(event, snapshot);
    }

    /// Revoke outstanding scripts and tool requests at once.
    #[napi]
    pub fn cancel_scripts(&self) {
        self.inner.cancel_scripts();
    }
}

/// Whether a canvas script may call this tool: registered, scriptable,
/// read-only, not `run_tool_script`.
#[napi]
pub fn canvas_ext_is_script_tool(name: String) -> bool {
    script_tools::is_extension_script_tool(&name)
}

/// The problem with an extension's declared script tools (JSON text), or
/// null when they are valid.
#[napi]
pub fn canvas_ext_script_tools_error(tools: String) -> Option<String> {
    script_tools::validate(Json::parse(&tools).as_ref()).err()
}
