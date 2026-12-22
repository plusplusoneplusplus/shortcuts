//! N-API binding for the language-server host's bookkeeping
//! (`core::language_servers::{session_lifecycle, session_registry,
//! client_requests, prime_document, file_identity}`). `src/language-server-
//! sessions.ts` wraps it; coc's session and manager drive it.
//!
//! Synchronous, as the TypeScript was: the lifecycle and registry are pure
//! bookkeeping, and priming and file identity are a bounded handful of
//! directory reads and `stat`s the TypeScript also ran on the calling thread.
//! Free-form values (settings, server answers, registrations, state) cross
//! as JSON text so their key order survives.

use std::collections::HashMap;
use std::path::Path;

use coc_native_core::language_servers as ls;
use coc_native_core::language_servers::client_requests::{self, Registrations};
use coc_native_core::language_servers::file_identity::{self, HostFs};
use coc_native_core::language_servers::prime_document::{self, PrimeDefinition, PrimeLimits};
use coc_native_core::language_servers::session_lifecycle::{
    ExitOutcome, LifecycleOptions, SessionLifecycle,
};
use coc_native_core::language_servers::session_registry::{
    self, AcquireDefinition, AcquireRequest, AcquireResult, CloseReason, ClosedSession,
    SessionRegistry,
};
use coc_native_core::language_servers::uri_mapping::PathFlavor;
use coc_native_core::transcripts::json::Json;
use napi::{Error, Result, Status};
use napi_derive::napi;

fn parse(text: Option<String>) -> Option<Json> {
    text.and_then(|t| Json::parse(&t))
}

fn invalid(message: impl Into<String>) -> Error {
    Error::new(Status::InvalidArg, message.into())
}

fn host_cwd() -> String {
    std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default()
}

// --------------------------------------------------------- client requests

/// The default client capabilities, as JSON text.
#[napi]
pub fn language_server_default_client_capabilities() -> String {
    client_requests::DEFAULT_CLIENT_CAPABILITIES.to_owned()
}

/// One `workspace/configuration` section of `settings`, as JSON text
/// (`settings` and `section` are JSON text; undefined for absent).
#[napi]
pub fn resolve_language_server_configuration_section(
    settings: Option<String>,
    section: Option<String>,
) -> String {
    client_requests::resolve_configuration_section(
        parse(settings).as_ref(),
        parse(section).as_ref(),
    )
    .stringify()
}

/// The answer to a `workspace/configuration` request, as JSON text.
#[napi]
pub fn language_server_configuration_response(
    settings: Option<String>,
    params: Option<String>,
) -> String {
    client_requests::configuration_response(parse(settings).as_ref(), parse(params).as_ref())
        .stringify()
}

/// The dynamic registrations of one connection.
#[napi]
pub struct NativeLanguageServerRegistrations {
    inner: Registrations,
}

#[napi]
impl NativeLanguageServerRegistrations {
    #[napi(constructor)]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Self { inner: Registrations::default() }
    }

    /// `client/registerCapability` (params as JSON text); true when changed.
    #[napi]
    pub fn register(&mut self, params: Option<String>) -> bool {
        self.inner.register(parse(params).as_ref())
    }

    /// `client/unregisterCapability`; true when changed.
    #[napi]
    pub fn unregister(&mut self, params: Option<String>) -> bool {
        self.inner.unregister(parse(params).as_ref())
    }

    /// Drops every registration; true when there were any.
    #[napi]
    pub fn reset(&mut self) -> bool {
        self.inner.reset()
    }

    #[napi]
    pub fn has(&self, method: String) -> bool {
        self.inner.has(&method)
    }

    /// The registrations as JSON text, in registration order.
    #[napi]
    pub fn list(&self) -> String {
        self.inner.to_json().stringify()
    }
}

// -------------------------------------------------------------- lifecycle

/// What a session starts with.
#[napi(object)]
pub struct LanguageServerLifecycleOptions {
    pub definition_id: String,
    pub display_name: String,
    pub runtime_label: Option<String>,
    pub root_path: String,
    pub command: String,
    pub command_label: Option<String>,
    pub unavailable_detail: Option<String>,
    pub recovery_command: Option<String>,
    pub max_restarts: Option<f64>,
    pub restart_backoff_ms: Option<f64>,
}

