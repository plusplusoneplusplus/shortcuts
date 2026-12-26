//! The browser's side of the host: the messages of one socket, its attached
//! documents and their open state in the servers, requests relayed both ways
//! with document URIs translated, and read access to the files outside the
//! workspace a definition named.
//!
//! URI translation doubles as the per-workspace access check: a message that
//! names a document outside the socket's workspace is refused.

use std::collections::{HashMap, HashSet, VecDeque};
use std::time::Instant;

use super::external::{self, Grant, Grants, Source};
use super::manager::{Acquire, Acquired, Unavailable};
use super::session::{did_open, text_document_uri, Pending, RequestError, SEMANTIC_TOKENS_REFRESH};
use super::{flavor, Host, HostEvent, SessionLimits, Timer};
use crate::codex::wire::js_string;
use crate::language_servers::config_store::obj;
use crate::language_servers::connection::LspRpcError;
use crate::language_servers::external_sources::{describe_failure, semantic_tokens_request};
use crate::language_servers::uri_mapping::{
    browser_document_uri, collect_uris, external_resource_uri, file_url_to_path, path_to_file_url,
    resolve_workspace_document, to_browser_uri, translate_to_browser, translate_to_server,
    UriMappingFailure,
};
use crate::transcripts::json::Json;

/// Server notifications forwarded to the browser. Anything else is dropped.
const FORWARDED_NOTIFICATIONS: [&str; 5] = [
    PUBLISH_DIAGNOSTICS,
    "window/showMessage",
    "window/logMessage",
    "$/progress",
    // Relayed from the server's refresh request.
    SEMANTIC_TOKENS_REFRESH,
];
const PUBLISH_DIAGNOSTICS: &str = "textDocument/publishDiagnostics";

/// Methods whose result may name a file outside the workspace that the user
/// is entitled to read. Only these mint external-source capabilities.
const EXTERNAL_SOURCE_METHODS: [&str; 4] = [
    "textDocument/definition",
    "textDocument/declaration",
    "textDocument/typeDefinition",
    "textDocument/implementation",
];

/// One socket: one workspace and one browser editing session.
pub(super) struct Client {
    id: String,
    workspace_id: String,
    workspace_root: String,
    editing_session_id: String,
    attachments: Vec<Attachment>,
    grants: Grants,
}

/// One document (or the workspace itself) on one server.
struct Attachment {
    id: String,
    serial: u32,
    handle: u32,
    key: String,
    language_id: Option<String>,
    /// The document open in the server, and the handshake it belongs to.
    open: Option<(String, f64)>,
    /// Work a cancel or a detach can abort, by the browser's id for it.
    pending: Vec<(String, Work)>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Work {
    Request(u64),
    External(u64),
}

/// Where an answer goes.
#[derive(Clone, Debug)]
struct Origin {
    client: String,
    attachment: String,
    serial: u32,
}

/// A browser request, from its arrival to its answer.
pub(super) struct Request {
    origin: Origin,
    /// The browser's id, echoed as it came.
    id: Option<Json>,
    method: String,
    params: Option<Json>,
    /// The id it went out under, once sent.
    rpc: Option<u32>,
    /// How often the server gave up on it and it was asked again.
    asked_again: u8,
}

/// How often a browser's request is asked again after the server gave up on it.
const ASK_AGAIN_TIMES: u8 = 5;
const ASK_AGAIN_DELAY_MS: f64 = 500.0;

/// LSP `ContentModified` and `ServerCancelled`: the server gave up on the
/// answer, as rust-analyzer does while it loads a workspace, and may give it
/// when asked again.
pub(super) fn gave_up(error: &LspRpcError) -> bool {
    matches!(error.code.as_deref(), Some("-32801" | "-32802"))
}

/// Whether a request of the browser only reads, so asking it twice is safe:
/// the document requests, `workspace/symbol` and the `resolve` of an item.
fn answers_only(method: &str) -> bool {
    method.starts_with("textDocument/")
        || method.ends_with("/resolve")
        || method == "workspace/symbol"
}

/// Semantic tokens for one external file: the file is opened in the issuing
/// attachment's own session, asked about, and closed again.
struct ExternalTokens {
    origin: Origin,
    request_id: String,
    uri: String,
    text: String,
    language_id: Option<String>,
    method: String,
    params: Vec<(String, Json)>,
    /// The handshake the file was opened under.
    opened: Option<f64>,
    rpc: Option<u32>,
}

struct ClassRequest {
    client: String,
    request_id: String,
    display_name: String,
}

/// Token requests in flight. Two for one file on one session take turns
/// instead of opening it twice and closing it under each other.
#[derive(Default)]
pub(super) struct Externals {
    work: HashMap<u64, ExternalTokens>,
    /// Library classes the Java server is asked for the text of.
    classes: HashMap<u64, ClassRequest>,
    turns: HashMap<(u32, String), VecDeque<u64>>,
}

/// Who asked for a start.
#[derive(Debug)]
pub(super) enum StartWaiter {
    /// A fresh attachment: a failure is pushed instead of leaving the document
    /// sitting on a server that will never answer.
    Attached {
        client: String,
        attachment: String,
    },
    Request(u64),
    External(u64),
    /// The user pressed restart.
    Restart,
    /// [`super::HostCall::Retry`].
    Retry(u32),
    /// After a crash.
    Automatic,
}

fn string(value: impl Into<String>) -> Json {
    Json::Str(value.into())
}

/// `String(message[key] ?? '')`.
fn text_field(message: &Json, key: &str) -> String {
    match message.get(key) {
        None | Some(Json::Null) => String::new(),
        Some(value) => js_string(value),
    }
}

/// The browser's id for a piece of work, as a key.
fn work_key(id: Option<&Json>) -> String {
    id.map(Json::stringify).unwrap_or_default()
}

fn error_body(code: &str, message: impl Into<String>) -> Json {
    obj([("code", string(code)), ("message", string(message))])
}

fn describe_mapping_failure(reason: UriMappingFailure) -> &'static str {
    match reason {
        UriMappingFailure::EmptyPath => "A document path is required.",
        UriMappingFailure::AbsolutePath => "Document paths must be workspace-relative.",
        UriMappingFailure::EscapesWorkspace => "That path is outside the workspace.",
        UriMappingFailure::ForeignWorkspace => "That document belongs to a different workspace.",
        UriMappingFailure::UnsupportedScheme => "That document URI is not supported.",
    }
}

