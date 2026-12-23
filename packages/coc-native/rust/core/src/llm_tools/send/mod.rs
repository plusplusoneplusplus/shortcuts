//! `send_message` and `cancel_thread`: the one way an agent starts, continues
//! or stops a thread, here or on a remote CoC server.
//!
//! - `send_message` without `thread` starts a new thread ([`create`]). Project
//!   orchestrators always start a project-owned sandbox; other chats can ask
//!   for a sandbox with `repos` and/or `server`, or start in place.
//! - With `thread` it posts a follow-up ([`post`]). A mode other than the
//!   thread's current one starts a new turn; otherwise it steers when possible
//!   and queues when it cannot.
//! - With `project` it messages another project's chat ([`super::projects`]).
//! - `cancel_thread` stops a thread's running turn and keeps its history.
//!
//! All of them run through [`send_to_conversation`], whose arguments and
//! results call the chat `processId`.
//!
//! `ctx`: `workspaceId`, `parentProcessId` (the invoking chat), `sessionId`,
//! `toolCallId`, `serverIdentity`, `remoteResults` (undefined, or whether results go back to messaging apps),
//! `projectThread` (`{ projectId?, toOrigin }` in a project thread) and `can`.
//!
//! Host operations. A chat is `{ id, status, workspaceId, parentProcessId,
//! provider, reasoningEffort, orchestrator, title, sessionId,
//! resumeUnavailable }`; the ones marked † answer `{ failed: { message, … } }`
//! instead of failing.
//! - `chats.get(id, workspace?)`, `chats.find(id)` (also by task id),
//!   `chats.firstTask(id)`, `chats.isOrchestrator()`, `chats.sender()`,
//!   `chats.autoCompactTokens()` (for the threads an orchestrator starts),
//!   `chats.images(ids)` → `{ count }` or `{ error }`; the binding attaches
//!   those images to what this call sends;
//! - `chats.post(input)`, `chats.start(task, requestId?)`,
//!   `chats.cancel(id, workspace)`†, `ralph.launch(request)`,
//!   `jobs.track(job)`, `messaging.origin()`;
//! - `directory.list()`, `directory.postChat`†, `directory.startChat`†,
//!   `directory.cancelChat`†, `servers.autoRouting(server)`,
//!   `servers.validateProvider(server, provider)`, `servers.list()`,
//!   `workspaces.registered(id)`;
//! - `threads.start(request)`, `threads.list(project)`,
//!   `threads.remote(project, target)`, `threads.reporting(project, target)`,
//!   `threads.projectChat()`, `origin.send(target, content)`;
//! - `projects.threadModel(id)`, `projects.runOn(id)`;
//! - `providers.autoRouting()`, `providers.validate(provider)`, `providers.fits(provider, model)`,
//!   `providers.tier(provider, tier)` → `{ model, reasoningEffort, resolved,
//!   coerced }`.

mod create;
mod post;

use sha2::{Digest, Sha256};

use super::conversations::{parse_remote_key, REMOTE_KEY_PREFIX};
use super::projects::{self, chat_link, cross_project_refusal, not_started};
use super::{can, error_result, is, items, some, trimmed, when, Host, ToolError, ToolResult};
use crate::devtunnel::js::{regex, test, utf16_len};
use crate::ralph::json::Js;
use crate::repo_groups::values::is_group_id;

pub(super) use create::{resolve_workspace, task_spec};

/// The sandbox host id of this server.
const LOCAL_SERVER: &str = "local";
/// The `thread` a project thread uses to reach its project chat.
const PROJECT_CHAT: &str = "project";
const PROVIDERS: [&str; 4] = ["copilot", "codex", "claude", "freehand"];
const DELIVERY_MODES: [&str; 3] = ["immediate", "enqueue", "steer"];

fn one_of(value: &Js, allowed: &[&str]) -> bool {
    matches!(value, Js::Str(text) if allowed.contains(&text.as_str()))
}

fn has(args: &Js, field: &str) -> bool {
    args.prop(field) != Js::Undef
}

/// A concrete provider, else undefined.
fn concrete_provider(value: Js) -> Js {
    when(one_of(&value, &PROVIDERS), value)
}

/// The project a workspace id names, if it is a project's.
fn project_of(workspace: Js) -> Js {
    let group = matches!(&workspace, Js::Str(id) if is_group_id(id));
    when(group, workspace)
}