/// What a process exit leads to: `disabled`, `restart` after `delayMs`, or
/// `failed`; `state` is the new state (JSON text).
#[napi(object)]
pub struct LanguageServerExitOutcome {
    pub action: String,
    pub delay_ms: Option<f64>,
    pub state: String,
}

/// What a `$/progress` notification changed.
#[napi(object)]
pub struct LanguageServerProgressOutcome {
    /// The request-timeout suspension to apply, when it changed.
    pub suspend: Option<bool>,
    /// The new state (JSON text), when it changed.
    pub state: Option<String>,
}

/// One session's lifecycle. Every transition that changes what a user sees
/// answers the new state as JSON text, for the wrapper to publish.
#[napi]
pub struct NativeLanguageServerSessionLifecycle {
    inner: SessionLifecycle,
}

#[napi]
impl NativeLanguageServerSessionLifecycle {
    #[napi(constructor)]
    pub fn new(options: LanguageServerLifecycleOptions) -> Self {
        Self {
            inner: SessionLifecycle::new(LifecycleOptions {
                definition_id: options.definition_id,
                display_name: options.display_name,
                runtime_label: options.runtime_label,
                root_path: options.root_path,
                command: options.command,
                command_label: options.command_label,
                unavailable_detail: options.unavailable_detail,
                recovery_command: options.recovery_command,
                max_restarts: options.max_restarts,
                restart_backoff_ms: options.restart_backoff_ms,
                win32: cfg!(windows),
            }),
        }
    }

    fn state(&self) -> String {
        self.inner.state().stringify()
    }

    /// The current state as JSON text.
    #[napi]
    pub fn current_state(&self) -> String {
        self.state()
    }

    #[napi(getter)]
    pub fn status(&self) -> String {
        self.inner.status().as_str().to_owned()
    }

    #[napi(getter)]
    pub fn references(&self) -> u32 {
        self.inner.references()
    }

    /// Ready or indexing.
    #[napi(getter)]
    pub fn live_status(&self) -> bool {
        self.inner.is_live_status()
    }

    #[napi]
    pub fn attach(&mut self) {
        self.inner.attach();
    }

    /// True when nothing holds the session any more.
    #[napi]
    pub fn release(&mut self) -> bool {
        self.inner.release()
    }

    #[napi]
    pub fn restart_due(&self) -> bool {
        self.inner.restart_due()
    }

    #[napi]
    pub fn idle_due(&self) -> bool {
        self.inner.idle_due()
    }

    #[napi]
    pub fn reset_restarts(&mut self) {
        self.inner.reset_restarts();
    }

    /// The registrations changed (JSON text); answers the new state.
    #[napi]
    pub fn set_registrations(&mut self, registrations: String) -> Result<String> {
        let registrations =
            Json::parse(&registrations).ok_or_else(|| invalid("registrations must be JSON"))?;
        self.inner.set_registrations(registrations);
        Ok(self.state())
    }

    /// The launch was re-prepared. Silent.
    #[napi]
    pub fn prepared(
        &mut self,
        command: String,
        runtime_label: Option<String>,
        command_label: Option<String>,
        unavailable_detail: Option<String>,
        recovery_command: Option<String>,
    ) {
        self.inner.prepared(
            command,
            runtime_label,
            command_label,
            unavailable_detail,
            recovery_command,
        );
    }

    /// A start is attempted at `now` (ISO time); answers the new state.
    #[napi]
    pub fn begin_launch(&mut self, now: String) -> String {
        self.inner.begin_launch(&now);
        self.state()
    }

    /// The spawn failed; answers the new state.
    #[napi]
    pub fn spawn_failed(
        &mut self,
        code: Option<String>,
        message: String,
        stderr: String,
    ) -> String {
        self.inner.spawn_failed(code.as_deref(), &message, &stderr);
        self.state()
    }

    /// `initialize` answered (`result` as JSON text, undefined for
    /// `undefined`); answers the new state.
    #[napi]
    pub fn handshake_succeeded(
        &mut self,
        result: Option<String>,
        registrations: String,
    ) -> Result<String> {
        let registrations =
            Json::parse(&registrations).ok_or_else(|| invalid("registrations must be JSON"))?;
        self.inner.handshake_succeeded(parse(result).as_ref(), registrations);
        Ok(self.state())
    }