/// What names a document: on Windows the path without the trailing dots and
/// spaces it ignores, in one case.
fn document_identity(uri: &str) -> String {
    if !cfg!(windows) {
        return uri.to_owned();
    }
    let path =
        uri.to_ascii_lowercase().starts_with("file:").then(|| file_url_to_path(flavor(), uri));
    match path.flatten() {
        Some(path) => path
            .split('\\')
            .map(|part| part.trim_end_matches([' ', '.']))
            .collect::<Vec<_>>()
            .join("\\")
            .to_lowercase(),
        None => uri.to_owned(),
    }
}

impl Client {
    fn attachment(&mut self, id: &str) -> Option<&mut Attachment> {
        self.attachments.iter_mut().find(|attachment| attachment.id == id)
    }

    /// True for a `file:` URI the workspace does not hold.
    fn is_outside(&self, uri: &str) -> bool {
        uri.starts_with("file:")
            && to_browser_uri(flavor(), uri, &self.workspace_id, &self.workspace_root) == uri
    }

    fn to_browser(&self, value: &Json, external: Option<&HashMap<String, String>>) -> Json {
        translate_to_browser(flavor(), value, &self.workspace_id, &self.workspace_root, external)
    }

    /// Inbound translation; `Err` is a URI outside this workspace.
    fn to_server(&self, params: Option<&Json>) -> Result<Option<Json>, String> {
        params
            .map(|p| translate_to_server(flavor(), p, &self.workspace_id, &self.workspace_root))
            .transpose()
    }
}

impl Host {
    // ---------------------------------------------------------- sockets

    pub(super) fn open_client(
        &mut self,
        id: String,
        workspace_id: String,
        workspace_root: String,
        editing_session_id: String,
    ) {
        self.clients.push(Client {
            id,
            workspace_id,
            workspace_root,
            editing_session_id,
            attachments: Vec::new(),
            grants: Grants::default(),
        });
    }

    fn client(&mut self, id: &str) -> Option<&mut Client> {
        self.clients.iter_mut().find(|client| client.id == id)
    }

    fn send(&self, client: &str, message: &Json) {
        (self.on_event)(HostEvent::Send { client: client.to_owned(), text: message.stringify() });
    }

    /// Releases everything a socket held.
    pub(super) fn drop_client(&mut self, id: &str) {
        while let Some(attachment) =
            self.client(id).filter(|c| !c.attachments.is_empty()).map(|c| c.attachments.remove(0))
        {
            self.let_go(&attachment);
            self.abort_all(attachment.pending);
        }
        self.clients.retain(|client| client.id != id);
    }