fn thread_project(ctx: &Js) -> Js {
    some(super::first_set(vec![
        project_of(ctx.prop("workspaceId")),
        ctx.prop("projectThread").prop("projectId"),
    ]))
}

fn is_thread_id(process: &str) -> bool {
    test(&regex("^rc[0-9a-f]+$", ""), process)
}

/// The fields of a host's `{ failed }` answer.
fn failure(answer: &Js) -> Option<Js> {
    answer.get("failed").cloned()
}

// ---------------------------------------------------------------------------
// The tools
// ---------------------------------------------------------------------------

/// Results name the chat `processId`; the tools call it `thread`.
fn thread_result(mut result: Js) -> Js {
    if let id @ Js::Str(_) = result.prop("processId") {
        result.remove("processId");
        result.set("thread", id);
    }
    result
}

pub(super) async fn cancel_thread(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let thread = args.prop("thread");
    if trimmed(&thread).is_empty() {
        return Ok(error_result("cancel_thread requires a non-empty thread."));
    }
    let request = Js::obj(vec![
        ("action", Js::str("cancel")),
        ("processId", thread),
        ("workspaceId", args.prop("workspaceId")),
    ]);
    send_to_conversation(&request, ctx, host).await.map(thread_result)
}

pub(super) async fn send_message(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let thread = args.prop("thread");
    let project_thread = ctx.prop("projectThread");
    if project_thread.truthy() {
        return from_project_thread(&thread, args, &project_thread, ctx, host).await;
    }
    let follow_up = thread != Js::Undef;
    if follow_up && has(args, "project") {
        return Ok(not_started("project sends to another project's project chat; omit thread."));
    }
    if follow_up && (has(args, "repos") || has(args, "server")) {
        return Ok(error_result("repos and server only apply to a new thread; omit thread."));
    }
    let mut request = args.clone();
    request.remove("thread");
    // Older callers may still pass `delivery`; admission owns the mode boundary.
    request.remove("delivery");
    if follow_up {
        request.set("processId", thread);
        request.set("deliveryMode", Js::str("steer"));
    }
    let mut result = thread_result(send_to_conversation(&request, ctx, host).await?);
    if follow_up && is(&result.prop("delivery"), "queued") {
        result.set(
            "note",
            Js::str(
                "The message is queued for a separate turn; it does not interrupt or stop a \
                 running turn. Use `cancel_thread` to stop the thread.",
            ),
        );
    }
    Ok(result)
}

/// The Claude app rule: threads ask the project chat; they never start
/// threads, nor set up or redirect another chat's turn.
async fn from_project_thread(
    thread: &Js,
    args: &Js,
    project_thread: &Js,
    ctx: &Js,
    host: &impl Host,
) -> ToolResult {
    if *thread == Js::Undef {
        return Ok(not_started(
            "Threads do not start threads; nothing was started. To get a separate thread, call \
             send_message with `thread: \"project\"` and the user's request copied verbatim: the \
             project chat decides and starts it.",
        ));
    }
    let to_origin = project_thread.prop("toOrigin").truthy();
    let chat = if is(thread, PROJECT_CHAT) {
        let task = Js::obj(vec![
            ("processId", ctx.prop("parentProcessId")),
            ("content", args.prop("content")),
        ]);
        if is_own_task(&task, host).await {
            return Ok(not_started(
                "This is your own task (the first message the project chat sent you), so nothing \
                 was sent. You are the thread doing this work: do it yourself here, even when it \
                 says to start, port or run something on a machine. Message the project chat \
                 only about separate work, or put what you need in your reply.",
            ));
        }
        if to_origin {
            return Ok(send_to_origin(thread, args, host).await);
        }
        let chat = host.call("threads.projectChat", vec![]).await?;
        if !chat.truthy() {
            return Ok(not_started(
                "This thread's project chat is on another machine, so nothing was sent. Put the \
                 request in your reply: your finished run goes back to the project chat.",
            ));
        }
        chat
    } else {
        // A sibling thread on another server: through the project's server.
        if to_origin
            && !host.call("chats.find", vec![thread.clone()]).await.is_ok_and(|chat| chat.truthy())
        {
            return Ok(send_to_origin(thread, args, host).await);
        }
        thread.clone()
    };
    let request = Js::obj(vec![
        ("content", args.prop("content")),
        ("attachments", args.prop("attachments")),
        ("deliveryMode", Js::str("steer")),
        ("processId", chat),
    ]);
    send_to_conversation(&request, ctx, host).await.map(thread_result)
}

