//! Starting a new chat: in a fresh sandbox, in place, on another server, or
//! as a Ralph session.

use super::super::keyed_locks::KeyedLocks;
use super::super::projects::{
    candidates, chat_link, cross_project_refusal, not_started, tracked_reply, untracked_reply,
};
use super::super::{
    can, error_result, first_set, is, items, some, trimmed, when, Host, ToolResult,
};
use super::{concrete_provider, failure, has, one_of, Send, LOCAL_SERVER};
use crate::devtunnel::js::utf16_len;
use crate::forge_queue::to_queue_process_id;
use crate::llm_tools::conversations::parse_remote_key;
use crate::ralph::json::Js;

const MAX_TITLE: usize = 80;
const PRIORITIES: [&str; 3] = ["high", "normal", "low"];

/// One new sandbox thread at a time per project, so two started at once see
/// each other's sandbox when checking the machine's load.
static PLACEMENT: KeyedLocks = KeyedLocks::new();

/// Which AI a new chat asks for.
struct Selection {
    provider: Js,
    model: Js,
    effort: Js,
    tier: Js,
}

/// Where a new chat runs.
enum Place {
    Local(Js),
    Remote { server: Js, workspace: Js },
}

/// `{ workspaceId | remote }` or `{ error }` for a requested workspace, as the
/// other tools that take one resolve it.
pub(in super::super) async fn resolve_workspace(
    args: &Js,
    ctx: &Js,
    host: &impl Host,
) -> ToolResult {
    Ok(match place(&args.prop("workspaceId"), ctx, host).await? {
        Ok(Place::Local(id)) => Js::obj(vec![("kind", Js::str("local")), ("workspaceId", id)]),
        Ok(Place::Remote { server, workspace }) => Js::obj(vec![
            ("kind", Js::str("remote")),
            ("serverId", server),
            ("workspaceId", workspace),
        ]),
        Err(message) => error_result(message),
    })
}

/// Omitted: the caller's workspace; a remote clone key: that remote; a
/// registered local id: local; otherwise a case-insensitive repo name (exact,
/// then `name@server`) over the directory.
async fn place(
    requested: &Js,
    ctx: &Js,
    host: &impl Host,
) -> Result<Result<Place, String>, super::ToolError> {
    let requested = super::super::or(Js::str(trimmed(requested)), ctx.prop("workspaceId"));
    if !requested.truthy() {
        return Ok(Err("No target workspace: provide `workspaceId` or invoke this tool from a \
                       workspace context."
            .into()));
    }
    let name = requested.js_string();
    if let Some((server, workspace)) = parse_remote_key(&name) {
        return Ok(Ok(Place::Remote { server: Js::Str(server), workspace: Js::Str(workspace) }));
    }
    if host.call("workspaces.registered", vec![requested.clone()]).await?.truthy() {
        return Ok(Ok(Place::Local(requested)));
    }
    let entries = host.call("directory.list", vec![]).await?.prop("entries");
    let entries = items(&entries);
    let lower = |entry: &Js, key: &str| entry.prop(key).js_string().to_lowercase();
    let wanted = name.to_lowercase();
    let mut matches: Vec<&Js> =
        entries.iter().filter(|entry| lower(entry, "name") == wanted).collect();
    if matches.is_empty() {
        let parts = wanted.rsplit_once('@').filter(|(name, at)| !name.is_empty() && !at.is_empty());
        if let Some((repo, server)) = parts {
            let named =
                |entry: &&Js| lower(entry, "name") == repo && lower(entry, "server") == server;
            matches = entries.iter().filter(named).collect();
        }
    }
    let found = match matches[..] {
        [found] => found,
        [] => {
            return Ok(Err(format!(
                "Unknown workspaceId: '{name}' is not a registered workspace ID or a known repo \
                 name. Call `list_workspaces` to find the right id."
            )));
        }
        _ => {
            return Ok(Err(format!(
                "Ambiguous workspace name '{name}' matches {} repos: {}. Retry with one of these \
                 ids, or use `name@server`.",
                matches.len(),
                candidates(&matches)
            )));
        }
    };
    let id = found.prop("id");
    let Some((server, workspace)) = parse_remote_key(&id.js_string()) else {
        return Ok(Ok(Place::Local(id)));
    };
    if !found.prop("online").truthy() {
        return Ok(Err(format!(
            "Remote server \"{}\" is offline, so '{}' cannot be reached. The chat was not started.",
            found.prop("server").js_string(),
            found.prop("name").js_string()
        )));
    }
    Ok(Ok(Place::Remote { server: Js::Str(server), workspace: Js::Str(workspace) }))
}

