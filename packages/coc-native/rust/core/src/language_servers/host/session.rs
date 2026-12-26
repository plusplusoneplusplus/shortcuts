//! One language-server process session: starting it and its handshake,
//! restarts after a crash, the idle stop, teardown, the server's own requests
//! and the requests in flight. What each step means for the state a user sees
//! is decided by [`SessionLifecycle`]; this moves the process and publishes.

use std::collections::BTreeMap;
use std::path::Path;

use super::bridge::{gave_up, StartWaiter};
use super::definition::{Definition, Prepared};
use super::watched_files::{watched_patterns, FilePattern, WatchedFiles, DID_CHANGE_WATCHED_FILES};
use super::{
    flavor, with_added, Host, HostOptions, Msg, Timer, TimerKey, DEFAULT_IDLE_TIMEOUT_MS,
    DEFAULT_KILL_GRACE_MS, DEFAULT_REQUEST_TIMEOUT_MS, DEFAULT_START_TIMEOUT_MS,
};
use crate::child_process::{SIGKILL, SIGTERM};
use crate::forge_skills::node_path;
use crate::jsonrpc_stdio::CallError;
use crate::language_servers::client_requests::{
    configuration_response, Registrations, DEFAULT_CLIENT_CAPABILITIES,
};
use crate::language_servers::config_store::obj;
use crate::language_servers::connection::{LspClient, LspEvent, LspSpawnOptions, METHOD_NOT_FOUND};
use crate::language_servers::prime_document::{resolve_prime_document, PrimeLimits};
use crate::language_servers::session_lifecycle::{
    ExitOutcome, LifecycleOptions, SessionLifecycle, SessionStatus,
};
use crate::language_servers::uri_mapping::{path_to_file_url, resolve};
use crate::store::task_group_domain::now_iso;
use crate::transcripts::json::Json;

const SHUTDOWN_TIMEOUT_MS: f64 = 2_000.0;

pub(super) const SEMANTIC_TOKENS_REFRESH: &str = "workspace/semanticTokens/refresh";

/// Why a request got no result: a code the browser knows and a message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct RequestError {
    pub code: &'static str,
    pub message: String,
}

impl RequestError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }

    pub fn cancelled(method: &str) -> Self {
        Self::new("cancelled", format!("{method} was cancelled"))
    }
}

/// Who waits for a server's answer.
#[derive(Clone, Copy, Debug)]
pub(super) enum Pending {
    Initialize,
    Shutdown,
    /// A browser's request, by host id.
    Browser(u64),
    /// An external file's semantic tokens, by host id.
    External(u64),
    /// A library class's text, by host id.
    JavaClass(u64),
}

#[derive(Debug)]
enum Phase {
    /// No process.
    Off,
    /// `initialize` is in flight.
    Starting,
    Live,
    /// The handshake failed; waiting for the process to be gone.
    Failing(RequestError),
    /// Stopping: `shutdown` is in flight.
    ShuttingDown,
    /// Stopping: waiting for the process to be gone.
    Ending,
}

struct Process {
    client: LspClient,
    /// Tells this process's late events from its successor's.
    epoch: u64,
    /// By request id, so failures go out in the order the requests did.
    pending: BTreeMap<u32, Pending>,
    /// Its traffic is over; only the exit still matters.
    closed: bool,
    exited: bool,
}

pub(super) struct Session {
    pub key: String,
    workspace_id: String,
    definition: Definition,
    root_path: String,
    /// The whole environment when the workspace adds search paths. Never
    /// reported.
    env: Option<Vec<(String, String)>>,
    runtime: Prepared,
    /// `runtime` was resolved just now, for the first start.
    fresh: bool,
    pub lifecycle: SessionLifecycle,
    registrations: Registrations,
    /// What the watched-files thread follows for this process.
    watching: Vec<FilePattern>,
    phase: Phase,
    process: Option<Process>,
    waiters: Vec<StartWaiter>,
    /// A user's restart is under way; another one changes nothing.
    pub restarting: bool,
    stop_detail: Option<&'static str>,
    restart_timer: Option<TimerKey>,
    idle_timer: Option<TimerKey>,
    kill_timers: [Option<TimerKey>; 2],
    disposed: bool,
    request_timeout_ms: f64,
    idle_timeout_ms: f64,
}