/// A hosted sandbox thread's message, queued for its project's server.
async fn send_to_origin(target: &Js, args: &Js, host: &impl Host) -> Js {
    let content = args.prop("content");
    if trimmed(&content).is_empty() {
        return not_started("send_message requires non-empty content.");
    }
    if let Err(err) = host.call("origin.send", vec![target.clone(), content]).await {
        return not_started(format!("Not sent: {}", err.message));
    }
    let images = if items(&args.prop("attachments")).is_empty() {
        ""
    } else {
        " Images are not sent between servers: describe them in the text if they matter."
    };
    Js::obj(vec![
        ("thread", target.clone()),
        ("delivery", Js::str("pending")),
        (
            "note",
            Js::Str(format!(
                "Your project chat is on another server. The message is queued and is delivered \
                 when that server next connects (usually within seconds); its answer comes back \
                 here as a message.{images}"
            )),
        ),
    ])
}

/// Lowercase words only, so whitespace, punctuation and markdown do not hide
/// a copy.
fn words(text: &str) -> String {
    let words = regex(r"[^\p{L}\p{N}]+", "u").replace_all(&text.to_lowercase(), " ");
    words.trim().to_owned()
}

/// True when `content` is essentially the thread's own task: it contains the
/// first user message of `processId`, or is most of it. Short first messages
/// and store failures never match, so ordinary messages always go through.
pub(super) async fn is_own_task(args: &Js, host: &impl Host) -> bool {
    let (thread, content) = (args.prop("processId"), args.prop("content"));
    let Js::Str(content) = content else { return false };
    if !thread.truthy() {
        return false;
    }
    let Ok(Js::Str(first)) = host.call("chats.firstTask", vec![thread]).await else {
        return false;
    };
    let (task, sent) = (words(&first), words(&content));
    let (task_length, sent_length) = (utf16_len(&task) as f64, utf16_len(&sent) as f64);
    if task_length < 40.0 || sent.is_empty() {
        return false;
    }
    sent.contains(&task) || (task.contains(&sent) && sent_length >= task_length * 0.6)
}

// ---------------------------------------------------------------------------
// The engine
// ---------------------------------------------------------------------------

/// The chat addressed by a send or cancellation.
struct Target {
    process: String,
    /// The requested or resolved workspace: an id or a remote clone key.
    workspace: Option<String>,
    /// The workspace the chat must be in.
    expected: Js,
    /// The project link used to address a sandbox chat.
    thread: Js,
}

/// A send whose shared arguments were checked.
struct Send<'a, H> {
    args: &'a Js,
    ctx: &'a Js,
    host: &'a H,
    content: String,
    /// The image ids to send, undefined when there are none.
    images: Js,
    model: Js,
    /// A concrete provider or `auto`.
    provider: Js,
    effort_tier: Js,
    /// The calling chat's workspace and id.
    workspace: Js,
    parent: Js,
}