    /// `initialize` failed; the new state, or undefined when it stands.
    #[napi]
    pub fn handshake_failed(
        &mut self,
        timeout: bool,
        message: Option<String>,
        stderr: String,
    ) -> Option<String> {
        self.inner.handshake_failed(timeout, message.as_deref(), &stderr).then(|| self.state())
    }

    /// The process exited on its own.
    #[napi]
    pub fn process_exited(&mut self, how: String, stderr: String) -> LanguageServerExitOutcome {
        let (action, delay_ms) = match self.inner.process_exited(&how, &stderr) {
            ExitOutcome::Disabled => ("disabled", None),
            ExitOutcome::Restart(delay) => ("restart", Some(delay)),
            ExitOutcome::Failed => ("failed", None),
        };
        LanguageServerExitOutcome { action: action.to_owned(), delay_ms, state: self.state() }
    }

    /// The process was stopped on purpose; answers the new state.
    #[napi]
    pub fn stopped(&mut self, detail: Option<String>) -> String {
        self.inner.stopped(detail.as_deref());
        self.state()
    }

    /// A `$/progress` notification (params as JSON text).
    #[napi]
    pub fn progress(
        &mut self,
        params: Option<String>,
        live: bool,
        current: bool,
    ) -> LanguageServerProgressOutcome {
        let (suspend, changed) = self.inner.progress(parse(params).as_ref(), live, current);
        LanguageServerProgressOutcome { suspend, state: changed.then(|| self.state()) }
    }

    /// A notification is about to go out; the priming document to close
    /// first, if any.
    #[napi]
    pub fn note_notification(&mut self, method: String, uri: Option<String>) -> Option<String> {
        self.inner.note_notification(&method, uri.as_deref())
    }

    #[napi]
    pub fn wants_prime(&self, method: String) -> bool {
        self.inner.wants_prime(&method)
    }

    #[napi]
    pub fn primed(&mut self, uri: String) {
        self.inner.primed(uri);
    }
}

// --------------------------------------------------------------- registry

/// A session the registry dropped.
#[napi(object)]
pub struct LanguageServerClosedSession {
    pub serial: u32,
    pub key: String,
    pub workspace_id: String,
    pub editing_session_ids: Vec<String>,
    pub definition_id: String,
    pub reason: String,
}

impl From<ClosedSession> for LanguageServerClosedSession {
    fn from(closed: ClosedSession) -> Self {
        Self {
            serial: closed.serial,
            key: closed.key,
            workspace_id: closed.workspace_id,
            editing_session_ids: closed.editing_session_ids,
            definition_id: closed.definition_id,
            reason: closed.reason.as_str().to_owned(),
        }
    }
}

fn closed_list(closed: Vec<ClosedSession>) -> Vec<LanguageServerClosedSession> {
    closed.into_iter().map(Into::into).collect()
}

/// One acquire.
#[napi(object)]
pub struct LanguageServerAcquireInput {
    pub workspace_id: String,
    pub workspace_root: String,
    pub editing_session_id: String,
    pub relative_path: String,
    pub root_path: String,
    /// The definition as JSON text.
    pub definition: String,
    pub search_paths: Vec<String>,
    pub max_sessions_per_workspace: f64,
    pub max_sessions: f64,
}

/// The answer to an acquire: the sessions closed on the way, then either the
/// attached session or the capacity failure text.
#[napi(object)]
pub struct LanguageServerAcquireOutcome {
    pub closed: Vec<LanguageServerClosedSession>,
    pub serial: Option<u32>,
    pub key: Option<String>,
    pub created: bool,
    pub handle: Option<u32>,
    pub capacity_detail: Option<String>,
}

/// A live session's row.
#[napi(object)]
pub struct LanguageServerSessionRow {
    pub serial: u32,
    pub key: String,
    pub public_id: String,
    pub workspace_id: String,
    pub project_root: String,
}

/// The handles and sessions an ended editing session leaves behind.
#[napi(object)]
pub struct LanguageServerEditingSessionEnd {
    pub releases: Vec<u32>,
    pub doomed: Vec<u32>,
}