impl Session {
    pub fn new(
        key: String,
        workspace_id: String,
        definition: Definition,
        root_path: String,
        env: Option<Vec<(String, String)>>,
        options: &HostOptions,
    ) -> Self {
        let runtime = definition.prepare(
            &root_path,
            env.as_deref(),
            &options.facts,
            &options.data_dir,
            &workspace_id,
        );
        let fields = &definition.fields;
        let lifecycle = SessionLifecycle::new(LifecycleOptions {
            definition_id: fields.id.clone(),
            display_name: fields.display_name.clone(),
            runtime_label: runtime.runtime_label.clone(),
            root_path: root_path.clone(),
            command: runtime.command.clone(),
            command_label: runtime.command_label.clone(),
            unavailable_detail: runtime.unavailable_detail.clone(),
            recovery_command: runtime.recovery_command.clone(),
            max_restarts: None,
            restart_backoff_ms: None,
            win32: cfg!(windows),
        });
        Self {
            key,
            workspace_id,
            request_timeout_ms: fields
                .request_timeout_ms
                .or(options.request_timeout_ms)
                .unwrap_or(DEFAULT_REQUEST_TIMEOUT_MS),
            idle_timeout_ms: fields
                .idle_timeout_ms
                .or(options.idle_timeout_ms)
                .unwrap_or(DEFAULT_IDLE_TIMEOUT_MS),
            definition,
            root_path,
            env,
            runtime,
            fresh: true,
            lifecycle,
            registrations: Registrations::default(),
            watching: Vec::new(),
            phase: Phase::Off,
            process: None,
            waiters: Vec::new(),
            restarting: false,
            stop_detail: None,
            restart_timer: None,
            idle_timer: None,
            kill_timers: [None, None],
            disposed: false,
        }
    }

    fn id(&self) -> &str {
        &self.definition.fields.id
    }

    fn is_live(&self) -> bool {
        matches!(self.phase, Phase::Live)
    }

    fn stderr(&self) -> String {
        self.process.as_ref().map(|process| process.client.stderr()).unwrap_or_default()
    }

    /// The process's traffic is over: takes what was still waiting on it.
    fn close_traffic(&mut self) -> Vec<Pending> {
        let Some(process) = &mut self.process else { return Vec::new() };
        process.closed = true;
        process.client.close();
        std::mem::take(&mut process.pending).into_values().collect()
    }

    fn workspace_folder(&self) -> Json {
        let root = resolve(flavor(), &[&self.root_path]);
        obj([
            ("uri", Json::Str(path_to_file_url(flavor(), &root).unwrap_or_default())),
            ("name", Json::Str(node_path::basename(&root))),
        ])
    }

    fn initialize_params(&self) -> Json {
        let folder = self.workspace_folder();
        let mut params = obj([
            ("processId", Json::Num(f64::from(std::process::id()))),
            ("clientInfo", obj([("name", Json::Str("CoC".to_owned()))])),
            ("rootUri", folder.get("uri").cloned().unwrap_or(Json::Null)),
            ("workspaceFolders", Json::Arr(vec![folder])),
            ("capabilities", Json::parse(DEFAULT_CLIENT_CAPABILITIES).unwrap_or(Json::Null)),
        ]);
        if let (Json::Obj(entries), Some(options)) =
            (&mut params, &self.runtime.initialization_options)
        {
            entries.push(("initializationOptions".to_owned(), options.clone()));
        }
        params
    }