pub(super) async fn send_to_conversation(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let action = args.prop("action");
    if is(&action, "cancel") {
        return cancel(args, ctx, host).await;
    }
    if action != Js::Undef && !is(&action, "send") {
        return Ok(error_result(format!(
            "Unknown action: '{}'. Valid actions: send, cancel.",
            action.js_string()
        )));
    }
    let mode = args.prop("mode");
    let ralph = is(&mode, "ralph");
    if has(args, "entryPoint")
        && (has(args, "processId")
            || !ralph
            || !one_of(&args.prop("entryPoint"), &["grill", "execute"]))
    {
        return Ok(error_result(
            "entryPoint requires create-only mode ralph and must be grill or execute.",
        ));
    }
    let content = args.prop("content");
    if trimmed(&content).is_empty() {
        return Ok(error_result("Missing required field: content must be a non-empty string."));
    }
    let content = content.js_string();

    let attachments = args.prop("attachments");
    if attachments != Js::Undef && !matches!(attachments, Js::Arr(_)) {
        return Ok(error_result("attachments must be a list of image ids (img_…)."));
    }
    let mut images = Js::Undef;
    if !items(&attachments).is_empty() {
        if ralph {
            return Ok(error_result("attachments are not supported for Ralph goals."));
        }
        let found = host.call("chats.images", vec![attachments.clone()]).await?;
        if has(&found, "error") {
            return Ok(not_started(found.prop("error").js_string()));
        }
        let mut unique: Vec<Js> = Vec::new();
        for id in items(&attachments) {
            if !unique.contains(id) {
                unique.push(id.clone());
            }
        }
        images = Js::Arr(unique);
    }

    if has(args, "project") {
        let project = args.prop("project");
        let project = trimmed(&project);
        if project.is_empty() {
            return Ok(error_result(
                "project must be a project id from list_projects, a name, or name@server.",
            ));
        }
        let elsewhere = [
            "processId",
            "workspaceId",
            "repos",
            "server",
            "title",
            "provider",
            "priority",
            "entryPoint",
        ];
        if ralph || images != Js::Undef || elsewhere.iter().any(|field| has(args, field)) {
            return Ok(not_started(
                "project takes only content; omit thread, workspaceId, repos, server, mode ralph \
                 and attachments. Nothing was sent.",
            ));
        }
        return projects::send(project, &content, ctx, host).await;
    }

    if mode != Js::Undef && !one_of(&mode, &["autopilot", "ask", "ralph"]) {
        return Ok(error_result(format!(
            "Invalid mode: '{}'. send_to_conversation only supports: autopilot, ask, ralph.",
            mode.js_string()
        )));
    }
    let model = args.prop("model");
    if model != Js::Undef && trimmed(&model).is_empty() {
        return Ok(error_result("Invalid model: must be a non-empty string when provided."));
    }
    let model = when(model != Js::Undef, Js::str(trimmed(&model)));
    let provider = args.prop("provider");
    if provider != Js::Undef && !is(&provider, "auto") && !one_of(&provider, &PROVIDERS) {
        return Ok(error_result(format!(
            "Invalid provider: '{}'. Valid providers: auto, {}. Note: provider only applies when \
             creating a new conversation; in post mode the existing conversation provider is \
             unchanged.",
            provider.js_string(),
            PROVIDERS.join(", ")
        )));
    }
    let effort_tier = args.prop("effortTier");
    if effort_tier != Js::Undef && !one_of(&effort_tier, &["very-low", "low", "medium", "high"]) {
        return Ok(error_result(format!(
            "Invalid effortTier: '{}'. Valid tiers: very-low, low, medium, high. Note: when \
             `model` is also supplied, `model` wins and the tier is ignored.",
            effort_tier.js_string()
        )));
    }

    let send = Send {
        args,
        ctx,
        host,
        content,
        images,
        model,
        provider,
        effort_tier,
        workspace: ctx.prop("workspaceId"),
        parent: ctx.prop("parentProcessId"),
    };
    let target = args.prop("processId");
    match trimmed(&target) {
        "" => send.create().await,
        id => send.post(id.to_owned()).await,
    }
}