    pub(super) fn client_text(&mut self, client: &str, text: &str, limits: SessionLimits) {
        let Some(message) = Json::parse(text) else { return };
        let Some(kind) = message.get("type").and_then(Json::as_str) else { return };
        if self.client(client).is_none() {
            return;
        }
        match kind {
            "ping" => self.send(client, &obj([("type", string("pong"))])),
            "lsp-attach" => self.attach_document(client, &message, limits),
            "lsp-attach-workspace" => self.attach_workspace(client, &message, limits),
            "lsp-detach" => {
                self.detach_document(
                    client,
                    &text_field(&message, "attachmentId"),
                    "client-request",
                );
            }
            "lsp-request" => self.forward_request(client, &message),
            "lsp-cancel" => self.cancel_work(client, &message),
            "lsp-notify" => self.forward_browser_notification(client, &message),
            "lsp-restart" => self.restart_attachment(client, &text_field(&message, "attachmentId")),
            "lsp-external-source" => self.send_external_source(client, &message),
            "lsp-external-semantic-tokens" => self.request_external_tokens(client, &message),
            _ => {}
        }
    }

    // ------------------------------------------------------- attachments

    fn attach_document(&mut self, client: &str, message: &Json, limits: SessionLimits) {
        let request_id = text_field(message, "requestId");
        let Some(owner) = self.client(client) else { return };
        let resolved = resolve_workspace_document(
            flavor(),
            &owner.workspace_root,
            &text_field(message, "path"),
        );
        match resolved {
            Err(reason) => {
                let detail = describe_mapping_failure(reason).to_owned();
                self.send_unavailable(client, &request_id, ("invalid-path", detail));
            }
            Ok(document) => {
                self.attach_servers(client, &request_id, &document.relative_path, limits);
            }
        }
    }

    /// Attach the workspace itself, with no document in play: what the Go To
    /// All palette asks for.
    fn attach_workspace(&mut self, client: &str, message: &Json, limits: SessionLimits) {
        self.attach_servers(client, &text_field(message, "requestId"), "", limits);
    }

    fn send_unavailable(&self, client: &str, request_id: &str, (reason, detail): Unavailable) {
        self.send(
            client,
            &obj([
                ("type", string("lsp-unavailable")),
                ("requestId", string(request_id)),
                ("reason", string(reason)),
                ("detail", string(detail)),
            ]),
        );
    }

    /// One `lsp-attached` per server, `complete` on the last. Attaching is
    /// what starts a server; the browser replays its buffer on every `ready`.
    fn attach_servers(
        &mut self,
        client: &str,
        request_id: &str,
        relative_path: &str,
        limits: SessionLimits,
    ) {
        let Some(owner) = self.client(client) else { return };
        let (workspace_id, workspace_root, editing_session_id) = (
            owner.workspace_id.clone(),
            owner.workspace_root.clone(),
            owner.editing_session_id.clone(),
        );
        let request = Acquire {
            workspace_id: &workspace_id,
            workspace_root: &workspace_root,
            editing_session_id: &editing_session_id,
            relative_path,
            limits,
        };
        let acquired = if relative_path.is_empty() {
            self.acquire_workspace(&request)
        } else {
            self.acquire_document(&request)
        };
        let servers = match acquired {
            Ok(servers) => servers,
            Err(unavailable) => return self.send_unavailable(client, request_id, unavailable),
        };
        let document_uri = browser_document_uri(&workspace_id, relative_path);
        let last = servers.len() - 1;
        for (index, server) in servers.into_iter().enumerate() {
            let Acquired { serial, handle, key, language_id, definition_id, display_name } = server;
            let id = uuid::Uuid::new_v4().to_string();
            let mut message = vec![
                ("type", string("lsp-attached")),
                ("requestId", string(request_id)),
                ("attachmentId", string(&id)),
                ("sessionKey", string(&key)),
                ("documentUri", string(&document_uri)),
            ];
            if let Some(language_id) = &language_id {
                message.push(("languageId", string(language_id)));
            }
            message.extend([
                ("definitionId", string(definition_id)),
                ("displayName", string(display_name)),
                ("state", self.session_state(serial)),
                ("complete", Json::Bool(index == last)),
            ]);
            if let Some(owner) = self.client(client) {
                owner.attachments.push(Attachment {
                    id: id.clone(),
                    serial,
                    handle,
                    key,
                    language_id,
                    open: None,
                    pending: Vec::new(),
                });
            }
            self.send(
                client,
                &Json::Obj(message.into_iter().map(|(k, v)| (k.to_owned(), v)).collect()),
            );
            self.start(serial, StartWaiter::Attached { client: client.to_owned(), attachment: id });
        }
    }

    fn session_state(&self, serial: u32) -> Json {
        self.sessions.get(&serial).map_or(Json::Null, |session| session.lifecycle.state())
    }

    fn detach_document(&mut self, client: &str, attachment_id: &str, reason: &str) {
        let Some(owner) = self.client(client) else { return };
        let Some(index) = owner.attachments.iter().position(|a| a.id == attachment_id) else {
            return;
        };
        let attachment = owner.attachments.remove(index);
        owner.grants.revoke_attachment(attachment_id);
        self.let_go(&attachment);
        self.send(
            client,
            &obj([
                ("type", string("lsp-detached")),
                ("attachmentId", string(attachment_id)),
                ("reason", string(reason)),
            ]),
        );
        self.abort_all(attachment.pending);
    }