    fn notify(&self, method: &str, params: &Json) -> bool {
        self.process.as_ref().is_some_and(|process| {
            process.client.notify(method, Some(&params.stringify())).unwrap_or(false)
        })
    }

    fn request(
        &mut self,
        method: &str,
        params: Option<&Json>,
        timeout_ms: f64,
        suspendable: bool,
        pending: Pending,
    ) -> Result<u32, RequestError> {
        let closed =
            || RequestError::new("closed", format!("Connection is closed; {method} was not sent"));
        let process = self.process.as_mut().ok_or_else(closed)?;
        let text = params.map(Json::stringify);
        match process.client.request(method, text.as_deref(), Some(timeout_ms), suspendable) {
            Ok(id) => {
                process.pending.insert(id, pending);
                Ok(id)
            }
            Err(CallError::Closed(_)) => Err(closed()),
            Err(_) => {
                Err(RequestError::new("write-failed", format!("{method} could not be written")))
            }
        }
    }
}

fn did_close(uri: &str) -> Json {
    obj([("textDocument", obj([("uri", Json::Str(uri.to_owned()))]))])
}

/// `params.textDocument.uri`, when it is a string.
pub(super) fn text_document_uri(params: Option<&Json>) -> Option<&str> {
    params?.get("textDocument")?.get("uri")?.as_str()
}

impl Host {
    // ------------------------------------------------------- references

    /// One more document holds the session.
    pub(super) fn attach(&mut self, serial: u32) {
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        session.lifecycle.attach();
        let timer = session.idle_timer.take();
        self.cancel_timer(timer);
    }

    /// One document let go. The process stops after the idle interval once
    /// nothing holds the session.
    pub(super) fn detach(&mut self, serial: u32) {
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        if !session.lifecycle.release() || session.disposed {
            return;
        }
        let (previous, delay) = (session.idle_timer.take(), session.idle_timeout_ms);
        self.cancel_timer(previous);
        let timer = self.schedule(delay, Timer::Idle(serial));
        if let Some(session) = self.sessions.get_mut(&serial) {
            session.idle_timer = Some(timer);
        }
    }

    pub(super) fn idle_due(&mut self, serial: u32) {
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        session.idle_timer = None;
        if session.lifecycle.idle_due() {
            self.stop(serial, Some("Stopped after idle timeout"));
        }
    }

    // ------------------------------------------------------------ start

    /// Tells `waiter` once the session is ready, starting it if needed.
    /// Concurrent callers share one attempt, and one that arrives while the
    /// old process is still stopping waits for its successor.
    pub(super) fn start(&mut self, serial: u32, waiter: StartWaiter) {
        let Some(session) = self.sessions.get_mut(&serial) else {
            return self.started(serial, waiter, Err(RequestError::new("closed", "Closed")));
        };
        if session.disposed {
            let message = format!("Language server {} is disposed", session.id());
            return self.started(serial, waiter, Err(RequestError::new("failed", message)));
        }
        match session.phase {
            Phase::Live => self.started(serial, waiter, Ok(())),
            Phase::Off => {
                session.waiters.push(waiter);
                self.launch(serial);
            }
            _ => session.waiters.push(waiter),
        }
    }