/// `action: "cancel"`: stop queued or running work through the shared
/// cancellation service, without content or a new turn.
async fn cancel(args: &Js, ctx: &Js, host: &impl Host) -> ToolResult {
    let process = args.prop("processId");
    let process = trimmed(&process);
    if process.is_empty() {
        return Ok(error_result("Cancel requires a non-empty processId."));
    }
    let workspace = args.prop("workspaceId");
    if workspace != Js::Undef && !matches!(workspace, Js::Str(_)) {
        return Ok(error_result("Cancel workspaceId must be an exact local workspace ID."));
    }
    if process.starts_with(REMOTE_KEY_PREFIX) {
        return Ok(error_result(
            "Use the exact chat id as thread; name its server with workspaceId \
             remote:<serverId>:<workspaceId>.",
        ));
    }
    let key = match &workspace {
        Js::Str(key) => Some(key.as_str()),
        _ => None,
    };
    let remote = key.filter(|key| key.starts_with(REMOTE_KEY_PREFIX));
    let remote_target = remote.and_then(parse_remote_key);
    if remote.map_or(key.is_some_and(|key| key.contains('@')), |_| remote_target.is_none()) {
        return Ok(error_result(
            "Cancel workspaceId must be an exact local workspace ID or a remote clone key \
             (remote:<serverId>:<workspaceId>).",
        ));
    }
    let send_only = [
        "content",
        "mode",
        "entryPoint",
        "deliveryMode",
        "title",
        "model",
        "provider",
        "effortTier",
        "priority",
        "attachments",
    ];
    if send_only.iter().any(|field| has(args, field)) {
        return Ok(error_result(
            "Cancel does not accept send-only fields; use { action: \"cancel\", processId, \
             workspaceId? }.",
        ));
    }

    // A thread on another server is the project's own thread, found by its
    // stored link; a bare chat id only goes there when no local chat has it.
    let project = thread_project(ctx);
    let thread_id = is_thread_id(process);
    let (process, workspace) = if thread_id {
        let mut target = Target {
            process: process.to_owned(),
            workspace: key.map(str::to_owned),
            expected: Js::Undef,
            thread: Js::Undef,
        };
        if let Err(error) = target.resolve_thread(&project, ctx, host, true).await {
            return Ok(error);
        }
        if let Some((server, workspace)) = target.workspace.as_deref().and_then(parse_remote_key) {
            let thread = Js::obj(vec![
                ("serverId", Js::Str(server)),
                ("workspaceId", Js::Str(workspace)),
                ("processId", Js::Str(target.process)),
            ]);
            return Ok(cancel_remote(thread, ctx, host).await);
        }
        (Js::Str(target.process), target.expected)
    } else {
        (Js::str(process), workspace)
    };
    let mut own_remote = Js::Undef;
    if !thread_id
        && can(ctx, "remoteThread")
        && project.truthy()
        && (remote_target.is_some()
            || !host.call("chats.find", vec![process.clone()]).await?.truthy())
    {
        let (server, workspace) = remote_target.clone().unzip();
        let target = Js::obj(vec![
            ("processId", process.clone()),
            ("serverId", Js::opt_str(server.as_deref())),
            ("workspaceId", Js::opt_str(workspace.as_deref())),
        ]);
        own_remote = host.call("threads.remote", vec![project, target]).await?;
    }
    if own_remote.truthy() {
        return Ok(cancel_remote(own_remote, ctx, host).await);
    }
    if remote_target.is_some() {
        return Ok(error_result(
            "That chat belongs to another project or is not a thread of this one; nothing was \
             stopped.",
        ));
    }

    if !can(ctx, "cancel") {
        return Ok(error_result(
            "Cancellation is not available in this context (no cancellation capability was \
             wired).",
        ));
    }
    let chat = host.call("chats.find", vec![process.clone()]).await?;
    if chat.truthy() {
        let parent = ctx.prop("parentProcessId");
        let refusal =
            cross_project_refusal(&chat.prop("workspaceId"), &chat, &parent, ctx, host).await;
        if let Some(refusal) = refusal {
            return Ok(error_result(refusal));
        }
    }
    let failed = |message: Js, code: Js| {
        error_result(format!("Failed to cancel conversation: {}", message.js_string()))
            .spread(vec![("code", code)])
    };
    let result = match host.call("chats.cancel", vec![process, workspace]).await {
        Ok(result) => result,
        Err(err) => return Ok(failed(Js::Str(err.message), Js::Undef)),
    };
    if let Some(failure) = failure(&result) {
        return Ok(failed(failure.prop("message"), failure.prop("code")));
    }
    let (server, workspace) = (ctx.prop("serverIdentity"), result.prop("workspaceId"));
    if !server.truthy() || !workspace.truthy() {
        return Ok(result);
    }
    Ok(match chat_link(&server, &workspace, &result.prop("processId")) {
        Ok(link) => result.spread(vec![("openLink", link)]),
        Err(err) => failed(Js::Str(err.message), Js::Undef),
    })
}

async fn cancel_remote(thread: Js, ctx: &Js, host: &impl Host) -> Js {
    if !can(ctx, "remoteCancel") {
        return error_result(
            "Stopping a thread on another server is not available in this context.",
        );
    }
    let workspace = thread.prop("workspaceId");
    let refused =
        |message: &str| error_result(format!("The server refused to stop the thread: {message}"));
    let result = match host.call("directory.cancelChat", vec![thread]).await {
        Ok(result) => result,
        Err(err) => return refused(&err.message),
    };
    if let Some(failure) = failure(&result) {
        let server = failure.prop("server").js_string();
        let (message, outcome) = if is(&failure.prop("kind"), "offline") {
            (
                format!(
                    "Server \"{server}\" is not reachable, so the thread was not stopped. It may \
                     still be running; try again when the server is back."
                ),
                "unreachable",
            )
        } else if is(&failure.prop("kind"), "unknown") {
            (
                format!(
                    "The stop was sent, but server \"{server}\" did not confirm it. It is \
                     unknown whether the thread stopped; `project_threads` shows its current \
                     state."
                ),
                "unknown",
            )
        } else {
            return refused(&failure.prop("message").js_string());
        };
        return error_result(message).spread(vec![("outcome", Js::str(outcome))]);
    }
    let (process, outcome) = (result.prop("processId"), result.prop("outcome"));
    match chat_link(&result.prop("serverIdentity"), &workspace, &process) {
        Ok(link) => Js::obj(vec![
            ("processId", process),
            ("cancelled", Js::Bool(is(&outcome, "stopped"))),
            ("outcome", outcome),
            ("status", result.prop("status")),
            ("openLink", link),
        ]),
        Err(err) => refused(&err.message),
    }
}