/// The ChatService.CreateChat (`task`) chat task body, shared by local and
/// remote chats. Setting `payload.provider` makes the enqueue path treat the
/// provider as explicit, so a concrete one suppresses Auto routing; explicit
/// Auto omits it and carries the routing marker.
pub(in super::super) fn task_spec(params: &Js) -> Js {
    let given = |key: &str| some(params.prop(key));
    let present = |entries: Vec<(&str, Js)>| {
        let entries: Vec<_> = entries.into_iter().filter(|(_, v)| *v != Js::Undef).collect();
        when(!entries.is_empty(), Js::obj(entries))
    };
    let auto = params.prop("autoProviderRouting").truthy();
    let context = present(vec![
        ("autoCompact", given("autoCompact")),
        ("autoProviderRouting", when(auto, Js::obj(vec![("requested", Js::Bool(true))]))),
        ("spawnedFromProcessId", given("spawnedFromProcessId")),
        ("messagingOrigin", given("messagingOrigin")),
    ]);
    Js::obj(vec![
        ("type", Js::str("chat")),
        ("priority", params.prop("priority")),
        ("workspaceId", params.prop("workspaceId")),
        ("displayName", given("title")),
        (
            "payload",
            Js::obj(vec![
                ("kind", Js::str("chat")),
                ("mode", params.prop("mode")),
                ("prompt", params.prop("content")),
                ("workspaceId", params.prop("workspaceId")),
                ("provider", given("provider")),
                ("customTitle", given("title")),
                ("model", given("model")),
                ("context", context),
            ]),
        ),
        (
            "config",
            present(vec![
                ("model", given("model")),
                ("reasoningEffort", given("reasoningEffort")),
                ("effortTier", given("effortTier")),
            ]),
        ),
    ])
}

/// The result of a started project thread; it reports back only when the
/// server watches it.
fn thread_started(thread: &Js, note: &str) -> Js {
    let mut note = note.to_owned();
    for warning in ["attachmentWarning", "skillSnapshotWarning"] {
        let warning = thread.prop(warning);
        if warning.truthy() {
            note = format!("{note} {}", warning.js_string());
        }
    }
    let id = thread.prop("id");
    let reports = thread.prop("report").truthy();
    if reports {
        note.push_str(" It reports back to this chat each time it finishes a run; do not poll it.");
    }
    Js::obj(vec![
        ("threadId", id.clone()),
        ("state", thread.prop("state")),
        ("note", Js::Str(note)),
        ("resultDelivery", when(reports, tracked_reply(id))),
    ])
}

