//! Links to other CoC servers when no Node server runs (`without_node`): the
//! event channel and the remote servers open at the start, the channel dials
//! the registered servers, and what they send is handled here. For `node`
//! these are coc's `peers/peer-links.ts`, `peers/thread-messages.ts`,
//! `peers/project-messages.ts`, `peers/thread-runs.ts` (`registerThreadRuns`)
//! and `peers/sandbox-changes.ts` (`registerSandboxChanges`): change both.
//!
//! [`PeerLinks`] hands each received event to the Node server with the
//! `peer-event` query; without Node that query comes here ([`OwnPeers::event`]).
//! A handler's error leaves the event queued on its sender, which sends it
//! again; a refusal is an answer, so it is not sent again. Each handler is safe
//! to run twice for one event: what it posts carries an id made from the
//! event's, and is skipped when it is there.
//!
//! `rpc.call`, `thread.start` and `thread.move` never come here:
//! [`PeerLinks`] answers them itself.

use std::collections::HashSet;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use coc_native_core::dreams::now_millis;
use coc_native_core::peer_channel::{routing, Peer};
use coc_native_core::processes::waiting_message::{Kind, Note};
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file::read as read_project;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::get_process_head_json;
use serde_json::{json, Value};

use crate::chat_delivery::{ChatDelivery, Joining, Message};
use crate::own_changes::OwnChanges;
use crate::peer_links::PeerLinks;
use crate::project_replies::{jobs, ledgers, record_result, register_message};
use crate::rpc;
use crate::services::sandbox_reads::sandbox_record;
use crate::services::sandbox_service::blocking;
use crate::stores::Stores;

pub const THREAD_MESSAGE: &str = "thread.message";
pub const PROJECT_MESSAGE_CHECK: &str = "project.message.check";
pub const PROJECT_MESSAGE: &str = "project.message";
pub const PROJECT_MESSAGE_RESULT: &str = "project.message.result";
pub const THREAD_RUN: &str = "thread.run";
pub const SANDBOXES_CHANGED: &str = "sandboxes.changed";

/// How often the dialed peers follow the registered servers
/// (`PEER_LINKS_RECONCILE_MS`).
const RECONCILE: Duration = Duration::from_secs(15);
/// How long a reply is queued again for a server that stays away.
const RESULT_KEPT_MS: f64 = 7.0 * 24.0 * 60.0 * 60.0 * 1000.0;
const REASON_MAX: usize = 2_000;
const NO_PROJECT_CHAT: &str = "The project has no project chat that can take messages.";

/// What a handler answers: the result's JSON, or why it failed.
type Handled = Result<Option<Value>, String>;

pub struct OwnPeers {
    stores: Stores,
    data_dir: String,
    identity: String,
    changes: Arc<OwnChanges>,
    /// The event types without a handler, each logged once.
    unknown: Mutex<HashSet<String>>,
}

fn text(value: &Value, key: &str) -> Option<String> {
    value[key].as_str().filter(|text| !text.is_empty()).map(str::to_owned)
}

fn cut(text: &str) -> String {
    text.chars().take(REASON_MAX).collect()
}

/// `parsePeerJson`: JSON, or the text itself.
fn parse_payload(json: &str) -> Value {
    match json {
        "" => Value::Null,
        json => serde_json::from_str(json).unwrap_or_else(|_| Value::String(json.to_owned())),
    }
}

fn failed_result(terminal: String, summary: &str, reason: &str) -> Value {
    json!({
        "terminalEventId": terminal, "outcome": "failed", "summary": summary,
        "reason": cut(reason), "links": [],
    })
}

impl OwnPeers {
    /// `None` when this process does not keep the event channel.
    pub fn new(
        stores: &Stores,
        data_dir: &str,
        identity: &str,
        changes: Arc<OwnChanges>,
    ) -> Option<Self> {
        stores.peer_channel.as_ref()?;
        Some(Self {
            changes,
            stores: stores.clone(),
            data_dir: data_dir.to_owned(),
            identity: identity.to_owned(),
            unknown: Mutex::default(),
        })
    }

    fn links(&self) -> &PeerLinks {
        self.stores.peer_channel.as_ref().expect("made only with the event channel")
    }