fn acquire_definition(definition: &str, search_paths: &[String]) -> Result<AcquireDefinition> {
    let json = Json::parse(definition).ok_or_else(|| invalid("definition must be JSON"))?;
    let id = json
        .get("id")
        .and_then(Json::as_str)
        .ok_or_else(|| invalid("definition.id is required"))?;
    Ok(AcquireDefinition {
        id: id.to_owned(),
        workspace_scope: json.get("sessionScope").and_then(Json::as_str) == Some("workspace"),
        max_sessions: match json.get("maxSessions") {
            Some(Json::Num(n)) => Some(*n),
            _ => None,
        },
        fingerprint: session_registry::fingerprint(&json, search_paths),
    })
}

/// Every live language-server session on the host.
#[napi]
pub struct NativeLanguageServerSessionRegistry {
    inner: SessionRegistry,
}

#[napi]
impl NativeLanguageServerSessionRegistry {
    #[napi(constructor)]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Self {
        Self { inner: SessionRegistry::new(cfg!(windows), host_cwd()) }
    }

    #[napi(getter)]
    pub fn size(&self) -> u32 {
        self.inner.size() as u32
    }

    /// Finds or creates the session for one definition and attaches a
    /// document to it.
    #[napi]
    pub fn acquire(
        &mut self,
        input: LanguageServerAcquireInput,
    ) -> Result<LanguageServerAcquireOutcome> {
        let definition = acquire_definition(&input.definition, &input.search_paths)?;
        let request = AcquireRequest {
            workspace_id: &input.workspace_id,
            workspace_root: &input.workspace_root,
            editing_session_id: &input.editing_session_id,
            relative_path: &input.relative_path,
            root_path: &input.root_path,
            max_sessions_per_workspace: input.max_sessions_per_workspace,
            max_sessions: input.max_sessions,
        };
        let outcome = self.inner.acquire(&request, &definition);
        let closed = closed_list(outcome.closed);
        Ok(match outcome.result {
            AcquireResult::Attached { serial, key, created, handle } => {
                LanguageServerAcquireOutcome {
                    closed,
                    serial: Some(serial),
                    key: Some(key),
                    created,
                    handle: Some(handle),
                    capacity_detail: None,
                }
            }
            AcquireResult::Capacity(detail) => LanguageServerAcquireOutcome {
                closed,
                serial: None,
                key: None,
                created: false,
                handle: None,
                capacity_detail: Some(detail),
            },
        })
    }

    /// Detaches one document.
    #[napi]
    pub fn release(&mut self, handle: u32) {
        self.inner.release(handle);
    }

    #[napi]
    pub fn serial_for_key(&self, key: String) -> Option<u32> {
        self.inner.serial_for_key(&key)
    }

    #[napi]
    pub fn find_public(&self, workspace_id: String, public_id: String) -> Option<u32> {
        self.inner.find_public(&workspace_id, &public_id)
    }

    /// Live sessions of one workspace (or all), most recently used first.
    #[napi]
    pub fn list(&self, workspace_id: Option<String>) -> Vec<LanguageServerSessionRow> {
        self.inner
            .list(workspace_id.as_deref())
            .into_iter()
            .map(|row| LanguageServerSessionRow {
                serial: row.serial,
                key: row.key,
                public_id: row.public_id,
                workspace_id: row.workspace_id,
                project_root: row.project_root,
            })
            .collect()
    }

    /// Closes one session, if still live.
    #[napi]
    pub fn close(
        &mut self,
        serial: u32,
        reason: String,
    ) -> Result<Option<LanguageServerClosedSession>> {
        let reason = CloseReason::parse(&reason)
            .ok_or_else(|| invalid(format!("unknown close reason {reason}")))?;
        Ok(self.inner.close(serial, reason).map(Into::into))
    }

    /// Closes every session of a workspace (or all).
    #[napi]
    pub fn close_workspace(
        &mut self,
        workspace_id: Option<String>,
        reason: String,
    ) -> Result<Vec<LanguageServerClosedSession>> {
        let reason = CloseReason::parse(&reason)
            .ok_or_else(|| invalid(format!("unknown close reason {reason}")))?;
        Ok(closed_list(self.inner.close_workspace(workspace_id.as_deref(), reason)))
    }

    /// One browser editing session ended.
    #[napi]
    pub fn editing_session_ended(
        &mut self,
        workspace_id: String,
        editing_session_id: String,
    ) -> LanguageServerEditingSessionEnd {
        let (releases, doomed) =
            self.inner.editing_session_ended(&workspace_id, &editing_session_id);
        LanguageServerEditingSessionEnd { releases, doomed }
    }

    /// A workspace's configuration changed: closes the sessions whose
    /// definition disappeared or changed (`startable` as JSON text).
    #[napi]
    pub fn config_changed(
        &mut self,
        workspace_id: String,
        startable: String,
        search_paths: Vec<String>,
    ) -> Result<Vec<LanguageServerClosedSession>> {
        let definitions =
            Json::parse(&startable).ok_or_else(|| invalid("startable must be JSON"))?;
        let fingerprints: Vec<(String, String)> = definitions
            .as_array()
            .unwrap_or_default()
            .iter()
            .filter_map(|definition| {
                let id = definition.get("id")?.as_str()?.to_owned();
                Some((id, session_registry::fingerprint(definition, &search_paths)))
            })
            .collect();
        Ok(closed_list(self.inner.config_changed(&workspace_id, &fingerprints)))
    }
}

