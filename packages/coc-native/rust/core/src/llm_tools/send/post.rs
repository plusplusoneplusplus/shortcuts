//! Posting a follow-up into an existing chat.

use super::super::projects::{chat_link, cross_project_refusal, not_started, tracked_reply};
use super::super::{can, error_result, first_set, is, items, some, when, Host, ToolError};
use super::{failure, one_of, project_of, Send, DELIVERY_MODES, LOCAL_SERVER};
use crate::devtunnel::js::{regex, test};
use crate::language_servers::uri_mapping::encode_uri_component;
use crate::llm_tools::conversations::{parse_remote_key, REMOTE_KEY_PREFIX};
use crate::llm_tools::projects::untracked_reply;
use crate::llm_tools::ToolResult;
use crate::ralph::json::Js;

/// How many of the project's threads an unknown-target error lists.
const LISTED_THREADS: usize = 12;

fn remote_key(server: &Js, workspace: &Js) -> String {
    format!(
        "{REMOTE_KEY_PREFIX}{}:{}",
        encode_uri_component(&server.js_string()),
        encode_uri_component(&workspace.js_string())
    )
}

/// The chat a follow-up goes to.
struct Target {
    process: String,
    /// The requested or resolved workspace: an id or a remote clone key.
    workspace: Option<String>,
    /// The workspace the chat must be in.
    expected: Js,
    /// The project link used to address a sandbox chat.
    thread: Js,
}