    fn launch(&mut self, serial: u32) {
        let options = &self.options;
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        let timer = session.restart_timer.take();
        // The executable and toolchain are resolved again before every start.
        if !std::mem::take(&mut session.fresh) {
            session.runtime = session.definition.prepare(
                &session.root_path,
                session.env.as_deref(),
                &options.facts,
                &options.data_dir,
                &session.workspace_id,
            );
        }
        let runtime = session.runtime.clone();
        session.lifecycle.prepared(
            runtime.command.clone(),
            runtime.runtime_label,
            runtime.command_label,
            runtime.unavailable_detail,
            runtime.recovery_command,
        );
        session.lifecycle.begin_launch(&now_iso());
        session.registrations.reset();
        // Never a shell: the command and arguments stay a structured vector,
        // so nothing in a repository can be executed as script.
        let spawn = LspSpawnOptions {
            command: runtime.command,
            args: runtime.args,
            cwd: Some(session.root_path.clone()),
            env: with_added(session.env.clone(), runtime.env_add),
        };
        self.cancel_timer(timer);
        self.watch_files(serial);
        self.publish(serial);

        let epoch = self.new_id();
        let tx = self.tx.clone();
        let spawned = LspClient::spawn(&spawn, 0.0, move |events| {
            let _ = tx.send(Msg::Lsp { serial, epoch, events });
        });
        let start_timeout = self.options.start_timeout_ms.unwrap_or(DEFAULT_START_TIMEOUT_MS);
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        match spawned {
            Err(failure) => {
                // A missing or unrunnable executable is configuration, not a
                // crash.
                session.lifecycle.spawn_failed(failure.code.as_deref(), &failure.message, "");
                self.warn(format!("session error: {}", failure.message));
                self.publish(serial);
                let error = RequestError::new("closed", "Language server could not start");
                self.settle_waiters(serial, &Err(error));
            }
            Ok(client) => {
                if session.runtime.pull_diagnostics {
                    client.enable_pull_diagnostics();
                }
                session.process = Some(Process {
                    client,
                    epoch,
                    pending: BTreeMap::new(),
                    closed: false,
                    exited: false,
                });
                session.phase = Phase::Starting;
                let params = session.initialize_params();
                if let Err(error) = session.request(
                    "initialize",
                    Some(&params),
                    start_timeout,
                    true,
                    Pending::Initialize,
                ) {
                    self.fail_handshake(serial, error);
                }
            }
        }
    }

    fn finish_handshake(&mut self, serial: u32, result: Option<Json>) {
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        session.notify("initialized", &Json::Obj(Vec::new()));
        if let Some(settings) = &session.runtime.settings {
            session
                .notify("workspace/didChangeConfiguration", &obj([("settings", settings.clone())]));
        }
        let registrations = session.registrations.to_json();
        session.lifecycle.handshake_succeeded(result.as_ref(), registrations);
        session.phase = Phase::Live;
        self.publish(serial);
        self.settle_waiters(serial, &Ok(()));
    }

    /// The process gets the same escalation as one being stopped; callers
    /// hear of the failure once it is gone.
    fn fail_handshake(&mut self, serial: u32, error: RequestError) {
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        session.phase = Phase::Failing(error);
        session.close_traffic();
        self.terminate(serial);
    }

    fn settle_waiters(&mut self, serial: u32, outcome: &Result<(), RequestError>) {
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        for waiter in std::mem::take(&mut session.waiters) {
            self.started(serial, waiter, outcome.clone());
        }
    }

    // ------------------------------------------------------------- stop

    /// User-initiated restart: clears the backoff budget, so a session that
    /// gave up can be revived.
    pub(super) fn restart(&mut self, serial: u32, waiter: StartWaiter) {
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        session.lifecycle.reset_restarts();
        session.waiters.push(waiter);
        self.stop(serial, None);
    }

    /// Stops the process for good; the session goes once it is gone.
    pub(super) fn dispose_session(&mut self, serial: u32) {
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        session.disposed = true;
        self.stop(serial, Some("Session disposed"));
    }

    /// Stops the process, keeping the session. Whoever waits for a start by
    /// the time it is gone gets a new process.
    fn stop(&mut self, serial: u32, detail: Option<&'static str>) {
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        session.stop_detail = detail;
        let timers = [session.restart_timer.take(), session.idle_timer.take()];
        match session.phase {
            Phase::Off => self.finish_stop(serial),
            Phase::Starting | Phase::Live => {
                session.phase = Phase::ShuttingDown;
                let sent = session.request(
                    "shutdown",
                    Some(&Json::Null),
                    SHUTDOWN_TIMEOUT_MS,
                    false,
                    Pending::Shutdown,
                );
                if sent.is_err() {
                    self.shutdown_answered(serial, false);
                }
            }
            Phase::Failing(_) => session.phase = Phase::Ending,
            Phase::ShuttingDown | Phase::Ending => {}
        }
        for timer in timers {
            self.cancel_timer(timer);
        }
    }