// --------------------------------------------------------- priming, files

/// What priming reads from a definition.
#[napi(object)]
pub struct LanguageServerPrimeDefinition {
    pub file_patterns: Vec<String>,
    pub language_ids: Vec<String>,
    pub extension_language_ids: Option<HashMap<String, String>>,
}

#[napi(object)]
pub struct LanguageServerPrimeLimits {
    pub max_depth: Option<f64>,
    pub max_entries: Option<f64>,
    pub max_bytes: Option<f64>,
}

#[napi(object)]
pub struct LanguageServerPrimeDocument {
    pub uri: String,
    pub language_id: Option<String>,
    pub text: String,
}

/// The first file under `rootPath` the definition claims, read for a
/// `didOpen`, or undefined.
#[napi]
pub fn resolve_language_server_prime_document(
    definition: LanguageServerPrimeDefinition,
    root_path: String,
    limits: Option<LanguageServerPrimeLimits>,
) -> Option<LanguageServerPrimeDocument> {
    let limits = limits.map_or_else(PrimeLimits::default, |l| PrimeLimits {
        max_depth: l.max_depth,
        max_entries: l.max_entries,
        max_bytes: l.max_bytes,
    });
    prime_document::resolve_prime_document(
        &PrimeDefinition {
            file_patterns: definition.file_patterns,
            language_ids: definition.language_ids,
            extension_language_ids: definition.extension_language_ids,
        },
        Path::new(&root_path),
        limits,
    )
    .map(|document| LanguageServerPrimeDocument {
        uri: document.uri,
        language_id: document.language_id,
        text: document.text,
    })
}

/// The priming search's default bounds.
#[napi(object)]
pub struct LanguageServerPrimeDefaults {
    pub max_depth: f64,
    pub max_entries: f64,
    pub max_bytes: f64,
}

#[napi]
pub fn language_server_prime_defaults() -> LanguageServerPrimeDefaults {
    LanguageServerPrimeDefaults {
        max_depth: prime_document::PRIME_MAX_DEPTH,
        max_entries: prime_document::PRIME_MAX_ENTRIES,
        max_bytes: prime_document::PRIME_MAX_BYTES,
    }
}

/// The directory spelling of a workspace file; throws with the reason.
#[napi]
pub fn resolve_language_server_file_identity(root: String, relative: String) -> Result<String> {
    let cwd = host_cwd();
    file_identity::resolve_file_identity(
        &HostFs,
        PathFlavor { win32: cfg!(windows), cwd: &cwd },
        &root,
        &relative,
    )
    .map_err(|message| Error::new(Status::GenericFailure, message))
}

/// One effective definition's id and command.
#[napi(object)]
pub struct LanguageServerEffectiveCommand {
    pub id: String,
    pub command: Option<String>,
}

/// The installable ids whose effective definition still runs the preset's
/// own command.
#[napi]
pub fn filter_installable_language_servers(
    installable: Vec<String>,
    effective: Vec<LanguageServerEffectiveCommand>,
) -> Vec<String> {
    let effective: Vec<(String, Option<String>)> =
        effective.into_iter().map(|d| (d.id, d.command)).collect();
    ls::installable_for_effective(&installable, &effective)
}