    /// Detaches every document of a session the host is closing: the
    /// browser's cue to attach again and replay its buffers.
    pub(super) fn detach_session(&mut self, serial: u32, reason: &str) {
        let doomed: Vec<(String, String)> = self
            .clients
            .iter()
            .flat_map(|client| client.attachments.iter().map(move |a| (client, a)))
            .filter(|(_, attachment)| attachment.serial == serial)
            .map(|(client, attachment)| (client.id.clone(), attachment.id.clone()))
            .collect();
        for (client, attachment) in doomed {
            self.detach_document(&client, &attachment, reason);
        }
    }

    /// Closes an attachment's document and releases its server.
    fn let_go(&mut self, attachment: &Attachment) {
        if let Some((uri, generation)) = &attachment.open {
            if *generation == self.generation(attachment.serial)
                && !self.is_open(attachment.serial, uri, *generation)
            {
                self.session_close_document(attachment.serial, uri);
            }
        }
        self.release(attachment.serial, attachment.handle);
    }

    /// True when an attached document holds `uri` open on a session.
    fn is_open(&self, serial: u32, uri: &str, generation: f64) -> bool {
        let identity = document_identity(uri);
        self.clients.iter().flat_map(|client| &client.attachments).any(|attachment| {
            attachment.serial == serial
                && attachment.open.as_ref().is_some_and(|(open, opened)| {
                    *opened == generation && document_identity(open) == identity
                })
        })
    }

    /// Restarts the server behind one document, on the user's say-so. The
    /// attachments survive it. Restarts are coalesced per session: two panes
    /// pressing retry must not stop and start the process twice.
    fn restart_attachment(&mut self, client: &str, attachment_id: &str) {
        let Some(serial) =
            self.client(client).and_then(|c| c.attachment(attachment_id)).map(|a| a.serial)
        else {
            return;
        };
        if let Some(session) = self.sessions.get_mut(&serial) {
            if !std::mem::replace(&mut session.restarting, true) {
                self.restart(serial, StartWaiter::Restart);
            }
        }
    }

    /// Someone who waited for a server hears how the start went.
    pub(super) fn started(
        &mut self,
        serial: u32,
        waiter: StartWaiter,
        outcome: Result<(), RequestError>,
    ) {
        match (waiter, outcome) {
            (StartWaiter::Attached { client, attachment }, Err(_)) => {
                if self.client(&client).and_then(|c| c.attachment(&attachment)).is_some() {
                    self.send_status(&client, serial);
                }
            }
            (StartWaiter::Attached { .. } | StartWaiter::Automatic, Ok(())) => {}
            (StartWaiter::Request(id), Ok(())) => self.send_request(id),
            (StartWaiter::Request(id), Err(error)) => self.browser_answered(id, Err(error)),
            (StartWaiter::External(id), Ok(())) => self.open_external(id),
            (StartWaiter::External(id), Err(error)) => self.external_answered(id, Err(error)),
            (StartWaiter::Restart, outcome) => {
                if let Some(session) = self.sessions.get_mut(&serial) {
                    session.restarting = false;
                }
                if let Err(error) = outcome {
                    self.warn(format!("Language-server restart failed: {}", error.message));
                }
            }
            (StartWaiter::Retry(call), outcome) => {
                let answer = self.retry_finished(serial, outcome);
                self.reply(call, answer);
            }
            (StartWaiter::Automatic, Err(error)) => {
                self.warn(format!("session error: {}", error.message));
            }
        }
    }

    // --------------------------------------------------------- requests

    fn send_response(&self, client: &str, attachment: Json, id: Option<Json>, body: (&str, Json)) {
        let mut message = vec![
            ("type".to_owned(), string("lsp-response")),
            ("attachmentId".to_owned(), attachment),
        ];
        message.extend(id.map(|id| ("id".to_owned(), id)));
        message.push((body.0.to_owned(), body.1));
        self.send(client, &Json::Obj(message));
    }

    fn send_status(&self, client: &str, serial: u32) {
        let Some(session) = self.sessions.get(&serial) else { return };
        self.send(client, &status_message(&session.key, session.lifecycle.state()));
    }

    /// Tells every socket watching a session its state. Every transition goes
    /// out: a status display is only honest if `starting`, `reconnecting` and
    /// `failed` reach it too, and `ready` carries the handshake generation
    /// the browser replays its documents on.
    pub(super) fn publish(&self, serial: u32) {
        let Some(session) = self.sessions.get(&serial) else { return };
        let message = status_message(&session.key, session.lifecycle.state());
        for client in &self.clients {
            if client.attachments.iter().any(|attachment| attachment.serial == serial) {
                self.send(&client.id, &message);
            }
        }
    }