    /// `shutdown` was answered, or failed: a server that will not shut down
    /// cleanly is killed all the same.
    fn shutdown_answered(&mut self, serial: u32, clean: bool) {
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        if clean {
            if let Some(process) = &session.process {
                let _ = process.client.notify("exit", None);
            }
        }
        session.phase = Phase::Ending;
        let pending = session.close_traffic();
        self.fail_pending(serial, pending, "Language server stopped");
        self.terminate(serial);
    }

    /// Ends the process and calls [`Self::process_gone`] once it is really
    /// gone: a signal first, then an unignorable kill after the grace period.
    /// A server that traps `SIGTERM` must not outlive CoC.
    fn terminate(&mut self, serial: u32) {
        let Some(process) = self.sessions.get(&serial).and_then(|s| s.process.as_ref()) else {
            return self.process_gone(serial);
        };
        if process.exited {
            return self.process_gone(serial);
        }
        process.client.kill(SIGTERM);
        let grace = self.options.kill_grace_ms.unwrap_or(DEFAULT_KILL_GRACE_MS);
        let timers = [
            Some(self.schedule(grace, Timer::Kill(serial))),
            // Nothing survives SIGKILL, but a teardown that waits forever on
            // one is worse than one that gives up and lets the rest proceed.
            Some(self.schedule(grace * 2.0, Timer::GiveUp(serial))),
        ];
        if let Some(session) = self.sessions.get_mut(&serial) {
            session.kill_timers = timers;
        }
    }

    pub(super) fn kill_due(&mut self, serial: u32) {
        if let Some(process) = self.sessions.get(&serial).and_then(|s| s.process.as_ref()) {
            process.client.kill(SIGKILL);
        }
    }

    pub(super) fn give_up_due(&mut self, serial: u32) {
        if let Some(session) = self.sessions.get(&serial) {
            self.warn(format!("Language server {} did not exit after SIGKILL", session.id()));
        }
        self.process_gone(serial);
    }

    fn process_gone(&mut self, serial: u32) {
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        let timers = std::mem::take(&mut session.kill_timers);
        let phase = std::mem::replace(&mut session.phase, Phase::Off);
        if let Phase::Failing(error) = phase {
            let stderr = session.stderr();
            session.process = None;
            let changed = session.lifecycle.handshake_failed(
                error.code == "timeout",
                Some(&error.message),
                &stderr,
            );
            if changed {
                self.publish(serial);
            }
            self.settle_waiters(serial, &Err(error));
        } else {
            session.process = None;
            self.finish_stop(serial);
        }
        for timer in timers {
            self.cancel_timer(timer);
        }
    }

    fn finish_stop(&mut self, serial: u32) {
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        session.registrations.reset();
        session.lifecycle.stopped(session.stop_detail.take());
        let (disposed, wanted) = (session.disposed, !session.waiters.is_empty());
        self.watch_files(serial);
        self.publish(serial);
        if disposed {
            let error = RequestError::new("closed", "Language server stopped");
            self.settle_waiters(serial, &Err(error));
            self.sessions.remove(&serial);
            self.settle_close_waiters();
        } else if wanted {
            self.launch(serial);
        }
    }

    /// The host is going away without a teardown: kill everything.
    pub(super) fn abandon(&mut self) {
        for session in self.sessions.values() {
            if let Some(process) = &session.process {
                process.client.kill(SIGKILL);
            }
        }
    }

    // ---------------------------------------------------------- process