impl<H: Host> Send<'_, H> {
    pub(super) async fn create(&self) -> ToolResult {
        let mut orchestrator = false;
        if self.known_chat() {
            orchestrator = match self.call("chats.isOrchestrator", vec![]).await {
                Ok(is) => is.truthy(),
                Err(_) => {
                    return Ok(not_started(
                        "Could not verify the invoking project chat; no thread was started.",
                    ));
                }
            };
        }
        let mut compact = Js::Undef;
        if orchestrator {
            compact = Js::obj(vec![
                ("enabled", Js::Bool(true)),
                ("thresholdTokens", self.call("chats.autoCompactTokens", vec![]).await?),
            ]);
        }
        let requested = self.arg("workspaceId");
        if orchestrator && requested != Js::Undef && requested != self.workspace {
            return Ok(not_started(
                "Project orchestrators cannot target another workspace for a new thread; omit \
                 workspaceId and use repos to select sandbox repositories.",
            ));
        }
        if orchestrator && is(&self.arg("mode"), "ralph") {
            return Ok(not_started(
                "Project orchestrator threads must run in a sandbox; mode ralph is only \
                 available in place.",
            ));
        }
        if has(self.args, "repos") || has(self.args, "server") {
            return self.sandbox(orchestrator, compact).await;
        }
        let mut choice = Selection {
            provider: self.provider.clone(),
            model: self.model.clone(),
            effort: Js::Undef,
            tier: self.effort_tier.clone(),
        };
        if !orchestrator {
            return self.create_chat(choice).await;
        }
        // A thread the orchestrator starts without naming a provider, model or
        // tier uses the project's default thread model (project settings).
        let unnamed = [&choice.provider, &choice.model, &choice.tier]
            .iter()
            .all(|value| **value == Js::Undef);
        if unnamed && can(self.ctx, "threadModel") {
            let default = self.call("projects.threadModel", vec![self.workspace.clone()]).await?;
            if default.truthy() {
                let auto = default.prop("autoProviderRouting").truthy();
                choice.provider = if auto { Js::str("auto") } else { default.prop("provider") };
                choice.tier = default.prop("effortTier");
                if !choice.tier.truthy() {
                    choice.model = default.prop("model");
                    choice.effort = default.prop("reasoningEffort");
                }
            }
        }
        if !can(self.ctx, "threads") {
            return Ok(not_started(
                "Project sandbox threads are unavailable; no thread was started.",
            ));
        }
        let request = self.thread_request(&choice, true, compact);
        let start = async {
            if let Some(busy) = self.host_busy(true).await? {
                return Ok(busy);
            }
            Ok(match self.call("threads.start", vec![request]).await {
                Ok(thread) if thread.truthy() => thread_started(
                    &thread,
                    "Started as a project thread in its own sandbox. Its chat starts once the \
                     sandbox is ready; `project_threads` reports its chat and state.",
                ),
                Ok(_) => not_started(
                    "Could not start the project sandbox thread; no thread was started.",
                ),
                Err(err) => error_result(format!(
                    "Could not start the project thread: {}. Tell the user and ask before \
                     starting it on another machine or in place.",
                    err.message
                )),
            })
        };
        PLACEMENT.hold(&self.workspace.js_string(), start).await
    }

    /// What `threads.start` takes.
    fn thread_request(&self, choice: &Selection, require_sandbox: bool, compact: Js) -> Js {
        let auto = is(&choice.provider, "auto");
        let mode = if is(&self.arg("mode"), "ask") { "ask" } else { "autopilot" };
        let title = self.arg("title");
        Js::obj(vec![
            ("projectId", self.workspace.clone()),
            ("parentProcessId", self.parent.clone()),
            ("requireSandbox", when(require_sandbox, Js::Bool(true))),
            ("content", Js::str(self.content.as_str())),
            ("autoCompact", compact),
            ("mode", Js::str(mode)),
            ("provider", when(!auto, choice.provider.clone())),
            ("model", some(choice.model.clone())),
            ("reasoningEffort", some(choice.effort.clone())),
            ("effortTier", when(!choice.model.truthy(), some(choice.tier.clone()))),
            ("title", some(Js::str(trimmed(&title)))),
            ("imageIds", self.images.clone()),
        ])
    }

    /// `repos` and/or `server`: a project thread in a fresh sandbox.
    async fn sandbox(&self, orchestrator: bool, compact: Js) -> ToolResult {
        let requested = self.arg("workspaceId");
        if requested != Js::Undef && !(orchestrator && requested == self.workspace) {
            return Ok(error_result(
                "Pass either repos/server (a fresh sandbox) or workspaceId (an existing folder), \
                 not both.",
            ));
        }
        if is(&self.arg("mode"), "ralph") {
            return Ok(error_result("Ralph runs in place only; omit repos and server."));
        }
        let repos = self.arg("repos");
        let has_url = |repo: &Js| !trimmed(&repo.prop("url")).is_empty();
        if repos != Js::Undef && (items(&repos).is_empty() || !items(&repos).iter().all(has_url)) {
            return Ok(error_result(
                "repos must be a non-empty list of { url, baseRef?, readOnly? } with GitHub or \
                 Azure DevOps URLs.",
            ));
        }
        let server = self.arg("server");
        if server != Js::Undef && trimmed(&server).is_empty() {
            return Ok(error_result(
                "server must be `local` or a server id from list_remote_servers.",
            ));
        }
        let project_only =
            || Ok(error_result("Sandbox threads start only from chats in a project."));
        if !can(self.ctx, "threads") || !self.known_chat() {
            return project_only();
        }
        let choice = Selection {
            provider: self.provider.clone(),
            model: self.model.clone(),
            effort: Js::Undef,
            tier: self.effort_tier.clone(),
        };
        let repo = |repo: &Js| {
            Js::obj(vec![
                ("url", Js::str(trimmed(&repo.prop("url")))),
                ("baseRef", some(Js::str(trimmed(&repo.prop("baseRef"))))),
                ("readOnly", when(repo.prop("readOnly") == Js::Bool(true), Js::Bool(true))),
            ])
        };
        let request = self.thread_request(&choice, orchestrator, compact).spread(vec![
            ("repos", when(repos != Js::Undef, Js::Arr(items(&repos).iter().map(repo).collect()))),
            ("serverId", some(Js::str(trimmed(&server)))),
        ]);
        let start = async {
            // An explicit server is the caller's choice; only default
            // placement checks the machine's load.
            if server == Js::Undef {
                if let Some(busy) = self.host_busy(orchestrator).await? {
                    return Ok(busy);
                }
            }
            match self.call("threads.start", vec![request]).await {
                Ok(thread) if thread.truthy() => Ok(thread_started(
                    &thread,
                    "Started in its own sandbox. Its chat starts once the sandbox is ready; \
                     `project_threads` reports its chat and state.",
                )),
                Ok(_) => project_only(),
                Err(err) => {
                    Ok(error_result(format!("Could not start the sandbox thread: {}", err.message)))
                }
            }
        };
        PLACEMENT.hold(&self.workspace.js_string(), start).await
    }

    /// A new sandbox thread placed by default (the project's "Run chats on",
    /// else this machine for an orchestrator) is not started while that
    /// machine is busy; the refusal names the machines with room. `None` to go
    /// ahead, also when the load is unknown: the check never blocks on missing
    /// data.
    async fn host_busy(&self, orchestrator: bool) -> Result<Option<Js>, super::ToolError> {
        let mut target = when(orchestrator, Js::str(LOCAL_SERVER));
        if can(self.ctx, "runOn") {
            let chosen = self.call("projects.runOn", vec![self.workspace.clone()]).await?;
            target = first_set(vec![chosen, target]);
        }
        if !target.truthy() || !can(self.ctx, "servers") {
            return Ok(None);
        }
        let rows = self.call("servers.list", vec![]).await.unwrap_or(Js::Undef);
        let rows = items(&rows);
        let machine = |row: &Js| row.prop("sandboxes").prop("machine");
        let Some(row) = rows.iter().find(|row| row.prop("id") == target) else { return Ok(None) };
        let busy = machine(row).prop("busy");
        if !busy.truthy() {
            return Ok(None);
        }
        let has_room = |row: &&Js| {
            let machine = machine(row);
            row.prop("id") != target
                && is(&row.prop("connection"), "online")
                && is(&row.prop("sandboxes").prop("state"), "ok")
                && machine.truthy()
                && !machine.prop("busy").truthy()
        };
        let describe = |row: &Js| {
            let machine = machine(row);
            let text = |value: Js| value.js_string();
            let free = match machine.prop("memGb").prop("available") {
                Js::Undef => String::new(),
                free => format!(", {} GB memory free", text(free)),
            };
            format!(
                "{} (`server: \"{}\"`, {} CPUs{free}, {}/{} busy)",
                text(row.prop("name")),
                text(row.prop("id")),
                text(machine.prop("cpus")),
                text(machine.prop("busySandboxes")),
                text(machine.prop("maxBusy"))
            )
        };
        let room: Vec<String> = rows.iter().filter(has_room).map(describe).collect();
        let room = if room.is_empty() {
            "No other machine has room now.".to_owned()
        } else {
            format!("Machines with room: {}.", room.join("; "))
        };
        let name = row.prop("name").js_string();
        Ok(Some(not_started(format!(
            "No thread was started: {name}, where this project's threads run, is busy: {}. {room} \
             Tell the user in one line and offer: start it once a thread there reports back, or \
             on a machine with room (pass its `server`). If the user wants it on {name} now \
             anyway, pass `server: \"{}\"`.",
            busy.js_string(),
            target.js_string()
        ))))
    }

    /// A chat in place, here or on another server.
    async fn create_chat(&self, mut choice: Selection) -> ToolResult {
        let title = self.arg("title");
        if title != Js::Undef && trimmed(&title).is_empty() {
            return Ok(error_result("Invalid title: must be a non-empty string when provided."));
        }
        let title = when(title != Js::Undef, Js::str(trimmed(&title)));
        if utf16_len(trimmed(&title)) > MAX_TITLE {
            return Ok(error_result("Invalid title: exceeds 80 characters."));
        }
        let place = match place(&self.arg("workspaceId"), self.ctx, self.host).await? {
            Ok(place) => place,
            Err(message) => return Ok(error_result(message)),
        };
        if let Place::Local(workspace) = &place {
            let refusal =
                cross_project_refusal(workspace, &Js::Undef, &Js::Undef, self.ctx, self.host).await;
            if let Some(refusal) = refusal {
                return Ok(error_result(refusal));
            }
        }
        let priority = first_set(vec![self.arg("priority"), Js::str("normal")]);
        if !one_of(&priority, &PRIORITIES) {
            return Ok(error_result(format!(
                "Invalid priority: '{}'. Valid priorities: {}.",
                priority.js_string(),
                PRIORITIES.join(", ")
            )));
        }
        // An explicit model wins over any tier; new chats default to medium.
        choice.tier = when(!choice.model.truthy(), first_set(vec![choice.tier, Js::str("medium")]));
        let mode = first_set(vec![self.arg("mode"), Js::str("ask")]);
        let spec = Js::obj(vec![
            ("mode", mode),
            ("content", Js::str(self.content.as_str())),
            ("priority", priority),
            ("title", title),
        ]);
        match place {
            Place::Local(workspace) => self.create_here(spec, workspace, choice).await,
            Place::Remote { server, workspace } => {
                self.create_remote(spec, server, workspace, choice).await
            }
        }
    }

    /// The durable id of an interview, whose admission must not repeat.
    fn grill_id(&self) -> Js {
        when(is(&self.arg("entryPoint"), "grill"), Js::Str(self.admission_id()))
    }

    async fn parent_provider(&self) -> Result<(Js, Js), super::ToolError> {
        if !self.parent.truthy() {
            return Ok((Js::Undef, Js::Undef));
        }
        let parent = self.call("chats.get", vec![self.parent.clone()]).await?;
        let effort = parent.prop("reasoningEffort");
        Ok((concrete_provider(parent.prop("provider")), when(matches!(effort, Js::Str(_)), effort)))
    }

    async fn create_here(&self, spec: Js, workspace: Js, choice: Selection) -> ToolResult {
        let server = self.ctx.prop("serverIdentity");
        if !server.truthy() {
            return Ok(error_result(
                "Chat link unavailable: owning server identity is required. The chat was not \
                 started.",
            ));
        }
        // An explicit provider selects that provider's defaults instead of
        // inheriting the calling chat's. A disabled Auto inherits; routing,
        // quota and dispatch errors are never read as a fallback.
        let (parent_provider, parent_effort) = self.parent_provider().await?;
        let explicit = choice.provider.truthy();
        let auto_requested = is(&choice.provider, "auto");
        let auto =
            auto_requested && self.call("providers.autoRouting", vec![]).await? == Js::Bool(true);
        let named = when(!auto_requested, some(choice.provider));
        let provider = when(!auto, first_set(vec![named.clone(), parent_provider]));
        let inherits = !(auto || named.truthy() || choice.tier.truthy());
        let effort = first_set(vec![choice.effort, when(inherits, parent_effort)]);
        if !provider.truthy() && !auto {
            return Ok(error_result(
                "Cannot determine a provider for the new conversation: no parent chat context \
                 was available to inherit from. Supply a concrete `provider` or enable Auto \
                 routing.",
            ));
        }
        if provider.truthy() && explicit && can(self.ctx, "validateProvider") {
            if let Err(err) = self.call("providers.validate", vec![provider.clone()]).await {
                return Ok(error_result(format!(
                    "Provider '{}' is not available for send_to_conversation: {}",
                    provider.js_string(),
                    err.message
                )));
            }
        }
        // An inherited provider is checked only against a tier.
        if provider.truthy() && (explicit || choice.tier.truthy()) {
            if let Some(message) = self.incompatible(&provider, &choice.model, &choice.tier).await?
            {
                return Ok(error_result(message));
            }
        }

        let ralph = is(&spec.prop("mode"), "ralph");
        let origin = if ralph || can(self.ctx, "trackJobs") {
            self.messaging_origin().await?
        } else {
            Js::Undef
        };
        let resolved = Selection { provider, model: choice.model, effort, tier: choice.tier };
        if ralph {
            return Ok(self.launch_ralph(spec, server, workspace, resolved, auto, origin).await);
        }
        let task = task_spec(&spec.spread(vec![
            ("workspaceId", workspace.clone()),
            ("provider", resolved.provider),
            ("autoProviderRouting", Js::Bool(auto)),
            ("model", resolved.model),
            ("reasoningEffort", resolved.effort),
            ("effortTier", resolved.tier),
            // Lets the chat list nest the new chat under the calling one.
            ("spawnedFromProcessId", self.parent.clone()),
            ("messagingOrigin", origin.clone()),
        ]));
        let started = self.call("chats.start", vec![task, self.grill_id()]).await?;
        if has(&started, "error") {
            return Ok(started);
        }
        let process = Js::Str(to_queue_process_id(&started.prop("taskId").js_string()));
        if origin.truthy() {
            let job = Js::obj(vec![
                ("processId", process.clone()),
                ("workspaceId", workspace.clone()),
                ("origin", origin),
            ]);
            self.call("jobs.track", vec![job]).await?;
        }
        let link = chat_link(&server, &workspace, &process)?;
        Ok(Js::obj(vec![("processId", process), ("openLink", link)]))
    }

    /// Launch a Ralph session with the chat's text as its goal.
    async fn launch_ralph(
        &self,
        spec: Js,
        server: Js,
        workspace: Js,
        choice: Selection,
        auto: bool,
        origin: Js,
    ) -> Js {
        if !can(self.ctx, "ralph") {
            return error_result(
                "Launching a Ralph session is not available in this context (no Ralph launch \
                 capability was wired).",
            );
        }
        let failed =
            |reason: String| error_result(format!("Failed to launch Ralph session: {reason}"));
        let selection = Js::obj(vec![
            ("provider", some(choice.provider)),
            ("autoProviderRouting", when(auto, Js::Bool(true))),
            (
                "config",
                Js::obj(vec![
                    ("model", some(choice.model)),
                    ("reasoningEffort", some(choice.effort)),
                    ("effortTier", some(choice.tier)),
                ]),
            ),
        ]);
        let request = Js::obj(vec![
            ("goalSpec", Js::str(trimmed(&spec.prop("content")))),
            ("entryPoint", some(self.arg("entryPoint"))),
            ("requestId", self.grill_id()),
            ("workspaceId", workspace.clone()),
            ("aiSelection", selection),
            ("title", spec.prop("title")),
            ("spawnedFromProcessId", some(self.parent.clone())),
            ("messagingOrigin", origin),
        ]);
        let launched = match self.call("ralph.launch", vec![request]).await {
            Ok(launched) => launched,
            Err(err) => return failed(err.message),
        };
        if !launched.prop("ok").truthy() {
            return failed(launched.prop("error").js_string());
        }
        let process = launched.prop("processId");
        let link = match chat_link(&server, &workspace, &process) {
            Ok(link) => link,
            Err(err) => return failed(err.message),
        };
        let grilling = is(&self.arg("entryPoint"), "grill");
        Js::obj(vec![
            ("processId", process),
            ("sessionId", launched.prop("sessionId")),
            ("phase", when(grilling, Js::str("grilling"))),
            ("owner", when(grilling, Js::obj(vec![("workspaceId", workspace)]))),
            ("openLink", link),
        ])
    }

    /// Start the chat through the other server's own queue (or Ralph launch).
    /// Explicit choices travel; an unavailable Auto takes the calling chat's
    /// provider once that server confirms it. The spawn link stays local.
    async fn create_remote(
        &self,
        spec: Js,
        server: Js,
        workspace: Js,
        mut choice: Selection,
    ) -> ToolResult {
        let title = first_set(vec![spec.prop("title"), Js::str("Remote delegated work")]);
        let origin = self.result_origin(title).await?;
        if is(&choice.provider, "auto") {
            match self.remote_auto(&server, &choice.model).await {
                Ok(Ok(provider)) => choice.provider = provider,
                Ok(Err(message)) => return Ok(error_result(message)),
                Err(err) => return Ok(err.into_result()),
            }
        }
        let auto = is(&choice.provider, "auto");
        let provider = when(!auto, some(choice.provider));
        let ralph = is(&spec.prop("mode"), "ralph");
        let body = if ralph {
            Js::obj(vec![
                ("goalSpec", Js::str(trimmed(&spec.prop("content")))),
                ("entryPoint", some(self.arg("entryPoint"))),
                ("requestId", self.grill_id()),
                ("workspaceId", workspace.clone()),
                ("autoProviderRouting", when(auto, Js::Bool(true))),
                ("provider", provider),
                (
                    "config",
                    Js::obj(vec![("model", some(choice.model)), ("effortTier", some(choice.tier))]),
                ),
                ("title", spec.prop("title")),
            ])
        } else {
            task_spec(&spec.spread(vec![
                ("workspaceId", workspace.clone()),
                ("provider", provider),
                ("autoProviderRouting", Js::Bool(auto)),
                ("model", choice.model),
                ("effortTier", choice.tier),
            ]))
        };
        let request = Js::obj(vec![
            ("serverId", server.clone()),
            ("kind", Js::str(if ralph { "ralph" } else { "queue" })),
            ("body", body),
            ("resultOrigin", origin),
        ]);
        let started = match self.call("directory.startChat", vec![request]).await {
            Ok(started) => started,
            Err(err) => return Ok(err.into_result()),
        };
        if let Some(failure) = failure(&started) {
            return Ok(Js::obj(vec![
                ("error", failure.prop("message")),
                ("dispatchState", failure.prop("dispatchState")),
            ]));
        }
        let process = started.prop("processId");
        let link = match chat_link(&started.prop("serverIdentity"), &workspace, &process) {
            Ok(link) => link,
            Err(err) => return Ok(err.into_result()),
        };
        let reply = first_set(vec![
            started.prop("resultDelivery"),
            untracked_reply(Js::str(
                "The remote job was started, but automatic result return to the originating \
                 conversation (including WhatsApp/Teams) is unavailable. Use openLink to inspect \
                 its outcome; do not launch a duplicate job.",
            )),
        ]);
        let grilling = is(&self.arg("entryPoint"), "grill");
        let owner = Js::obj(vec![("workspaceId", workspace), ("serverId", server)]);
        Ok(Js::obj(vec![
            ("processId", process),
            ("openLink", link),
            ("resultDelivery", reply),
            ("sessionId", some(started.prop("sessionId"))),
            ("phase", when(grilling, Js::str("grilling"))),
            ("owner", when(grilling, owner)),
        ]))
    }

    /// The provider an explicit Auto means on `server`: `auto` where it can
    /// route, else the calling chat's provider, checked against that server
    /// and never against local services or tiers.
    async fn remote_auto(
        &self,
        server: &Js,
        model: &Js,
    ) -> Result<Result<Js, String>, super::ToolError> {
        if can(self.ctx, "remoteAuto")
            && self.call("servers.autoRouting", vec![server.clone()]).await?.truthy()
        {
            return Ok(Ok(Js::str("auto")));
        }
        let (provider, _) = self.parent_provider().await?;
        if !provider.truthy() {
            return Ok(Err("Cannot determine a provider for the new conversation: Auto is \
                           unavailable and no concrete parent provider is available."
                .into()));
        }
        if !can(self.ctx, "remoteValidate") {
            return Ok(Err(
                "Remote provider validation is unavailable; the chat was not started.".into()
            ));
        }
        self.call("servers.validateProvider", vec![server.clone(), provider.clone()]).await?;
        Ok(match self.incompatible(&provider, model, &Js::Undef).await? {
            Some(message) => Err(message),
            None => Ok(provider),
        })
    }
}
