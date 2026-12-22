//! Which sessions serve a document or a workspace, and closing them: when
//! their configuration changes, to make room, with their workspace, or at
//! shutdown.

use super::bridge::StartWaiter;
use super::definition::Definition;
use super::session::Session;
use super::{Host, HostCall, SessionLimits};
use crate::language_servers::config_store::{read_config, startable_definitions};
use crate::language_servers::session_registry::{
    fingerprint, AcquireDefinition, AcquireRequest, AcquireResult, CloseReason, ClosedSession,
};
use crate::language_servers::{
    detect_workspace_languages, resolve_language_id, select_for_file, select_for_workspace,
    DetectionCandidate,
};
use crate::transcripts::json::Json;

/// A call answered once these sessions' processes ended (every session for
/// `None`).
pub(super) struct CloseWaiter {
    call: u32,
    serials: Option<Vec<u32>>,
}

/// Why a document has no language server: a code and words for the editor.
pub(super) type Unavailable = (&'static str, String);

/// One document's hold on a session.
pub(super) struct Acquired {
    pub serial: u32,
    pub handle: u32,
    pub key: String,
    pub language_id: Option<String>,
    pub definition_id: String,
    pub display_name: String,
}

/// Who is asking, and for what. An empty path is the workspace itself.
pub(super) struct Acquire<'a> {
    pub workspace_id: &'a str,
    pub workspace_root: &'a str,
    pub editing_session_id: &'a str,
    pub relative_path: &'a str,
    pub limits: SessionLimits,
}

impl Host {
    fn read_workspace(&self, workspace_id: &str) -> (Vec<Definition>, Vec<String>) {
        let config = read_config(&self.options.data_dir, workspace_id).value;
        let startable =
            startable_definitions(&config).iter().filter_map(Definition::parse).collect();
        (startable, config.search_paths)
    }

    /// Finds or starts every session that claims a document, best first.
    pub(super) fn acquire_document(
        &mut self,
        request: &Acquire,
    ) -> Result<Vec<Acquired>, Unavailable> {
        self.ensure_running()?;
        let (startable, search_paths) = self.read_workspace(request.workspace_id);
        let candidates: Vec<_> = startable.iter().map(Definition::candidate).collect();
        let order = select_for_file(&candidates, request.relative_path);
        self.acquire_each(request, &startable, &order, &search_paths, "file")
    }

    /// Finds or starts every session for a workspace with no document in
    /// play: a symbol palette's question is about the repository, and the
    /// server that answers it may be one no open buffer would have started.
    pub(super) fn acquire_workspace(
        &mut self,
        request: &Acquire,
    ) -> Result<Vec<Acquired>, Unavailable> {
        self.ensure_running()?;
        let (mut startable, search_paths) = self.read_workspace(request.workspace_id);
        let candidates: Vec<_> = startable
            .iter()
            .map(|definition| DetectionCandidate {
                id: definition.fields.id.clone(),
                root_markers: definition.fields.root_markers.clone(),
                file_patterns: definition.fields.file_patterns.clone(),
            })
            .collect();
        let detected = detect_workspace_languages(request.workspace_root, &candidates, None, None);
        startable.retain(|definition| {
            detected.contains(&definition.fields.id)
                && definition.fields.workspace_symbols != Some(false)
        });
        let candidates: Vec<_> = startable.iter().map(Definition::candidate).collect();
        let order = select_for_workspace(&candidates);
        self.acquire_each(request, &startable, &order, &search_paths, "workspace")
    }

    fn ensure_running(&self) -> Result<(), Unavailable> {
        if self.disposed {
            return Err(("disabled", "Language support is shut down.".to_owned()));
        }
        Ok(())
    }

    fn acquire_each(
        &mut self,
        request: &Acquire,
        definitions: &[Definition],
        order: &[usize],
        search_paths: &[String],
        what: &str,
    ) -> Result<Vec<Acquired>, Unavailable> {
        if order.is_empty() {
            return Err(("no-definition", format!("No language server serves this {what}.")));
        }
        let mut acquired: Vec<Acquired> = Vec::new();
        for index in order {
            match self.acquire_definition(request, &definitions[*index], search_paths) {
                Ok(one) => acquired.push(one),
                Err(detail) => {
                    for held in acquired {
                        self.release(held.serial, held.handle);
                    }
                    return Err(("capacity", detail));
                }
            }
        }
        Ok(acquired)
    }