    pub(super) fn server_events(&mut self, serial: u32, epoch: u64, events: Vec<LspEvent>) {
        for event in events {
            // A restart leaves the previous process's late events in flight.
            let Some(process) = self
                .sessions
                .get_mut(&serial)
                .and_then(|session| session.process.as_mut())
                .filter(|process| process.epoch == epoch)
            else {
                return;
            };
            if process.closed && !matches!(event, LspEvent::Exit { .. }) {
                continue;
            }
            match event {
                LspEvent::Notification { method, params } => {
                    let params = params.as_deref().and_then(Json::parse);
                    if method == "$/progress" {
                        self.server_progress(serial, params.as_ref());
                    }
                    self.forward_notification(serial, &method, params.as_ref());
                }
                LspEvent::Request { id, method, params } => {
                    let params = params.as_deref().and_then(Json::parse);
                    self.answer_server(serial, &id, &method, params.as_ref());
                }
                LspEvent::Result { id, result } => {
                    if let Some(pending) = process.pending.remove(&id) {
                        let result = result.as_deref().and_then(Json::parse);
                        self.server_answered(serial, pending, Ok(result));
                    }
                }
                LspEvent::Failure { id, failure, error } => {
                    if let Some(pending) = process.pending.remove(&id) {
                        if let Pending::Browser(request) = pending {
                            if gave_up(&error) && self.ask_again(request) {
                                continue;
                            }
                        }
                        let error = RequestError::new(failure, error.message);
                        self.server_answered(serial, pending, Err(error));
                    }
                }
                LspEvent::Report { message } => self.warn(format!("session error: {message}")),
                LspEvent::Exit { how } => self.process_exited(serial, &how),
            }
        }
    }

    fn server_answered(
        &mut self,
        serial: u32,
        pending: Pending,
        outcome: Result<Option<Json>, RequestError>,
    ) {
        match pending {
            Pending::Browser(id) => self.browser_answered(id, outcome),
            Pending::External(id) => self.external_answered(id, outcome),
            Pending::JavaClass(id) => self.class_answered(id, outcome),
            Pending::Shutdown => self.shutdown_answered(serial, outcome.is_ok()),
            Pending::Initialize => {
                // A session being stopped no longer wants the handshake.
                let starting = self
                    .sessions
                    .get(&serial)
                    .is_some_and(|session| matches!(session.phase, Phase::Starting));
                match outcome {
                    Ok(result) if starting => self.finish_handshake(serial, result),
                    Err(error) if starting => self.fail_handshake(serial, error),
                    _ => {}
                }
            }
        }
    }

    fn process_exited(&mut self, serial: u32, how: &str) {
        const CLOSED: &str = "Language server closed the connection";
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        if let Some(process) = &mut session.process {
            process.exited = true;
        }
        let pending = session.close_traffic();
        match session.phase {
            Phase::Off => {}
            Phase::Starting => {
                session.phase = Phase::Failing(RequestError::new("closed", CLOSED));
                self.process_gone(serial);
            }
            Phase::Failing(_) | Phase::Ending => self.process_gone(serial),
            Phase::ShuttingDown => {
                session.phase = Phase::Ending;
                self.fail_pending(serial, pending, CLOSED);
                self.process_gone(serial);
            }
            Phase::Live => {
                let (browser, external): (Vec<_>, Vec<_>) =
                    pending.into_iter().partition(|p| matches!(p, Pending::Browser(_)));
                self.fail_pending(serial, browser, CLOSED);
                let Some(session) = self.sessions.get_mut(&serial) else { return };
                let stderr = session.stderr();
                session.process = None;
                session.phase = Phase::Off;
                session.registrations.reset();
                let outcome = session.lifecycle.process_exited(how, &stderr);
                self.watch_files(serial);
                self.publish(serial);
                if let ExitOutcome::Restart(delay) = outcome {
                    let timer = self.schedule(delay, Timer::Restart(serial));
                    if let Some(session) = self.sessions.get_mut(&serial) {
                        session.restart_timer = Some(timer);
                    }
                }
                // Last: the next file in line starts the server again.
                self.fail_pending(serial, external, CLOSED);
            }
        }
    }