impl<H: Host> Send<'_, H> {
    fn arg(&self, name: &str) -> Js {
        self.args.prop(name)
    }

    async fn call(&self, op: &str, args: Vec<Js>) -> ToolResult {
        self.host.call(op, args).await
    }

    /// A durable id for this call: retries of the same tool call share
    /// admission; separate calls remain separate jobs.
    fn admission_id(&self) -> String {
        let chat = super::first_set(vec![self.parent.clone(), self.ctx.prop("sessionId")]);
        let key = Js::Arr(vec![chat, self.workspace.clone(), self.ctx.prop("toolCallId")]);
        let digest = Sha256::digest(key.to_json());
        let hex: String = digest.iter().take(16).map(|byte| format!("{byte:02x}")).collect();
        hyphenated(&hex)
    }

    /// [`Self::admission_id`] as a valid UUID, which other servers require.
    /// A digest that already is one stays as it was.
    fn remote_request_id(&self) -> String {
        let id = self.admission_id();
        let mut hex: Vec<u8> = id.bytes().filter(|byte| *byte != b'-').collect();
        let valid = matches!(hex[12], b'1'..=b'8') && matches!(hex[16], b'8' | b'9' | b'a' | b'b');
        if valid {
            return id;
        }
        let digit = (hex[16] as char).to_digit(16).unwrap_or(0);
        hex[12] = b'8';
        hex[16] = b"89ab"[(digit & 3) as usize];
        hyphenated(&String::from_utf8_lossy(&hex))
    }

    /// Why `provider` cannot run `model` or `tier`, if it cannot.
    async fn incompatible(
        &self,
        provider: &Js,
        model: &Js,
        tier: &Js,
    ) -> Result<Option<String>, ToolError> {
        let named = provider.js_string();
        if model.truthy() {
            let fits =
                self.call("providers.fits", vec![provider.clone(), model.clone()]).await?.truthy();
            return Ok((!fits).then(|| {
                format!("Model '{}' is not compatible with provider '{named}'.", model.js_string())
            }));
        }
        if !tier.truthy() {
            return Ok(None);
        }
        Ok(self.tier(provider, tier).await?.err())
    }

    /// The configured tier, or why it cannot be used.
    async fn tier(&self, provider: &Js, tier: &Js) -> Result<Result<Js, String>, ToolError> {
        let found = self.call("providers.tier", vec![provider.clone(), tier.clone()]).await?;
        let (provider, tier) = (provider.js_string(), tier.js_string());
        Ok(if !found.truthy() {
            Err(format!("No effort tier '{tier}' is configured for provider '{provider}'."))
        } else if found.prop("coerced").truthy() {
            Err(format!(
                "Effort tier '{tier}' resolves to model '{}', which is not compatible with \
                 provider '{provider}'.",
                found.prop("model").js_string()
            ))
        } else {
            Ok(found)
        })
    }

    /// The invoking chat, as other servers address results to it.
    fn origin_chat(&self) -> Js {
        Js::obj(vec![("workspaceId", self.workspace.clone()), ("processId", self.parent.clone())])
    }

    fn known_chat(&self) -> bool {
        self.workspace.truthy() && self.parent.truthy()
    }

    async fn messaging_origin(&self) -> ToolResult {
        if !can(self.ctx, "origin") {
            return Ok(Js::Undef);
        }
        self.call("messaging.origin", vec![]).await.map(some)
    }

    /// Where another server returns this call's result. Tracked admission
    /// carries no files, so a message with images is sent untracked.
    async fn result_origin(&self, title: Js) -> ToolResult {
        let enabled = self.ctx.prop("remoteResults");
        if enabled == Js::Undef || !self.known_chat() || self.images != Js::Undef {
            return Ok(Js::Undef);
        }
        let origin = if enabled.truthy() { self.messaging_origin().await? } else { Js::Undef };
        Ok(Js::obj(vec![
            ("parent", self.origin_chat()),
            ("title", title),
            ("requestId", Js::Str(self.remote_request_id())),
            ("messagingOrigin", origin),
        ]))
    }
}

fn hyphenated(hex: &str) -> String {
    [&hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..]].join("-")
}