    fn acquire_definition(
        &mut self,
        request: &Acquire,
        definition: &Definition,
        search_paths: &[String],
    ) -> Result<Acquired, String> {
        let fields = &definition.fields;
        let root_path = definition.root(
            request.workspace_root,
            request.relative_path,
            &self.options.facts,
            &self.options.data_dir,
            request.workspace_id,
        );
        let outcome = self.registry.acquire(
            &AcquireRequest {
                workspace_id: request.workspace_id,
                workspace_root: request.workspace_root,
                editing_session_id: request.editing_session_id,
                relative_path: request.relative_path,
                root_path: &root_path,
                max_sessions_per_workspace: request.limits.per_workspace,
                max_sessions: request.limits.total,
            },
            &AcquireDefinition {
                id: fields.id.clone(),
                workspace_scope: fields.session_scope.as_deref() == Some("workspace"),
                max_sessions: fields.max_sessions,
                fingerprint: fingerprint(&definition.json, search_paths),
            },
        );
        // Configuration moved on, or room was made: nobody waits for these.
        self.close_sessions(outcome.closed);
        let (serial, key, created, handle) = match outcome.result {
            AcquireResult::Capacity(detail) => return Err(detail),
            AcquireResult::Attached { serial, key, created, handle } => {
                (serial, key, created, handle)
            }
        };
        if created {
            let env = self.options.facts.server_env(search_paths);
            let session = Session::new(
                key.clone(),
                request.workspace_id.to_owned(),
                definition.clone(),
                root_path,
                env,
                &self.options,
            );
            self.sessions.insert(serial, session);
        }
        self.attach(serial);
        Ok(Acquired {
            serial,
            handle,
            key,
            language_id: resolve_language_id(
                fields.extension_language_ids.as_ref(),
                &fields.language_ids,
                request.relative_path,
            ),
            definition_id: fields.id.clone(),
            display_name: fields.display_name.clone(),
        })
    }

    /// Detaches one document. The process stops once nothing references it.
    pub(super) fn release(&mut self, serial: u32, handle: u32) {
        self.registry.release(handle);
        self.detach(serial);
    }

    /// Detaches every document of sessions the registry dropped, telling the
    /// browser why (its cue to attach again and replay), then stops them.
    fn close_sessions(&mut self, closed: Vec<ClosedSession>) -> Vec<u32> {
        let mut serials = Vec::with_capacity(closed.len());
        for ClosedSession { serial, reason, .. } in closed {
            self.detach_session(serial, reason.as_str());
            self.dispose_session(serial);
            serials.push(serial);
        }
        serials
    }

    pub(super) fn answer_call(&mut self, call: u32, op: HostCall) {
        match op {
            HostCall::States(workspace_id) => {
                let states = self.states(workspace_id.as_deref());
                self.reply(call, Ok(states.stringify()));
            }
            HostCall::Retry { workspace_id, session_id } => {
                match self.registry.find_public(&workspace_id, &session_id) {
                    Some(serial) => self.restart(serial, StartWaiter::Retry(call)),
                    None => self.reply(call, Ok("false".to_owned())),
                }
            }
            HostCall::ConfigChanged(workspace_id) => {
                let (startable, search_paths) = self.read_workspace(&workspace_id);
                let fingerprints: Vec<(String, String)> = startable
                    .iter()
                    .map(|d| (d.fields.id.clone(), fingerprint(&d.json, &search_paths)))
                    .collect();
                let closed = self.registry.config_changed(&workspace_id, &fingerprints);
                self.close_and_reply(call, closed);
            }
            HostCall::DisposeWorkspace(workspace_id) => {
                let closed = self
                    .registry
                    .close_workspace(Some(&workspace_id), CloseReason::WorkspaceRemoved);
                self.close_and_reply(call, closed);
            }
            HostCall::Dispose => {
                self.disposed = true;
                let closed = self.registry.close_workspace(None, CloseReason::Shutdown);
                self.close_sessions(closed);
                // Sessions closed earlier may still be stopping; callers take
                // the answer to mean no language server process is left.
                self.close_waiters.push(CloseWaiter { call, serials: None });
                self.settle_close_waiters();
            }
        }
    }

    fn close_and_reply(&mut self, call: u32, closed: Vec<ClosedSession>) {
        let serials = self.close_sessions(closed);
        self.close_waiters.push(CloseWaiter { call, serials: Some(serials) });
        self.settle_close_waiters();
    }

    /// Answers the calls whose sessions are all gone.
    pub(super) fn settle_close_waiters(&mut self) {
        let sessions = &self.sessions;
        let (done, waiting): (Vec<_>, Vec<_>) = std::mem::take(&mut self.close_waiters)
            .into_iter()
            .partition(|waiter| match &waiter.serials {
                None => sessions.is_empty(),
                Some(serials) => !serials.iter().any(|s| sessions.contains_key(s)),
            });
        self.close_waiters = waiting;
        for waiter in done {
            self.reply(waiter.call, Ok("null".to_owned()));
        }
    }

    /// Every live session's state with its public id, workspace and root.
    fn states(&self, workspace_id: Option<&str>) -> Json {
        Json::Arr(
            self.registry
                .list(workspace_id)
                .into_iter()
                .filter_map(|row| {
                    let Json::Obj(mut state) = self.sessions.get(&row.serial)?.lifecycle.state()
                    else {
                        return None;
                    };
                    for (key, value) in [
                        ("sessionId", row.public_id),
                        ("workspaceId", row.workspace_id),
                        ("projectRoot", row.project_root),
                    ] {
                        state.push((key.to_owned(), Json::Str(value)));
                    }
                    Some(Json::Obj(state))
                })
                .collect(),
        )
    }
}