    fn fail_pending(&mut self, serial: u32, pending: Vec<Pending>, message: &str) {
        for pending in pending {
            if !matches!(pending, Pending::Initialize | Pending::Shutdown) {
                self.server_answered(serial, pending, Err(RequestError::new("closed", message)));
            }
        }
    }

    pub(super) fn restart_due(&mut self, serial: u32) {
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        session.restart_timer = None;
        if session.lifecycle.restart_due() {
            self.start(serial, StartWaiter::Automatic);
        }
    }

    fn server_progress(&mut self, serial: u32, params: Option<&Json>) {
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        let live = matches!(session.phase, Phase::Starting | Phase::Live);
        let (suspend, changed) = session.lifecycle.progress(params, live, live);
        if let (Some(suspend), Some(process)) = (suspend, &session.process) {
            process.client.set_timeouts_suspended(suspend);
        }
        if changed {
            self.publish(serial);
        }
    }

    /// The requests a language server sends back to its client.
    fn answer_server(&mut self, serial: u32, id: &str, method: &str, params: Option<&Json>) {
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        let mut registrations_changed = false;
        let result = match method {
            "workspace/configuration" => {
                configuration_response(session.runtime.settings.as_ref(), params)
            }
            "workspace/workspaceFolders" => Json::Arr(vec![session.workspace_folder()]),
            "client/registerCapability" => {
                registrations_changed = session.registrations.register(params);
                Json::Null
            }
            "client/unregisterCapability" => {
                registrations_changed = session.registrations.unregister(params);
                Json::Null
            }
            // Progress is followed from its notifications; refusing the create
            // makes some servers withhold results entirely.
            "window/workDoneProgress/create" => Json::Null,
            // Relayed to the browser, which owns the editors whose colors are
            // now stale.
            SEMANTIC_TOKENS_REFRESH => Json::Null,
            _ => {
                if let Some(process) = &session.process {
                    let message = format!("Unhandled request: {method}");
                    process.client.respond_error(id, METHOD_NOT_FOUND, &message);
                }
                return;
            }
        };
        if registrations_changed {
            let registrations = session.registrations.to_json();
            session.lifecycle.set_registrations(registrations);
        }
        if let Some(process) = &session.process {
            let _ = process.client.respond(id, &result.stringify());
        }
        if registrations_changed {
            self.watch_files(serial);
            self.publish(serial);
        }
        if method == SEMANTIC_TOKENS_REFRESH {
            self.forward_notification(serial, method, None);
        }
    }

    /// Follows the files the server's registrations name, if they changed.
    fn watch_files(&mut self, serial: u32) {
        let Some(session) = self.sessions.get_mut(&serial) else { return };
        let patterns = watched_patterns(&session.root_path, &session.registrations);
        if patterns == session.watching {
            return;
        }
        session.watching.clone_from(&patterns);
        let tx = &self.tx;
        let files = self.watched_files.get_or_insert_with(|| {
            let tx = tx.clone();
            WatchedFiles::start(Box::new(move |serial, epoch, params| {
                let _ = tx.send(Msg::Files { serial, epoch, params });
            }))
        });
        match &session.process {
            Some(process) if !patterns.is_empty() => {
                files.watch(serial, process.epoch, session.root_path.clone(), patterns);
            }
            _ => files.unwatch(serial),
        }
    }

    pub(super) fn files_changed(&mut self, serial: u32, epoch: u64, params: &Json) {
        let current = self.sessions.get(&serial).and_then(|session| session.process.as_ref());
        if current.is_some_and(|process| process.epoch == epoch) {
            self.session_notify(serial, DID_CHANGE_WATCHED_FILES, Some(params));
        }
    }