    /// Open the channel, and the remote servers once the chat database is.
    pub async fn open(&self) -> Result<(), String> {
        let (links, identity) = (self.links().clone(), self.identity.clone());
        let folder = self.data_dir.clone();
        tokio::task::spawn_blocking(move || links.open(&identity, &folder))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| format!("cannot open the event channel: {error}"))?;
        if let Some(servers) = &self.stores.remote_servers {
            servers
                .open_here()
                .await
                .map_err(|error| format!("cannot open the remote servers: {error}"))?;
        }
        Ok(())
    }

    /// Dial the registered servers now and every 15 s (`startPeerLinks`).
    pub fn start(&self) {
        let Some(servers) = self.stores.remote_servers.clone() else { return };
        let (links, own) = (self.links().clone(), self.identity.clone());
        tokio::spawn(async move {
            let mut last = None;
            let mut every = tokio::time::interval(RECONCILE);
            loop {
                every.tick().await;
                // Also starts the probes that find new identities.
                let listed = Js::Arr(servers.list());
                let op = Js::obj(vec![
                    ("op", Js::str("dialable")),
                    ("servers", listed),
                    ("self", Js::str(&own)),
                ]);
                let Ok(Js::Arr(dialable)) = routing::run(&op) else { continue };
                let peers: Vec<(String, String)> = dialable
                    .iter()
                    .map(|peer| (peer.prop("identity").js_string(), peer.prop("url").js_string()))
                    .collect();
                if last.as_ref() == Some(&peers) {
                    continue;
                }
                let set = peers
                    .iter()
                    .map(|(identity, url)| Peer { identity: identity.clone(), url: url.clone() });
                match links.set_peers(set.collect()) {
                    Ok(()) => last = Some(peers),
                    Err(error) => eprintln!("[coc-server] cannot dial the other servers: {error}"),
                }
            }
        });
    }

    /// The `peer-event` query: `{ result }` with the handler's JSON, or `{ failed }`.
    pub async fn event(&self, body: &Value) -> Value {
        let sender = body["sender"].as_str().unwrap_or_default();
        let event = &body["event"];
        let (id, kind) =
            (event["id"].as_str().unwrap_or_default(), event["type"].as_str().unwrap_or_default());
        let payload = parse_payload(event["payloadJson"].as_str().unwrap_or_default());
        let handled = match kind {
            THREAD_MESSAGE => self.thread_message(sender, id, &payload).await,
            PROJECT_MESSAGE_CHECK => self.project_message_check(&payload).await.map(Some),
            PROJECT_MESSAGE => self.project_message(sender, id, &payload).await.map(Some),
            PROJECT_MESSAGE_RESULT => self.project_message_result(sender, &payload).await.map(Some),
            THREAD_RUN => self.thread_run(sender, &payload).await.map(|()| None),
            SANDBOXES_CHANGED => Ok(self.sandboxes_changed(sender)),
            "thread.start" | "thread.move" | "thread.move.parcel" => {
                Err("this server does not keep the threads in sandboxes".into())
            }
            other => {
                // Acked as handled, so a newer sender never blocks this server.
                let news = self
                    .unknown
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .insert(other.to_owned());
                if news {
                    eprintln!("[coc-server] no handler for the peer event {other} from {sender}; dropping it");
                }
                Ok(None)
            }
        };
        match handled {
            Ok(result) => json!({ "result": result.map(|result| result.to_string()) }),
            Err(why) => json!({ "failed": why }),
        }
    }

    // ── thread.message ───────────────────────────────────────────────────

    async fn thread_message(&self, from: &str, event: &str, payload: &Value) -> Handled {
        let (project, sandbox) = (text(payload, "project"), text(payload, "sandboxId"));
        let target = payload["target"].as_str();
        let thread = match (&project, &sandbox) {
            (Some(project), Some(sandbox)) => self.thread_on_peer(project, sandbox, from).await?,
            _ => None,
        };
        let chat = target.filter(|target| *target != "project");
        let local = match chat {
            Some(chat) => self.local_chat(chat).await?,
            None => None,
        };
        let sibling = match (chat, &thread, &local, &project) {
            (Some(chat), Some(_), None, Some(project)) => self.remote_thread(project, chat).await?,
            _ => None,
        };
        let project_chat = match (&thread, target, &project) {
            (Some(_), Some("project"), Some(project)) => self.orchestrator(project).await?,
            _ => None,
        };
        let peer = sibling
            .as_ref()
            .and_then(|sibling| self.peer_identity(&sibling.prop("serverId").js_string()));
        let some = |value: Option<Js>| value.unwrap_or(Js::Undef);
        let route = routing::run(&Js::obj(vec![
            ("op", Js::str("threadMessage")),
            ("payload", Js::from_value(payload)),
            ("from", Js::str(from)),
            ("thread", some(thread)),
            ("local", some(local)),
            ("sibling", some(sibling)),
            ("projectChat", some(project_chat.map(Js::Str))),
            ("peer", some(peer.map(Js::Str))),
        ]))?;
        if route.prop("refused").truthy() {
            return Ok(Some(
                json!({ "status": "refused", "reason": route.prop("refused").js_string() }),
            ));
        }
        let content = payload["content"].as_str().unwrap_or_default();
        let relay_from = route.prop("relayFrom");
        if let Js::Str(chat) = route.prop("post") {
            let request = format!("peer:{from}:{event}");
            let delivery = self.post(&chat, content, relay_from, &request).await?;
            let mut done = json!({ "status": "delivered", "chatId": chat });
            if let Some(delivery) = delivery {
                done["delivery"] = json!(delivery);
            }
            return Ok(Some(done));
        }
        let forward_to = route.prop("forward").js_string();
        let mut sender = json!({ "chatId": relay_from.prop("chatId").js_string() });
        if let Js::Str(title) = relay_from.prop("title") {
            if !title.is_empty() {
                sender["title"] = json!(title);
            }
        }
        let forward = json!({ "target": forward_to, "content": content, "from": sender });
        let id = format!("{event}:forward");
        let peer = route.prop("peer").js_string();
        self.links().send(&peer, THREAD_MESSAGE, &forward.to_string(), None, Some(&id))?;
        Ok(Some(json!({ "status": "forwarded", "chatId": forward_to })))
    }

    async fn project_links(&self, project: &str) -> Result<Vec<Js>, String> {
        match &self.stores.thread_starts {
            Some(starts) => starts.reports().links(project).await,
            None => Ok(Vec::new()),
        }
    }

    fn peer_identity(&self, server: &str) -> Option<String> {
        let servers = self.stores.remote_servers.as_ref()?.list();
        let server = servers.into_iter().find(|row| row.prop("id") == Js::str(server))?;
        Some(server.prop("serverIdentity").js_string()).filter(|identity| !identity.is_empty())
    }

    /// The project's thread in `sandbox`, hosted by the server `peer`.
    async fn thread_on_peer(
        &self,
        project: &str,
        sandbox: &str,
        peer: &str,
    ) -> Result<Option<Js>, String> {
        let links = self.project_links(project).await?;
        let link = links.into_iter().find(|link| {
            link.prop("sandboxId") == Js::str(sandbox) && link.prop("serverId") != Js::str("local")
        });
        let Some(link) = link else { return Ok(None) };
        if self.peer_identity(&link.prop("serverId").js_string()).as_deref() != Some(peer) {
            return Ok(None);
        }
        let mut thread = vec![
            ("id", link.prop("id")),
            ("serverId", link.prop("serverId")),
            ("workspaceId", link.prop("workspaceId")),
        ];
        if link.prop("processId").truthy() {
            thread.push(("processId", link.prop("processId")));
        }
        thread.push(("title", link.prop("title")));
        Ok(Some(Js::obj(thread)))
    }

    /// A thread of the project on another server, by its chat there.
    async fn remote_thread(&self, project: &str, chat: &str) -> Result<Option<Js>, String> {
        let links = self.project_links(project).await?;
        let link = links.into_iter().find(|link| {
            link.prop("processId") == Js::str(chat) && link.prop("serverId") != Js::str("local")
        });
        Ok(link.filter(|link| link.prop("workspaceId").truthy()).map(|link| {
            Js::obj(vec![
                ("serverId", link.prop("serverId")),
                ("workspaceId", link.prop("workspaceId")),
                ("processId", link.prop("processId")),
            ])
        }))
    }

    /// A chat here: its project when it is a project's chat or one of its own
    /// sandboxes', or the server a sandbox hosting it was made for.
    async fn local_chat(&self, chat: &str) -> Result<Option<Js>, String> {
        let chat = chat.to_owned();
        self.read(move |database| {
            let head =
                get_process_head_json(database, &chat, true).map_err(|error| error.to_string())?;
            let Some(head) = head.as_deref().and_then(Js::parse) else { return Ok(None) };
            let workspace = head.prop("metadata").prop("workspaceId");
            let workspace = match workspace {
                Js::Str(workspace) if !workspace.is_empty() => workspace,
                _ => return Ok(Some(Js::obj(vec![]))),
            };
            if is_group_id(&workspace) {
                return Ok(Some(Js::obj(vec![("projectId", Js::Str(workspace))])));
            }
            let Some(sandbox) = workspace.strip_prefix("sandbox-") else {
                return Ok(Some(Js::obj(vec![])));
            };
            let record = sandbox_record(database, sandbox).unwrap_or(Js::Undef);
            let origin = record.prop("origin");
            Ok(Some(match (origin.truthy(), record.prop("local").truthy()) {
                (false, _) => Js::obj(vec![]),
                (true, true) => Js::obj(vec![("projectId", origin.prop("project"))]),
                (true, false) => Js::obj(vec![("hostedFor", origin.prop("server"))]),
            }))
        })
        .await
    }

    /// The project's chat as its file names it.
    async fn orchestrator(&self, project: &str) -> Result<Option<String>, String> {
        if !is_group_id(project) {
            return Ok(None);
        }
        let (data_dir, project) = (self.data_dir.clone(), project.to_owned());
        let read =
            blocking(move || Ok(read_project(&data_dir, &project, false).unwrap_or(Js::Undef)));
        let chat = read.await?.prop("orchestratorProcessId");
        Ok(match chat {
            Js::Str(chat) if !chat.is_empty() => Some(chat),
            _ => None,
        })
    }

    async fn read<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Database) -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let chats = self.stores.chats.clone().ok_or("the chat database is not open")?;
        let done = chats.transaction(move |database| Ok(work(database))).await?;
        done
    }

    fn delivery(&self) -> Result<&ChatDelivery, String> {
        let needs = "this CoC server runs without Node, so messages from other servers need COC_STORE_OWNER_CHAT_DELIVERY=server";
        self.stores.chat_delivery.as_ref().ok_or_else(|| needs.to_owned())
    }

    /// Give a chat a message from another server, once per `request`
    /// (`createSendMessageCapability` with `deliveryMode: 'steer'`): it joins
    /// the running turn if that takes it, else it waits for a turn of its own.
    async fn post(
        &self,
        chat: &str,
        content: &str,
        from: Js,
        request: &str,
    ) -> Result<Option<&'static str>, String> {
        let delivery = self.delivery()?;
        if delivery.knows(chat, request).await? {
            return Ok(None);
        }
        let node = self.links().node().ok_or("the event channel is not connected yet")?;
        let read = {
            let chat = chat.to_owned();
            self.read(move |database| {
                let head = get_process_head_json(database, &chat, true)
                    .map_err(|error| error.to_string())?;
                Ok(head.as_deref().and_then(Js::parse))
            })
        };
        let head = read.await?.ok_or_else(|| format!("Process '{chat}' not found."))?;
        let workspace = head.prop("metadata").prop("workspaceId").js_string();
        // A sandbox that was put aside comes back, or nothing is sent.
        let prepared =
            rpc::query_and_wait(&node, "message-prepare", &json!({ "workspaceId": workspace }))
                .await;
        let prepared = prepared.map_err(|error| error.to_string())?;
        if let Some(refused) = text(&prepared, "refused") {
            return Err(refused);
        }
        if !workspace.is_empty() {
            let joining = Joining {
                chat,
                workspace: &workspace,
                receipt: request,
                text: content,
                from: from.clone(),
            };
            if delivery.join(&node, &joining).await? {
                return Ok(Some("steered"));
            }
        }
        let note = Note {
            receipt: request,
            text: content,
            model: None,
            source: from,
            kind: Kind::Chat { mode: None, effort: None },
        };
        delivery.accept(&node, &Message { chat, note, name: None }).await??;
        Ok(Some("queued"))
    }

    // ── project.message* ─────────────────────────────────────────────────

    /// The chat of a project here that can take a message
    /// (`createProjectOrchestratorLookup` for `project-message`).
    async fn project_chat(&self, project: &str) -> Result<Option<String>, String> {
        let Some(chat) = self.orchestrator(project).await? else { return Ok(None) };
        let project = project.to_owned();
        self.read(move |database| {
            let head =
                get_process_head_json(database, &chat, true).map_err(|error| error.to_string())?;
            let Some(head) = head.as_deref().and_then(Js::parse) else { return Ok(None) };
            let takes = head.prop("metadata").prop("workspaceId") == Js::str(&project)
                && head.prop("type") == Js::str("chat")
                && !head.prop("archived").truthy();
            Ok(takes.then_some(chat))
        })
        .await
    }

    async fn project_message_check(&self, payload: &Value) -> Result<Value, String> {
        let chat = match payload["project"].as_str() {
            Some(project) => self.project_chat(project).await?,
            None => None,
        };
        Ok(match chat {
            Some(chat) => json!({ "chatId": chat }),
            None => json!({ "refused": NO_PROJECT_CHAT }),
        })
    }

    fn send_result(&self, to: &str, payload: &Value) -> Result<(), String> {
        let id = format!("{}:result", payload["jobId"].as_str().unwrap_or_default());
        self.links()
            .send(to, PROJECT_MESSAGE_RESULT, &payload.to_string(), None, Some(&id))
            .map(drop)
    }

    async fn project_message(
        &self,
        from: &str,
        id: &str,
        payload: &Value,
    ) -> Result<Value, String> {
        let (Some(project), Some(content), Some(workspace)) =
            (text(payload, "project"), text(payload, "content"), text(payload, "workspaceId"))
        else {
            return Ok(json!({ "refused": "malformed project message" }));
        };
        let chats = self.stores.chats.as_ref().ok_or("the chat database is not open")?;
        let job = format!("peer:{from}:{id}");
        if jobs(chats, &project).await?.iter().any(|row| row.prop("id") == Js::str(&job)) {
            return Ok(json!({ "received": true }));
        }
        let refuse = |reason: &str| -> Result<Value, String> {
            let result =
                failed_result(format!("{job}:refused"), "The message was not delivered.", reason);
            self.send_result(
                from,
                &json!({ "workspaceId": workspace, "jobId": id, "result": result }),
            )?;
            Ok(json!({ "refused": reason }))
        };
        let Some(chat) = self.project_chat(&project).await? else { return refuse(NO_PROJECT_CHAT) };
        // Any other error keeps the event queued on its server.
        if let Err(refused) =
            self.delivery()?.receive_from_peer(&project, &chat, &job, &content).await?
        {
            return refuse(&refused);
        }
        let place = json!({ "workspaceId": project, "processId": chat });
        let mut child = place.clone();
        child["requestId"] = json!(job);
        let registration = json!({
            "id": job, "kind": "project-message", "title": "Message from another project",
            "parent": place, "child": child,
            "replyTo": { "serverIdentity": from, "workspaceId": workspace, "jobId": id },
        });
        register_message(chats, &Js::from_value(&registration)).await?;
        self.replies_changed();
        Ok(json!({ "received": true }))
    }

    fn replies_changed(&self) {
        if let Some(replies) = &self.stores.project_replies {
            replies.changed();
        }
    }

    async fn project_message_result(&self, from: &str, payload: &Value) -> Result<Value, String> {
        let no_such = json!({ "refused": "no such message" });
        let (Some(workspace), Some(job_id)) =
            (text(payload, "workspaceId"), payload["jobId"].as_str())
        else {
            return Ok(no_such);
        };
        let chats = self.stores.chats.as_ref().ok_or("the chat database is not open")?;
        let job = jobs(chats, &workspace)
            .await?
            .into_iter()
            .find(|row| row.prop("id") == Js::str(job_id));
        // Only the server that got the message may answer it.
        let Some(job) =
            job.filter(|job| job.prop("remote").prop("serverIdentity") == Js::str(from))
        else {
            return Ok(no_such);
        };
        let parent = job.prop("parent").prop("workspaceId").js_string();
        let result = Js::from_value(&payload["result"]);
        if record_result(chats, &parent, job_id, result).await?.is_err() {
            let reason = "The other server sent a malformed reply. Read it in the linked chat.";
            let failed = failed_result(
                format!("project-message:{job_id}:failed"),
                "The reply could not be read.",
                reason,
            );
            record_result(chats, &parent, job_id, Js::from_value(&failed))
                .await?
                .map_err(|why| format!("the failure was not recorded: {why}"))?;
        }
        self.replies_changed();
        Ok(json!({ "received": true }))
    }

    /// The job `id` in any workspace's ledger.
    async fn find_job(&self, id: &str) -> Result<Option<Js>, String> {
        let chats = self.stores.chats.as_ref().ok_or("the chat database is not open")?;
        for workspace in ledgers(chats).await? {
            if let Some(job) =
                jobs(chats, &workspace).await?.into_iter().find(|row| row.prop("id") == Js::str(id))
            {
                return Ok(Some(job));
            }
        }
        Ok(None)
    }

    /// The `project-reply-send` query: queue a received message's result for
    /// the server that sent it.
    pub async fn reply(&self, body: &Value) -> Result<Value, String> {
        let Some(job) = body["job"].as_str().and_then(Js::parse) else { return Ok(Value::Null) };
        self.reply_to(&job)?;
        Ok(json!({}))
    }

    fn reply_to(&self, job: &Js) -> Result<(), String> {
        let to = job.prop("replyTo");
        // Links name files and chats of this server; the sender makes its own.
        let result = job.prop("terminal").prop("result").spread(vec![("links", Js::Arr(vec![]))]);
        let result: Value =
            serde_json::from_str(&result.stringify().unwrap_or_default()).unwrap_or_default();
        let payload = json!({
            "workspaceId": to.prop("workspaceId").js_string(), "jobId": to.prop("jobId").js_string(),
            "result": result,
        });
        self.send_result(&to.prop("serverIdentity").js_string(), &payload)
    }

    /// The event `peer-given-up`: events this server gave up sending after a
    /// day.
    pub async fn given_up(&self, body: &Value) {
        let events: Vec<Value> = body["events"]
            .as_str()
            .and_then(|events| serde_json::from_str(events).ok())
            .unwrap_or_default();
        for event in events {
            let (peer, id, kind) = (
                event["peer"].as_str().unwrap_or_default(),
                event["id"].as_str().unwrap_or_default(),
                event["type"].as_str().unwrap_or_default(),
            );
            let reason = event["reason"].as_str().unwrap_or_default();
            eprintln!("[coc-server] gave up sending the event {id} ({kind}) to {peer}: {reason}");
            // A failing one must not hide the rest.
            if let Err(error) = self.gave_up(peer, id, kind, reason).await {
                eprintln!("[coc-server] could not handle the undelivered event {id}: {error}");
            }
        }
    }

    async fn gave_up(&self, peer: &str, id: &str, kind: &str, reason: &str) -> Result<(), String> {
        match kind {
            PROJECT_MESSAGE_RESULT => {
                let job = id.strip_suffix(":result").unwrap_or(id);
                let Some(job) = self.find_job(&format!("peer:{peer}:{job}")).await? else {
                    return Ok(());
                };
                let created =
                    chrono::DateTime::parse_from_rfc3339(&job.prop("createdAt").js_string());
                let fresh = created.is_ok_and(|at| {
                    (now_millis() as f64) - (at.timestamp_millis() as f64) < RESULT_KEPT_MS
                });
                if job.prop("terminal").truthy() && fresh {
                    self.reply_to(&job)?;
                }
                Ok(())
            }
            PROJECT_MESSAGE => {
                let Some(job) = self.find_job(id).await? else { return Ok(()) };
                let chats = self.stores.chats.as_ref().ok_or("the chat database is not open")?;
                let workspace = job.prop("parent").prop("workspaceId").js_string();
                let failed = failed_result(
                    format!("project-message:{id}:failed"),
                    "The message could not be delivered.",
                    reason,
                );
                record_result(chats, &workspace, id, Js::from_value(&failed)).await??;
                self.replies_changed();
                Ok(())
            }
            _ => Ok(()),
        }
    }

    // ── thread.run, sandboxes.changed ────────────────────────────────────

    async fn thread_run(&self, from: &str, payload: &Value) -> Result<(), String> {
        let project = payload["project"].as_str();
        let (Some(project), Some(_)) = (project, payload["sandbox"]["id"].as_str()) else {
            return Err("malformed thread run".into());
        };
        let starts = self
            .stores
            .thread_starts
            .as_ref()
            .ok_or("this server does not keep the threads in sandboxes")?;
        let mut run = vec![("sandbox", Js::from_value(&payload["sandbox"]))];
        if payload["result"].is_object() {
            run.push(("result", Js::from_value(&payload["result"])));
        }
        // An error keeps the event queued on its server, in order.
        match starts.reports().run_ended(project, Js::obj(run), from).await? {
            true => Ok(()),
            false => Err("the thread is still starting here".into()),
        }
    }

    /// A host's sandboxes changed: read its threads again, and the pages read
    /// the list again.
    fn sandboxes_changed(&self, from: &str) -> Option<Value> {
        self.changes.tell("sandbox-saved", &Value::Null);
        if let Some(starts) = &self.stores.thread_starts {
            starts.reports().host_changed(from);
        }
        None
    }
}