impl<H: Host> Send<'_, H> {
    pub(super) async fn post(&self, process: String) -> ToolResult {
        if process.starts_with(REMOTE_KEY_PREFIX) {
            return Ok(error_result(
                "Remote processId prefixes are ambiguous. Use the exact remote processId and \
                 workspaceId: remote:<serverId>:<workspaceId> from list_workspaces.",
            ));
        }
        if is(&self.arg("mode"), "ralph") {
            return Ok(error_result(
                "Invalid mode: 'ralph' only applies when creating a new conversation. Omit \
                 `processId` to launch a Ralph session, or post with `ask` / `autopilot`.",
            ));
        }
        let requested = self.arg("workspaceId");
        let workspace = match &requested {
            Js::Str(id) => Some(crate::schedules::js_trim(id).to_owned()),
            _ => None,
        };
        let is_remote = |key: &str| key.starts_with(REMOTE_KEY_PREFIX);
        let exact = |id: &String| !id.is_empty() && (is_remote(id) || !id.contains('@'));
        if requested != Js::Undef && !workspace.as_ref().is_some_and(exact) {
            return Ok(error_result(
                "Post workspaceId must be an exact workspace ID or remote clone key; repo names \
                 are create-only. No follow-up was sent.",
            ));
        }

        // The project whose threads this chat may address: the project chat's
        // own, or a thread's project on this server (a thread in a sandbox
        // here, or in the project's folders).
        let project_thread = self.ctx.prop("projectThread");
        let project = some(first_set(vec![
            project_of(self.workspace.clone()),
            project_thread.prop("projectId"),
        ]));
        let is_thread_id = test(&regex("^rc[0-9a-f]+$", ""), &process);
        let mut local = Js::Undef;
        if (project.truthy() || project_thread.truthy()) && requested == Js::Undef && !is_thread_id
        {
            local =
                self.call("chats.find", vec![Js::str(process.as_str())]).await.unwrap_or(Js::Undef);
        }
        let mut target = Target { process, workspace, expected: Js::Undef, thread: Js::Undef };
        if is_thread_id {
            if let Err(error) = self.resolve_thread(&project, &mut target).await {
                return Ok(error);
            }
        } else if project.truthy()
            && can(self.ctx, "remoteThread")
            && target.workspace.as_deref().map_or(!local.truthy(), is_remote)
        {
            // A remote thread of this project, by its chat id alone: its
            // stored link names the server and workspace.
            let chat = Js::obj(vec![("processId", Js::str(target.process.as_str()))]);
            let link = self.call("threads.remote", vec![project.clone(), chat]).await?;
            if link.truthy() {
                let owner = remote_key(&link.prop("serverId"), &link.prop("workspaceId"));
                if let Some(given) = target.workspace.as_ref().filter(|given| **given != owner) {
                    return Ok(not_started(format!(
                        "workspaceId '{given}' does not match this project thread's owner \
                         ({owner}). Omit workspaceId: the thread id alone is enough. No \
                         follow-up was sent."
                    )));
                }
                target.workspace = Some(owner);
            }
        }

        if let Some(key) = target.workspace.clone().filter(|key| is_remote(key)) {
            return self.post_remote(&key, target).await;
        }
        // A project thread addressing a chat that is neither here nor one of
        // its project's threads.
        if project_thread.truthy() && !local.truthy() && !target.expected.truthy() {
            return Ok(not_started(self.unknown_target(&target.process, &project).await));
        }
        let origin = self.messaging_origin().await?;
        let result = match self.deliver(&target, origin).await {
            Ok(result) => result,
            Err(err) => {
                return Ok(error_result(format!(
                    "Failed to post message to conversation '{}': {}",
                    target.process, err.message
                )));
            }
        };
        if result.prop("processId") == Js::Undef {
            return Ok(result);
        }
        // A local sandbox thread this chat started reports its runs here
        // again, even once resolved.
        if self.known_chat() && can(self.ctx, "reporting") {
            let mut workspace = target.expected.clone();
            if workspace == Js::Undef {
                let found = self.call("chats.find", vec![Js::str(target.process.as_str())]).await;
                workspace = found.unwrap_or(Js::Undef).prop("workspaceId");
            }
            if workspace.truthy() {
                self.reporting(Js::str(LOCAL_SERVER), workspace, &target.process).await?;
            }
        }
        Ok(result.spread(vec![("threadId", target.thread)]))
    }

    /// Point `target` at the chat of a sandbox thread id, or say why not.
    async fn resolve_thread(&self, project: &Js, target: &mut Target) -> Result<(), Js> {
        if !project.truthy() || !can(self.ctx, "threads") {
            return Err(not_started(
                "A sandbox threadId must be continued from its owning project. No follow-up was \
                 sent.",
            ));
        }
        let threads = self.call("threads.list", vec![project.clone()]).await.map_err(|err| {
            not_started(format!(
                "Could not resolve the project thread: {}. No follow-up was sent.",
                err.message
            ))
        })?;
        let thread = items(&threads)
            .iter()
            .find(|link| is(&link.prop("id"), &target.process))
            .filter(|link| link.prop("projectId") == *project)
            .ok_or_else(|| {
                not_started(
                    "That sandbox thread does not belong to this project. No follow-up was sent.",
                )
            })?;
        let (server, workspace) = (thread.prop("serverId"), thread.prop("workspaceId"));
        let owner = if is(&server, LOCAL_SERVER) {
            workspace.js_string()
        } else {
            remote_key(&server, &workspace)
        };
        if target.workspace.as_ref().is_some_and(|given| *given != owner) {
            return Err(not_started(
                "workspaceId does not match the sandbox thread owner. Omit it when using a \
                 project threadId. No follow-up was sent.",
            ));
        }
        let process = thread.prop("processId");
        if !process.truthy() || !workspace.truthy() {
            return Err(not_started(format!(
                "The sandbox thread has not started its chat (state: {}). No follow-up was sent; \
                 wait for it to start.",
                thread.prop("state").js_string()
            )));
        }
        *target = Target {
            process: process.js_string(),
            workspace: Some(owner),
            expected: workspace,
            thread: thread.prop("id"),
        };
        Ok(())
    }

    /// The thread id when that chat is a project thread that reports each
    /// finished run back to the calling chat.
    async fn reporting(&self, server: Js, workspace: Js, process: &str) -> ToolResult {
        let thread = Js::obj(vec![
            ("serverId", server),
            ("workspaceId", workspace),
            ("processId", Js::str(process)),
            ("parentProcessId", self.parent.clone()),
        ]);
        self.call("threads.reporting", vec![self.workspace.clone(), thread]).await
    }

    async fn post_remote(&self, key: &str, target: Target) -> ToolResult {
        let Some((server, workspace)) = parse_remote_key(key) else {
            return Ok(not_started("Invalid remote workspace clone key. No follow-up was sent."));
        };
        let (server, workspace) = (Js::Str(server), Js::Str(workspace));
        let delivery_mode = self.arg("deliveryMode");
        if delivery_mode != Js::Undef && !one_of(&delivery_mode, &DELIVERY_MODES) {
            return Ok(not_started(format!(
                "Invalid deliveryMode: '{}'.",
                delivery_mode.js_string()
            )));
        }
        if !can(self.ctx, "remotePost") {
            return Ok(not_started(
                "Remote follow-up transport is unavailable. No follow-up was sent.",
            ));
        }
        // A project thread this chat started already reports each finished run
        // back here; tracking this message too would return its result twice.
        let reporting = if self.known_chat() && can(self.ctx, "reporting") {
            some(self.reporting(server.clone(), workspace.clone(), &target.process).await?)
        } else {
            Js::Undef
        };
        let failed = || {
            error_result(
                "Remote follow-up failed. Inspect the remote chat before retrying; do not send a \
                 duplicate follow-up.",
            )
        };
        let origin = if reporting.truthy() {
            Ok(Js::Undef)
        } else {
            self.result_origin(Js::str("Remote follow-up")).await
        };
        let Ok(origin) = origin else { return Ok(failed()) };
        let request = Js::obj(vec![
            ("serverId", server),
            ("workspaceId", workspace.clone()),
            ("processId", Js::Str(target.process)),
            ("content", Js::str(self.content.as_str())),
            ("mode", some(self.arg("mode"))),
            ("model", self.model.clone()),
            ("effortTier", when(!self.model.truthy(), self.effort_tier.clone())),
            ("deliveryMode", some(delivery_mode)),
            ("resultOrigin", origin),
        ]);
        let Ok(sent) = self.call("directory.postChat", vec![request]).await else {
            return Ok(failed());
        };
        if let Some(failure) = failure(&sent) {
            let state = failure.prop("dispatchState");
            return Ok(if state.truthy() {
                Js::obj(vec![("error", failure.prop("message")), ("dispatchState", state)])
            } else {
                failed()
            });
        }
        let process = sent.prop("processId");
        let Ok(link) = chat_link(&sent.prop("serverIdentity"), &workspace, &process) else {
            return Ok(failed());
        };
        let reply = first_set(vec![
            sent.prop("resultDelivery"),
            when(reporting.truthy(), tracked_reply(reporting)),
            untracked_reply(Js::str(
                "The remote follow-up was admitted, but automatic result return to the \
                 originating conversation (including WhatsApp/Teams) is unavailable. Use openLink \
                 to inspect its outcome; do not send a duplicate follow-up.",
            )),
        ]);
        Ok(Js::obj(vec![
            ("processId", process),
            ("threadId", target.thread),
            ("turnIndex", sent.prop("turnIndex")),
            ("delivery", some(sent.prop("delivery"))),
            ("openLink", link),
            ("resultDelivery", reply),
        ]))
    }

    /// Error text for a project thread's message to a chat that is neither on
    /// this server nor one of its project's threads: the threads it can reach,
    /// by name and id, so the next call can name one.
    async fn unknown_target(&self, target: &str, project: &Js) -> String {
        let head = format!("No thread '{target}' in this project; nothing was sent.");
        if !project.truthy() {
            return format!(
                "{head} This thread runs on a server its project does not live on, so it reaches \
                 only chats on this server. Put what the other thread needs in your reply: your \
                 finished run goes back to the project chat, which can pass it on."
            );
        }
        // The list is only a hint; the error stands without it.
        let threads = if can(self.ctx, "threads") {
            self.call("threads.list", vec![project.clone()]).await.unwrap_or(Js::Undef)
        } else {
            Js::Undef
        };
        let rows: Vec<&Js> =
            items(&threads).iter().filter(|row| row.prop("projectId") == *project).collect();
        let line = |row: &&Js| {
            let id = row.prop("id").js_string();
            let process = row.prop("processId");
            let address = if process.truthy() {
                format!("thread \"{}\" or \"{id}\"", process.js_string())
            } else {
                format!("\"{id}\" (not started yet: {})", row.prop("state").js_string())
            };
            let server = row.prop("serverId");
            let place = if is(&server, LOCAL_SERVER) {
                "this server".to_owned()
            } else {
                super::super::or(row.prop("serverLabel"), server).js_string()
            };
            format!("- {}: {address} on {place}", row.prop("title").to_json())
        };
        let mut lines: Vec<String> = rows.iter().take(LISTED_THREADS).map(line).collect();
        if rows.len() > lines.len() {
            lines.push(format!("…and {} more.", rows.len() - lines.len()));
        }
        let list =
            if lines.is_empty() { ".".to_owned() } else { format!(":\n{}", lines.join("\n")) };
        format!(
            "{head} Use `thread: \"project\"` for the project chat, or another thread's chat id \
             or thread id{list}"
        )
    }

    /// Deliver into a chat on this server.
    async fn deliver(&self, target: &Target, origin: Js) -> Result<Js, ToolError> {
        let delivery_mode = self.arg("deliveryMode");
        if delivery_mode != Js::Undef && !one_of(&delivery_mode, &DELIVERY_MODES) {
            return Ok(error_result(format!(
                "Invalid deliveryMode: '{}'. Valid delivery modes: {}. Note: deliveryMode only \
                 applies when posting into an existing conversation.",
                delivery_mode.js_string(),
                DELIVERY_MODES.join(", ")
            )));
        }
        if !can(self.ctx, "post") {
            return Ok(error_result(
                "Posting to an existing conversation is not available in this context (no \
                 message-delivery capability was wired).",
            ));
        }
        let process = &target.process;
        let chat = self.call("chats.find", vec![Js::str(process.as_str())]).await?;
        // The tier of the chat's own provider; an explicit model wins.
        let mut model = self.model.clone();
        let mut effort = Js::Undef;
        if !model.truthy() && self.effort_tier.truthy() {
            if !chat.truthy() {
                return Ok(error_result(format!(
                    "Cannot resolve effortTier '{}': process '{process}' was not found.",
                    self.effort_tier.js_string()
                )));
            }
            let provider = first_set(vec![
                super::concrete_provider(chat.prop("provider")),
                Js::str("copilot"),
            ]);
            match self.tier(&provider, &self.effort_tier).await? {
                Ok(tier) => {
                    model = tier.prop("resolved");
                    effort = some(tier.prop("reasoningEffort"));
                }
                Err(message) => return Ok(error_result(message)),
            }
        }
        if !chat.truthy() {
            return Ok(error_result(format!(
                "Conversation '{process}' not found; no message was sent."
            )));
        }
        let workspace = chat.prop("workspaceId");
        if target.expected.truthy() && workspace != target.expected {
            return Ok(not_started(
                "Conversation does not belong to the requested workspace. No follow-up was sent.",
            ));
        }
        let refusal =
            cross_project_refusal(&workspace, &chat, &self.parent, self.ctx, self.host).await;
        if let Some(refusal) = refusal {
            return Ok(error_result(refusal));
        }
        let link = chat_link(&self.ctx.prop("serverIdentity"), &workspace, &chat.prop("id"))?;
        let relay = self.call("chats.sender", vec![]).await?;
        let input = Js::obj(vec![
            ("processId", Js::str(process.as_str())),
            ("content", Js::str(self.content.as_str())),
            ("mode", some(self.arg("mode"))),
            ("model", model),
            ("effort", effort),
            ("deliveryMode", some(delivery_mode)),
            ("parentProcessId", some(self.parent.clone())),
            ("messagingOrigin", origin),
            ("relayFrom", some(relay)),
        ]);
        let sent = self.call("chats.post", vec![input]).await?;
        Ok(Js::obj(vec![
            ("processId", Js::str(process.as_str())),
            ("openLink", link),
            ("turnIndex", sent.prop("turnIndex")),
            ("delivery", some(sent.prop("delivery"))),
            ("resultDelivery", some(sent.prop("resultDelivery"))),
            ("title", some(chat.prop("title"))),
            ("orchestrator", when(chat.prop("orchestrator").truthy(), Js::Bool(true))),
        ]))
    }
}