    fn forward_request(&mut self, client: &str, message: &Json) {
        let attachment_id = message.get("attachmentId").and_then(Json::as_str).unwrap_or_default();
        let id = message.get("id").cloned();
        let method = message.get("method").and_then(Json::as_str).unwrap_or_default().to_owned();
        let Some(owner) = self.client(client) else { return };
        let params = owner.to_server(message.get("params"));
        let Some(attachment) = owner.attachment(attachment_id) else {
            let body = error_body("unknown-attachment", "This document is not attached.");
            return self.send_response(client, string(attachment_id), id, ("error", body));
        };
        let params = match params {
            Ok(params) => params,
            Err(uri) => {
                let text = format!("Refused a document URI outside this workspace: {uri}");
                let body = error_body("forbidden-uri", text);
                return self.send_response(client, string(attachment_id), id, ("error", body));
            }
        };
        let serial = attachment.serial;
        let key = work_key(id.as_ref());
        let request = self.new_id();
        if let Some(attachment) = self.client(client).and_then(|c| c.attachment(attachment_id)) {
            attachment.pending.push((key, Work::Request(request)));
        }
        let origin =
            Origin { client: client.to_owned(), attachment: attachment_id.to_owned(), serial };
        self.requests
            .insert(request, Request { origin, id, method, params, rpc: None, asked_again: 0 });
        self.start(serial, StartWaiter::Request(request));
    }

    /// The server gave up on a browser's request it may answer later (see
    /// [`gave_up`]): ask again after a moment, as an LSP client is meant to,
    /// unless the method may change something or it was asked often enough.
    /// Answers whether it will be asked again.
    pub(super) fn ask_again(&mut self, id: u64) -> bool {
        let Some(request) = self.requests.get_mut(&id) else { return false };
        if !answers_only(&request.method) || request.asked_again >= ASK_AGAIN_TIMES {
            return false;
        }
        request.asked_again += 1;
        request.rpc = None;
        self.schedule(ASK_AGAIN_DELAY_MS, Timer::AskAgain(id));
        true
    }

    /// A request waiting to be asked again; gone when it was cancelled meanwhile.
    pub(super) fn ask_again_due(&mut self, id: u64) {
        if self.requests.contains_key(&id) {
            self.send_request(id);
        }
    }

    fn send_request(&mut self, id: u64) {
        // Gone when it was cancelled while the server started.
        let Some(request) = self.requests.get(&id) else { return };
        let (serial, method, params) =
            (request.origin.serial, request.method.clone(), request.params.clone());
        match self.session_request(serial, &method, params.as_ref(), Pending::Browser(id)) {
            Ok(rpc) => {
                if let Some(request) = self.requests.get_mut(&id) {
                    request.rpc = Some(rpc);
                }
            }
            Err(error) => self.browser_answered(id, Err(error)),
        }
    }

    pub(super) fn browser_answered(
        &mut self,
        id: u64,
        outcome: Result<Option<Json>, RequestError>,
    ) {
        let Some(request) = self.requests.remove(&id) else { return };
        let Request { origin, id: message_id, method, .. } = request;
        self.forget_work(&origin, Work::Request(id));
        let attachment = string(&origin.attachment);
        match outcome {
            Ok(result) => {
                let result = result.unwrap_or(Json::Null);
                let external = EXTERNAL_SOURCE_METHODS
                    .contains(&method.as_str())
                    .then(|| self.issue_external_sources(&origin, &result));
                let Some(client) = self.client(&origin.client) else { return };
                let result = client.to_browser(&result, external.as_ref());
                self.send_response(&origin.client, attachment, message_id, ("result", result));
            }
            Err(error) => {
                let body = error_body(error.code, error.message);
                self.send_response(&origin.client, attachment, message_id, ("error", body));
                self.send_status(&origin.client, origin.serial);
            }
        }
    }

    fn forget_work(&mut self, origin: &Origin, work: Work) {
        let attachment =
            self.client(&origin.client).and_then(|client| client.attachment(&origin.attachment));
        if let Some(attachment) = attachment {
            attachment.pending.retain(|(_, pending)| *pending != work);
        }
    }

    fn cancel_work(&mut self, client: &str, message: &Json) {
        let attachment_id = text_field(message, "attachmentId");
        let key = work_key(message.get("id"));
        let work = self
            .client(client)
            .and_then(|client| client.attachment(&attachment_id))
            .and_then(|attachment| attachment.pending.iter().rfind(|(id, _)| *id == key))
            .map(|(_, work)| *work);
        if let Some(work) = work {
            self.abort(work);
        }
    }

    fn abort_all(&mut self, pending: Vec<(String, Work)>) {
        for (_, work) in pending {
            self.abort(work);
        }
    }