    // ---------------------------------------------------------- traffic

    /// Sends a request to a server that is ready. Returns its id, for
    /// [`Self::session_cancel`].
    pub(super) fn session_request(
        &mut self,
        serial: u32,
        method: &str,
        params: Option<&Json>,
        pending: Pending,
    ) -> Result<u32, RequestError> {
        let Some(session) = self.sessions.get_mut(&serial).filter(|session| session.is_live())
        else {
            return Err(RequestError::new("closed", "Language server is not running"));
        };
        if session.runtime.primes && session.lifecycle.wants_prime(method) {
            // Here rather than at the handshake, so sessions that only ever
            // serve the file a user is editing never pay for it.
            let document = resolve_prime_document(
                &session.definition.prime_definition(),
                Path::new(&session.root_path),
                PrimeLimits::default(),
            );
            if let Some(document) = document {
                let opened =
                    did_open(&document.uri, document.language_id.as_deref(), document.text);
                if session.notify("textDocument/didOpen", &opened) {
                    session.lifecycle.primed(document.uri);
                }
            }
        }
        let timeout = session.request_timeout_ms;
        session.request(method, params, timeout, true, pending)
    }

    /// Gives up on a request; the server is told.
    pub(super) fn session_cancel(&mut self, serial: u32, rpc: u32) {
        if let Some(process) = self.sessions.get_mut(&serial).and_then(|s| s.process.as_mut()) {
            process.pending.remove(&rpc);
            process.client.cancel(rpc);
        }
    }

    /// Sends a notification to a server that is ready; false when it is not.
    pub(super) fn session_notify(
        &mut self,
        serial: u32,
        method: &str,
        params: Option<&Json>,
    ) -> bool {
        let Some(session) = self.sessions.get_mut(&serial).filter(|session| session.is_live())
        else {
            return false;
        };
        // The editor's document has to lead: a server that answers workspace
        // queries from the first open file would otherwise keep answering
        // from the primed one.
        if let Some(primed) = session.lifecycle.note_notification(method, text_document_uri(params))
        {
            session.notify("textDocument/didClose", &did_close(&primed));
        }
        session.process.as_ref().is_some_and(|process| {
            process.client.notify(method, params.map(Json::stringify).as_deref()).unwrap_or(false)
        })
    }

    /// Closes a document the host or a browser opened on a server.
    pub(super) fn session_close_document(&mut self, serial: u32, uri: &str) {
        self.session_notify(serial, "textDocument/didClose", Some(&did_close(uri)));
    }

    /// Handshakes so far; an open document belongs to one of them.
    pub(super) fn generation(&self, serial: u32) -> f64 {
        self.sessions.get(&serial).map_or(0.0, |session| session.lifecycle.generation())
    }

    /// A retry that ended in a state the user can read is not an error.
    pub(super) fn retry_finished(
        &self,
        serial: u32,
        outcome: Result<(), RequestError>,
    ) -> Result<String, String> {
        let explained = self.sessions.get(&serial).is_none_or(|session| {
            session.disposed
                || matches!(
                    session.lifecycle.status(),
                    SessionStatus::Unavailable | SessionStatus::Failed | SessionStatus::Timeout
                )
        });
        match outcome {
            Err(error) if !explained => Err(error.message),
            _ => Ok("true".to_owned()),
        }
    }
}

/// `textDocument/didOpen` params for a file the host opens itself.
pub(super) fn did_open(uri: &str, language_id: Option<&str>, text: String) -> Json {
    let mut document = vec![("uri".to_owned(), Json::Str(uri.to_owned()))];
    if let Some(language_id) = language_id {
        document.push(("languageId".to_owned(), Json::Str(language_id.to_owned())));
    }
    document.push(("version".to_owned(), Json::Num(1.0)));
    document.push(("text".to_owned(), Json::Str(text)));
    obj([("textDocument", Json::Obj(document))])
}