    fn abort(&mut self, work: Work) {
        match work {
            Work::Request(id) => {
                let Some(request) = self.requests.get(&id) else { return };
                let error = RequestError::cancelled(&request.method);
                if let Some(rpc) = request.rpc {
                    self.session_cancel(request.origin.serial, rpc);
                }
                self.browser_answered(id, Err(error));
            }
            Work::External(id) => {
                let Some(tokens) = self.externals.work.get(&id) else { return };
                if let Some(rpc) = tokens.rpc {
                    self.session_cancel(tokens.origin.serial, rpc);
                }
                self.finish_external(id, Err(("cancelled", None)));
            }
        }
    }

    // ---------------------------------------------------- notifications

    fn forward_browser_notification(&mut self, client: &str, message: &Json) {
        const DID_OPEN: &str = "textDocument/didOpen";
        const DID_CLOSE: &str = "textDocument/didClose";
        let attachment_id = message.get("attachmentId").and_then(Json::as_str).unwrap_or_default();
        let method = message.get("method").and_then(Json::as_str).unwrap_or_default();
        let Some(owner) = self.client(client) else { return };
        let params = owner.to_server(message.get("params"));
        let Some(attachment) = owner.attachment(attachment_id) else { return };
        let serial = attachment.serial;
        let params = match params {
            Ok(params) => params,
            Err(uri) => {
                let text = format!("Refused a document URI outside this workspace: {uri}");
                let message = obj([("type", string("lsp-error")), ("message", string(text))]);
                return self.send(client, &message);
            }
        };
        let document = text_document_uri(params.as_ref()).map(str::to_owned);
        if let Some(uri) = document.filter(|_| method == DID_OPEN || method == DID_CLOSE) {
            // One server document serves every pane showing the file: only the
            // first open and the last close reach the server.
            let generation = self.generation(serial);
            let set_open = |host: &mut Self, open: Option<(String, f64)>| {
                host.client(client)
                    .and_then(|client| client.attachment(attachment_id))
                    .and_then(|attachment| std::mem::replace(&mut attachment.open, open))
            };
            let mine = set_open(self, None);
            let open_elsewhere = self.is_open(serial, &uri, generation);
            if method == DID_OPEN {
                let sent = open_elsewhere || self.session_notify(serial, method, params.as_ref());
                if sent {
                    set_open(self, Some((uri, generation)));
                }
                return;
            }
            let was_open = mine.is_some_and(|(open, opened)| {
                opened == generation && document_identity(&open) == document_identity(&uri)
            });
            if !was_open || open_elsewhere {
                return;
            }
        }
        self.session_notify(serial, method, params.as_ref());
    }

    /// Relays a server's notification to every socket watching its session.
    pub(super) fn forward_notification(
        &mut self,
        serial: u32,
        method: &str,
        params: Option<&Json>,
    ) {
        if !FORWARDED_NOTIFICATIONS.contains(&method) {
            return;
        }
        for client in &self.clients {
            let Some(attachment) = client.attachments.iter().find(|a| a.serial == serial) else {
                continue;
            };
            // Diagnostics for a file outside the workspace (an external source
            // opened for its tokens) would hand the browser a host path and
            // name no document it has.
            let uri = params.and_then(|params| params.get("uri")).and_then(Json::as_str);
            if method == PUBLISH_DIAGNOSTICS && uri.is_some_and(|uri| client.is_outside(uri)) {
                continue;
            }
            let mut message = vec![
                ("type".to_owned(), string("lsp-notification")),
                ("sessionKey".to_owned(), string(&attachment.key)),
                ("method".to_owned(), string(method)),
            ];
            message.extend(
                params.map(|params| ("params".to_owned(), client.to_browser(params, None))),
            );
            self.send(&client.id, &Json::Obj(message));
        }
    }

    // ------------------------------------------------- external sources

    /// Mints read capabilities for the files a definition-style result named
    /// outside the workspace, by the URI they replace. A target that is not a
    /// readable regular file gets none and keeps its own URI, which the
    /// browser treats as an unavailable definition.
    fn issue_external_sources(
        &mut self,
        origin: &Origin,
        result: &Json,
    ) -> HashMap<String, String> {
        let mut issued = HashMap::new();
        let Some(client) = self.client(&origin.client) else { return issued };
        if client.attachment(&origin.attachment).is_none() {
            return issued;
        }
        let mut seen = HashSet::new();
        for uri in collect_uris(result) {
            if !seen.insert(uri.clone()) {
                continue;
            }
            let source = if client.is_outside(&uri) {
                file_url_to_path(flavor(), &uri)
                    .and_then(|path| external::canonicalize(&path))
                    .map(Source::File)
            } else {
                Source::from_class_uri(&uri)
            };
            if let Some(source) = source {
                let grant = client.grants.issue(&origin.attachment, source, Instant::now());
                issued.insert(uri, external_resource_uri(&grant.id, &grant.display_name));
            }
        }
        issued
    }

    /// The capability a message names, only when it is the attachment's own.
    fn resolve_grant(&mut self, client: &str, message: &Json) -> Option<(Origin, Grant)> {
        let attachment_id = text_field(message, "attachmentId");
        let owner = self.client(client)?;
        let serial = owner.attachment(&attachment_id)?.serial;
        let grant = owner.grants.resolve(
            &text_field(message, "resourceId"),
            &attachment_id,
            Instant::now(),
        )?;
        Some((Origin { client: client.to_owned(), attachment: attachment_id, serial }, grant))
    }

    /// Reads one external source the browser holds a capability for. The
    /// request carries no path.
    fn send_external_source(&mut self, client: &str, message: &Json) {
        let request_id = text_field(message, "requestId");
        let Some((origin, grant)) = self.resolve_grant(client, message) else {
            return self.send_source(client, &request_id, Err("unknown-resource"));
        };
        let read = match &grant.source {
            Source::File(path) => external::read(path),
            Source::JavaClass(uri) => {
                let class = ClassRequest {
                    client: client.to_owned(),
                    request_id,
                    display_name: grant.display_name,
                };
                return self.request_class(origin.serial, uri, class);
            }
        };
        let source = read.map(|read| {
            let language = Some(read.language_hint)
                .filter(|hint| !hint.is_empty())
                .or_else(|| self.attachment_language(&origin));
            (read.content, grant.display_name, language)
        });
        self.send_source(client, &request_id, source);
    }

    /// Answers with a source's text, the name to show and its language.
    fn send_source(
        &self,
        client: &str,
        request_id: &str,
        source: Result<(String, String, Option<String>), &str>,
    ) {
        let mut reply = vec![
            ("type".to_owned(), string("lsp-external-source-result")),
            ("requestId".to_owned(), string(request_id)),
        ];
        match source {
            Err(code) => reply.push(("error".to_owned(), error_body(code, describe_failure(code)))),
            Ok((content, display_name, language)) => {
                reply.push(("content".to_owned(), string(content)));
                reply.push(("displayName".to_owned(), string(display_name)));
                reply.extend(language.map(|hint| ("languageHint".to_owned(), string(hint))));
            }
        }
        self.send(client, &Json::Obj(reply));
    }

    /// Asks the Java server for a class's source, attached or decompiled.
    fn request_class(&mut self, serial: u32, uri: &str, class: ClassRequest) {
        let id = self.new_id();
        self.externals.classes.insert(id, class);
        let params = obj([("uri", string(uri))]);
        let sent = self.session_request(
            serial,
            "java/classFileContents",
            Some(&params),
            Pending::JavaClass(id),
        );
        if let Err(error) = sent {
            self.class_answered(id, Err(error));
        }
    }

    pub(super) fn class_answered(&mut self, id: u64, outcome: Result<Option<Json>, RequestError>) {
        let Some(class) = self.externals.classes.remove(&id) else { return };
        let source = match outcome {
            // The server answers a class it cannot find with no text.
            Ok(Some(Json::Str(text))) if text.is_empty() => Err("not-a-file"),
            Ok(Some(Json::Str(text)))
                if text.len() as u64 > external::EXTERNAL_SOURCE_MAX_BYTES =>
            {
                Err("too-large")
            }
            Ok(Some(Json::Str(text))) => Ok((text, class.display_name, Some("java".to_owned()))),
            _ => Err("read-failed"),
        };
        self.send_source(&class.client, &class.request_id, source);
    }

    fn attachment_language(&mut self, origin: &Origin) -> Option<String> {
        self.client(&origin.client)?.attachment(&origin.attachment)?.language_id.clone()
    }

    fn request_external_tokens(&mut self, client: &str, message: &Json) {
        let request_id = text_field(message, "requestId");
        let Some((origin, grant)) = self.resolve_grant(client, message) else {
            return self.send_tokens(client, &request_id, Err(("unknown-resource", None)));
        };
        let Source::File(path) = &grant.source else {
            return self.send_tokens(client, &request_id, Err(("unsupported", None)));
        };
        let read = match external::read(path) {
            Ok(read) => read,
            Err(code) => return self.send_tokens(client, &request_id, Err((code, None))),
        };
        let state = self.session_state(origin.serial);
        let request = semantic_tokens_request(
            state.get("capabilities"),
            state.get("dynamicRegistrations"),
            &read.content,
        );
        let (Some(request), Some(uri)) = (request, path_to_file_url(flavor(), path)) else {
            return self.send_tokens(client, &request_id, Err(("unsupported", None)));
        };
        let id = self.new_id();
        let key = work_key(Some(&string(format!("external-semantic-tokens:{request_id}"))));
        let language_id = self.attachment_language(&origin);
        if let Some(attachment) = self.client(client).and_then(|c| c.attachment(&origin.attachment))
        {
            attachment.pending.push((key, Work::External(id)));
        }
        let turn = (origin.serial, document_identity(&uri));
        let tokens = ExternalTokens {
            origin,
            request_id,
            uri,
            text: read.content,
            language_id,
            method: text_field(&request, "method"),
            params: match request.get("params") {
                Some(Json::Obj(params)) => params.clone(),
                _ => Vec::new(),
            },
            opened: None,
            rpc: None,
        };
        self.externals.work.insert(id, tokens);
        let queue = self.externals.turns.entry(turn).or_default();
        queue.push_back(id);
        if queue.len() == 1 {
            self.take_turn(id);
        }
    }

    fn take_turn(&mut self, id: u64) {
        let Some(tokens) = self.externals.work.get(&id) else { return };
        let serial = tokens.origin.serial;
        if self.is_open(serial, &tokens.uri, self.generation(serial)) {
            // An attached document holds it: its text there may not be the
            // bytes on disk.
            return self.finish_external(id, Err(("in-use", None)));
        }
        self.start(serial, StartWaiter::External(id));
    }

    fn open_external(&mut self, id: u64) {
        let Some(tokens) = self.externals.work.get_mut(&id) else { return };
        let serial = tokens.origin.serial;
        let text = std::mem::take(&mut tokens.text);
        let opened = did_open(&tokens.uri, tokens.language_id.as_deref(), text);
        let mut params = vec![("textDocument".to_owned(), obj([("uri", string(&tokens.uri))]))];
        params.append(&mut tokens.params);
        let method = tokens.method.clone();
        if !self.session_notify(serial, "textDocument/didOpen", Some(&opened)) {
            let detail = Some("Language server is not running".to_owned());
            return self.finish_external(id, Err(("failed", detail)));
        }
        let generation = self.generation(serial);
        if let Some(tokens) = self.externals.work.get_mut(&id) {
            tokens.opened = Some(generation);
        }
        let params = Json::Obj(params);
        match self.session_request(serial, &method, Some(&params), Pending::External(id)) {
            Ok(rpc) => {
                if let Some(tokens) = self.externals.work.get_mut(&id) {
                    tokens.rpc = Some(rpc);
                }
            }
            Err(error) => self.external_answered(id, Err(error)),
        }
    }

    pub(super) fn external_answered(
        &mut self,
        id: u64,
        outcome: Result<Option<Json>, RequestError>,
    ) {
        let outcome = match outcome {
            Err(error) => Err(("failed", Some(error.message))),
            Ok(result) => match result.as_ref().and_then(|result| result.get("data")) {
                Some(data @ Json::Arr(_)) => Ok(data.clone()),
                _ => Err(("failed", None)),
            },
        };
        self.finish_external(id, outcome);
    }

    /// Closes the file, answers, and lets the next request for it run.
    fn finish_external(&mut self, id: u64, outcome: Result<Json, (&str, Option<String>)>) {
        let Some(tokens) = self.externals.work.remove(&id) else { return };
        let serial = tokens.origin.serial;
        if tokens.opened == Some(self.generation(serial)) {
            self.session_close_document(serial, &tokens.uri);
        }
        self.forget_work(&tokens.origin, Work::External(id));
        self.send_tokens(&tokens.origin.client, &tokens.request_id, outcome);
        let turn = (serial, document_identity(&tokens.uri));
        let Some(queue) = self.externals.turns.get_mut(&turn) else { return };
        let was_first = queue.front() == Some(&id);
        queue.retain(|queued| *queued != id);
        match queue.front().copied() {
            None => {
                self.externals.turns.remove(&turn);
            }
            Some(next) if was_first => self.take_turn(next),
            Some(_) => {}
        }
    }

    fn send_tokens(
        &self,
        client: &str,
        request_id: &str,
        outcome: Result<Json, (&str, Option<String>)>,
    ) {
        let body = match outcome {
            Ok(data) => ("data", data),
            Err((code, detail)) => {
                let message = detail.unwrap_or_else(|| match code {
                    "unsupported" | "in-use" | "failed" => {
                        "Semantic tokens are unavailable for that definition source.".to_owned()
                    }
                    code => describe_failure(code).to_owned(),
                });
                ("error", error_body(code, message))
            }
        };
        self.send(
            client,
            &obj([
                ("type", string("lsp-external-semantic-tokens-result")),
                ("requestId", string(request_id)),
                body,
            ]),
        );
    }
}

fn status_message(key: &str, state: Json) -> Json {
    obj([("type", string("lsp-status")), ("sessionKey", string(key)), ("state", state)])
}
