//! Tasks that the user hands over by adding the Robot reaction to a message in
//! one of their own Teams chats, while the `teamsReactionDelegation` feature is
//! on: a new Ask chat runs the dispatcher skill on the message and the ones
//! before it. For `node` this is coc's `server/messaging/teams-reaction-*.ts`.
//!
//! Only a reaction that Teams reports live counts, and only once; one that was
//! missed is never looked up. The message gets eyes when the chat starts, then
//! a checkmark, or a cross with a reply that says so. What the chat reports is
//! passed on, not checked.
//!
//! Everything starts anew when the feature, the workspace, the skill settings
//! or the region change. The skill is found and the chat is queued here
//! ([`crate::teams_launches`]) when this process has the chats' locks, and else
//! by Node (`teams-reaction-dispatcher` and `teams-reaction`).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use async_trait::async_trait;
use chrono::{SecondsFormat, Utc};
use coc_connector::trouter_rules::{parse_frame, NativeTrouterMessage};
use coc_native_core::messaging::request_answer::is_terminal;
use coc_native_core::messaging::teams_history::{ReactionContext, ReactionHistory};
use coc_native_core::messaging::teams_reactions::{
    format_report, read_reactions, read_report, ReactionAdmission, Report,
};
use coc_native_core::preferences::Val;
use coc_native_core::ralph::json::Js;
use serde_json::{json, Value};
use teams::notifications::{
    ChangeHint, NotificationConnector, NotificationSocket, ReconcileReason,
};
use teams::Account;
use tokio::sync::{mpsc, watch, OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::{CancellationToken, DropGuard};
use url::Url;

use crate::chat_messages::values::text;
use crate::messaging_admission::Failed;
use crate::rpc;
use crate::services::queue_rows::QUEUE_PREFIX;
use crate::task_queues::Ended;
use crate::teams_chats::client::{ChatClient, Failure, Network};
use crate::teams_chats::region;
use crate::teams_connection::{follow_notifications, notifications_json, TeamsConnection};
use crate::teams_launches::Launches;
use crate::teams_own_commands::message;
use crate::teams_replies::{Compliance, NotSent, SourceChat, Trigger, Workplace};
use crate::whatsapp_answers::Chats;

const FEATURE: &str = "teamsReactionDelegation";
/// Pages of a chat that are read to find the message and the ones before it.
const MAX_PAGES: usize = 100;
const CONTEXT_TIMEOUT: Duration = Duration::from_secs(60);
/// Reactions that are worked on at once.
const MAX_REQUESTS: usize = 256;
/// Until another try to connect.
const RECONNECT: Duration = Duration::from_secs(60);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

// Status.

/// How it goes, as Admin shows it.
#[derive(Clone)]
pub struct ReactionsStatus(Arc<Mutex<Shown>>);

struct Shown {
    state: &'static str,
    /// What failed last: `configuration`, `connection`, `notification`,
    /// `pickup`, `delivery` or `capacity`.
    error: Option<&'static str>,
    /// The last reply that the compliance check held back.
    compliance: Option<Value>,
    notifications: (&'static str, Option<&'static str>),
}

impl Default for ReactionsStatus {
    fn default() -> Self {
        let (state, notifications) = ("disabled", ("disabled", None));
        Self(Arc::new(Mutex::new(Shown { state, error: None, compliance: None, notifications })))
    }
}

impl ReactionsStatus {
    pub fn shown(&self) -> Value {
        let shown = lock(&self.0);
        let mut status =
            json!({ "state": shown.state, "trouter": notifications_json(shown.notifications) });
        if let Some(error) = shown.error {
            status["error"] = json!(error);
        }
        if let Some(compliance) = &shown.compliance {
            status["outboundCompliance"] = compliance.clone();
        }
        status
    }

    /// The status, for a part that runs until `stop`. `None` once it was
    /// stopped: what it still finds out must not cover what comes after it.
    fn of(&self, stop: &CancellationToken) -> Option<MutexGuard<'_, Shown>> {
        // Asked under the lock, as `restart` comes after the stop.
        let shown = lock(&self.0);
        (!stop.is_cancelled()).then_some(shown)
    }

    fn restart(&self, state: &'static str) {
        let mut shown = lock(&self.0);
        (shown.state, shown.error, shown.notifications) = (state, None, (state, None));
    }

    fn failed(&self, stop: &CancellationToken, failure: &'static str, why: &str) {
        let Some(mut shown) = self.of(stop) else { return };
        eprintln!(
            "[teams-reactions] {failure} failed: {why}. Check the reaction settings, the Azure \
             CLI sign-in and the chat in the dashboard. Missed reactions are not looked up."
        );
        shown.error = Some(failure);
        let lost = matches!(failure, "configuration" | "connection");
        shown.state = if lost { "error" } else { "degraded" };
    }
}

// The parts that follow the settings.

pub struct Parts {
    pub teams: TeamsConnection,
    pub chats: Arc<dyn Chats>,
    /// Queues here in place of Node.
    pub launches: Option<Launches>,
    pub compliance: Compliance,
    pub status: ReactionsStatus,
}

pub struct Reactions {
    parts: Arc<Parts>,
    jobs: Arc<Jobs>,
    free: Arc<Semaphore>,
}

/// What a start depends on.
#[derive(Clone, PartialEq)]
struct Wanted {
    on: bool,
    /// The settings that Node finds the skill by.
    dispatcher: String,
    region: Option<String>,
}

impl Reactions {
    pub fn new(parts: Parts) -> Self {
        let parts = Arc::new(parts);
        let (ended, lanes) = (watch::Sender::new(()), Mutex::default());
        let jobs = Arc::new(Jobs { parts: parts.clone(), ended, lanes });
        Self { parts, jobs, free: Arc::new(Semaphore::new(MAX_REQUESTS)) }
    }

    fn wanted(&self) -> Wanted {
        let settings = &self.parts.compliance.settings;
        let dispatcher = settings.snapshot().map(|snapshot| {
            let config = snapshot.config;
            let workspace = config.prop("teamsRouting").prop("workspaceId");
            let skill = config.prop(FEATURE).prop("dispatcherSkill");
            Js::Arr(vec![workspace, skill, config.prop("skills")]).to_json()
        });
        Wanted {
            on: settings.feature(FEATURE),
            dispatcher: dispatcher.unwrap_or_default(),
            region: self.parts.teams.ic3_region(),
        }
    }

    /// Follows the settings, and the tasks as they end.
    pub async fn run(self, mut ended: mpsc::UnboundedReceiver<Ended>) {
        let mut settings = self.parts.compliance.settings.changes();
        let mut teams = self.parts.teams.changes();
        let mut current: Option<(Wanted, Option<DropGuard>)> = None;
        loop {
            let wanted = self.wanted();
            if current.as_ref().is_none_or(|(running, _)| *running != wanted) {
                // What the last one still did ends first.
                drop(current.take());
                self.parts.status.restart(if wanted.on { "connecting" } else { "disabled" });
                let started = wanted.on.then(|| self.start(wanted.region.clone()));
                current = Some((wanted, started));
            }
            tokio::select! {
                changed = settings.changed() => if changed.is_err() { return },
                changed = teams.changed() => if changed.is_err() { return },
                task = ended.recv() => {
                    if task.is_none() { return }
                    self.jobs.ended.send_replace(());
                }
            }
        }
    }

    fn start(&self, region: Option<String>) -> DropGuard {
        let stop = CancellationToken::new();
        let (parts, jobs, free) = (self.parts.clone(), self.jobs.clone(), self.free.clone());
        let ended = stop.clone();
        tokio::spawn(async move {
            let connect = async {
                loop {
                    // The work of a connection ends with it.
                    let stop = ended.child_token();
                    let guard = stop.clone().drop_guard();
                    let (parts, jobs, free) = (parts.clone(), jobs.clone(), free.clone());
                    let connection =
                        Connection { parts: parts.clone(), jobs, free, stop, registration: None };
                    if let Err((failure, why)) = connection.run(region.as_deref()).await {
                        parts.status.failed(&ended, failure, &why);
                    }
                    drop(guard);
                    tokio::time::sleep(RECONNECT).await;
                }
            };
            tokio::select! {
                biased;
                _ = ended.cancelled() => {}
                _ = connect => {}
            }
        });
        stop.drop_guard()
    }
}

// Notifications.

enum Event {
    /// Teams tells about the chats from now on.
    Registered,
    /// It may have left something out.
    Gap,
    /// The socket is gone.
    Closed,
    /// The reactions of a message changed.
    Update(NativeTrouterMessage),
    /// The state of the notifications, and what is wrong.
    Shown((&'static str, Option<&'static str>)),
}

/// Reads the reactions from the frames that the SDK gets: its hints say only
/// that a chat changed.
struct Overheard {
    connector: Arc<dyn NotificationConnector>,
    events: mpsc::UnboundedSender<Event>,
}

struct OverheardSocket {
    socket: Box<dyn NotificationSocket>,
    events: mpsc::UnboundedSender<Event>,
}

#[async_trait]
impl NotificationConnector for Overheard {
    async fn connect(&self, url: Url) -> teams::Result<Box<dyn NotificationSocket>> {
        let socket = self.connector.connect(url).await?;
        Ok(Box::new(OverheardSocket { socket, events: self.events.clone() }))
    }
}

#[async_trait]
impl NotificationSocket for OverheardSocket {
    async fn send(&mut self, frame: String) -> teams::Result<()> {
        self.socket.send(frame).await
    }

    async fn receive(&mut self) -> teams::Result<Option<String>> {
        let received = self.socket.receive().await?;
        // The SDK decides what a frame it can't read means.
        if let Some(Ok(frame)) = received.as_deref().map(parse_frame) {
            if frame.message_loss {
                let _ = self.events.send(Event::Gap);
            }
            if let Some(update) = frame.message.filter(|message| message.kind == "update") {
                let _ = self.events.send(Event::Update(update));
            }
        }
        Ok(received)
    }
}

impl Drop for OverheardSocket {
    fn drop(&mut self) {
        let _ = self.events.send(Event::Closed);
    }
}

/// The time without a gap in the notifications. A reaction that was not picked
/// up when it ends is dropped.
struct Registration {
    admission: ReactionAdmission,
    stop: CancellationToken,
    _guard: DropGuard,
}

struct Connection {
    parts: Arc<Parts>,
    jobs: Arc<Jobs>,
    free: Arc<Semaphore>,
    stop: CancellationToken,
    registration: Option<Registration>,
}

/// What failed, as the status has it, and why.
type Trouble = (&'static str, String);

impl Connection {
    /// Runs until it has to be made anew, and says why.
    async fn run(mut self, region_name: Option<&str>) -> Result<(), Trouble> {
        let configuration = |why: String| ("configuration", why);
        let region_name = region_name.ok_or_else(|| configuration("no region is set".into()))?;
        self.parts.dispatcher().await.map_err(configuration)?;
        let connection = |why: String| ("connection", why);
        let network = self.parts.teams.network();
        let network = network.ok_or_else(|| connection("Teams is not available".into()))?;
        let (events, mut happened) = mpsc::unbounded_channel();
        let (connector, overheard) = (network.live.clone(), events.clone());
        let live = Arc::new(Overheard { connector, events: overheard });
        let network = Network { live, ..network.clone() };
        let signed_in = ChatClient::sign_in(region(region_name), &network).await;
        let (client, account) = signed_in.map_err(|failure| connection(why(&failure)))?;
        let source = SourceChat {
            client: Arc::new(client),
            account,
            region: region_name.to_owned(),
            chat_id: String::new(),
        };
        let chats = source.client.clone();
        let heard = |hint| {
            use ReconcileReason::{Overflow, Reconnected};
            // An overflow may have swallowed the other one.
            if matches!(hint, ChangeHint::Reconcile(Reconnected | Overflow)) {
                let _ = events.send(Event::Registered);
            }
        };
        let shown = |shown| {
            let _ = events.send(Event::Shown(shown));
        };
        let events = async {
            while let Some(event) = happened.recv().await {
                self.handle(event, &source)?;
            }
            Ok(())
        };
        tokio::select! {
            ended = events => ended,
            _ = follow_notifications(&chats, heard, shown) => Ok(()),
        }
    }

    fn handle(&mut self, event: Event, source: &SourceChat) -> Result<(), Trouble> {
        match event {
            Event::Registered => {
                self.register(&source.account)?;
                if let Some(mut shown) = self.parts.status.of(&self.stop) {
                    (shown.state, shown.error) = ("connected", None);
                }
            }
            Event::Gap if self.registration.is_some() => self.register(&source.account)?,
            Event::Gap => {}
            Event::Closed => {
                self.registration = None;
                if let Some(mut shown) = self.parts.status.of(&self.stop) {
                    shown.state = "connecting";
                }
            }
            Event::Update(update) => self.update(&update, source),
            Event::Shown(now) => {
                let Some(mut shown) = self.parts.status.of(&self.stop) else { return Ok(()) };
                if now == std::mem::replace(&mut shown.notifications, now) {
                    return Ok(());
                }
                let Some(code) = now.1 else {
                    if now.0 == "connecting" && self.registration.is_none() {
                        shown.state = "connecting";
                    }
                    return Ok(());
                };
                drop(shown);
                self.registration = None;
                if matches!(code, "credentials" | "authentication") {
                    return Err(("notification", code.into()));
                }
                self.parts.status.failed(&self.stop, "notification", code);
            }
        }
        Ok(())
    }

    fn register(&mut self, account: &Account) -> Result<(), Trouble> {
        self.registration = None;
        let since = Utc::now().timestamp_millis() as f64;
        let admission =
            ReactionAdmission::new(account.tenant.as_str(), account.user.as_str(), since)
                .ok_or_else(|| ("connection", "the account has no usable ids".to_owned()))?;
        let stop = self.stop.child_token();
        let _guard = stop.clone().drop_guard();
        self.registration = Some(Registration { admission, stop, _guard });
        Ok(())
    }

    /// Takes up a reaction, if it is a new one of the user's.
    fn update(&mut self, update: &NativeTrouterMessage, source: &SourceChat) {
        let Some(registration) = &mut self.registration else { return };
        let Some(message_id) = update.message_id.clone() else { return };
        let chat_id = update.conversation_id.clone();
        let parse = |json: &Option<String>| json.as_deref().and_then(Val::parse);
        let (at, emotions) = (parse(&update.event_time_json), parse(&update.emotions_json));
        let read = read_reactions(&chat_id, &message_id, at.as_ref(), emotions.as_ref());
        let Ok(evidence) = read else { return };
        let object = |fields: Vec<(&str, Val)>| {
            Val::Obj(fields.into_iter().map(|(key, value)| (key.to_owned(), value)).collect())
        };
        let users = evidence.robot_users.into_iter();
        let users = users.map(|(mri, at)| {
            object(vec![("mri", Val::Str(mri)), ("addedAt", Val::Num(at as f64))])
        });
        let evidence = object(vec![
            ("conversationId", Val::Str(chat_id.clone())),
            ("messageId", Val::Str(message_id.clone())),
            ("eventAt", Val::Num(evidence.event_at as f64)),
            ("robotUsers", Val::Arr(users.collect())),
        ]);
        let now = Utc::now().timestamp_millis() as f64;
        let Ok(id) = registration.admission.admit(&evidence, now) else { return };
        let Ok(permit) = self.free.clone().try_acquire_owned() else {
            return self.parts.status.failed(&self.stop, "capacity", "too many requests at once");
        };
        let request = Request {
            parts: self.parts.clone(),
            jobs: self.jobs.clone(),
            id,
            message_id,
            chat: SourceChat { chat_id, ..source.clone() },
            stop: self.stop.clone(),
        };
        let registered = registration.stop.clone();
        tokio::spawn(async move {
            let (stop, status) = (request.stop.clone(), request.parts.status.clone());
            let done = tokio::select! {
                biased;
                _ = stop.cancelled() => return,
                done = request.run(&registered, permit) => done,
            };
            if let Err((failure, why)) = done {
                status.failed(&stop, failure, &why);
            }
        });
    }
}

/// Why a request to Teams failed, without anything from its answer.
fn why(failure: &Failure) -> String {
    match &failure.error {
        Some(error) => {
            let status = error.status.map_or_else(String::new, |status| format!(", HTTP {status}"));
            format!("{:?}{status}", error.code)
        }
        None => failure.message.clone(),
    }
}

impl Parts {
    /// The skill and the workspace it runs in:
    /// `{workspaceId, workingDirectory, dispatcherSkillPath}`.
    async fn dispatcher(&self) -> Result<Value, String> {
        if let Some(launches) = &self.launches {
            return launches.dispatcher().await.map(|at| {
                json!({
                    "workspaceId": at.workspace_id, "workingDirectory": at.folder,
                    "dispatcherSkillPath": at.skill,
                })
            });
        }
        let body = json!({ "input": "{}" });
        let found = rpc::query(&self.compliance.node, "teams-reaction-dispatcher", &body);
        found.await.map_err(|error| error.to_string())
    }

    /// Queue the chat of the request `id`: its workspace and its id.
    async fn launch(&self, id: &str, context: &str) -> Result<(String, String), Failed> {
        if let Some(launches) = &self.launches {
            let workspace_id = launches.reaction(id, context).await?;
            return Ok((workspace_id, format!("{QUEUE_PREFIX}{id}")));
        }
        let input = json!({ "requestId": id, "messageContext": context });
        let body = json!({ "input": input.to_string() });
        let answer = rpc::query_and_wait(&self.compliance.node, "teams-reaction", &body).await;
        let answer = answer.map_err(|error| Failed::Unknown(error.to_string()))?;
        if let Some(refused) = answer["refused"].as_str() {
            return Err(Failed::Refused(refused.to_owned()));
        }
        let field = |key: &str| answer[key].as_str().unwrap_or_default().to_owned();
        Ok((field("workspaceId"), field("processId")))
    }
}

// One request.

struct Request {
    parts: Arc<Parts>,
    jobs: Arc<Jobs>,
    id: String,
    message_id: String,
    chat: SourceChat,
    stop: CancellationToken,
}

impl Request {
    async fn run(
        self,
        registered: &CancellationToken,
        permit: OwnedSemaphorePermit,
    ) -> Result<(), Trouble> {
        let pickup = |why: String| ("pickup", why);
        let picked = tokio::select! {
            biased;
            _ = registered.cancelled() => return Ok(()),
            picked = self.pick_up() => picked,
        };
        let (at, context) = picked.map_err(pickup)?;
        let account = &self.chat.account;
        let ids = [account.tenant.as_str(), account.user.as_str(), &self.chat.chat_id];
        let lane = json!([ids[0], ids[1], ids[2], self.message_id]).to_string();
        let job = self.jobs.clone().run(lane, &self.id, context.context, &self.stop, permit);
        let job = job.await.map_err(pickup)?;
        if at["workspaceId"] != job.workspace_id.as_str() {
            return Err(pickup("the workspace changed".into()));
        }
        let folder = at["workingDirectory"].as_str().unwrap_or_default();
        let at = Workplace { workspace_id: &job.workspace_id, folder };
        let trigger = Trigger {
            kind: "reaction",
            message_id: self.message_id.clone(),
            text: context.source_text,
            html: context.source_html,
        };
        let delivery = |why: String| ("delivery", why);
        let report = self.report(&job).await.map_err(delivery)?;
        self.deliver(report, &trigger, &at).await.map_err(delivery)
    }

    /// Reads what the message is about, and shows that it was seen.
    async fn pick_up(&self) -> Result<(Value, ReactionContext), String> {
        let at = self.parts.dispatcher().await?;
        let context = tokio::time::timeout(CONTEXT_TIMEOUT, self.context()).await;
        let context = context.map_err(|_| "reading the chat took too long")??;
        if self.parts.dispatcher().await? != at {
            return Err("the dispatcher changed".into());
        }
        let seen = self.chat.acknowledge(&self.message_id).await;
        seen.map_err(|failure| why(&failure))?;
        Ok((at, context))
    }

    async fn context(&self) -> Result<ReactionContext, String> {
        let SourceChat { client, chat_id, .. } = &self.chat;
        let mut history = ReactionHistory::new(chat_id, &self.message_id)?;
        let mut cursor = None;
        for _ in 0..MAX_PAGES {
            let page = client.history(chat_id, None, cursor).await;
            let page = page.map_err(|failure| why(&failure))?;
            let items: Vec<Val> = page.items.iter().map(|item| message(chat_id, item)).collect();
            if !history.add(&items, page.raw_count as f64, page.next.is_some())? {
                break;
            }
            cursor = page.next;
        }
        Ok(history.finish()?)
    }

    /// What the chat reports. One that doesn't say is as good as rejected.
    async fn report(&self, job: &Job) -> Result<Report, String> {
        let rejected = Report { approval: false, done: false };
        if job.status != "completed" {
            return Ok(rejected);
        }
        let Some(chat) = self.parts.chats.chat(&job.chat_id).await? else { return Ok(rejected) };
        let metadata = chat.prop("metadata");
        if text(&chat, "type") != "chat"
            || text(&metadata, "workspaceId") != job.workspace_id
            || text(&metadata, "queueTaskId") != self.id
            || text(&metadata, "mode") != "ask"
        {
            return Err("its chat belongs to something else".into());
        }
        let Js::Arr(turns) = chat.prop("conversationTurns") else { return Ok(rejected) };
        let set = |turn: &Js, key: &str| turn.prop(key).truthy();
        let turns: Vec<&Js> = turns
            .iter()
            .filter(|turn| !set(turn, "historical") && !set(turn, "displayOnly"))
            .collect();
        let (Some(asked), Some(answer)) = (turns.first(), turns.last()) else {
            return Ok(rejected);
        };
        let whole = text(&chat, "status") == "completed"
            && turns.iter().filter(|turn| text(turn, "role") == "user").count() == 1
            && text(asked, "role") == "user"
            && text(asked, "relayRequestId") == self.id
            && !set(asked, "deletedAt")
            && text(answer, "role") == "assistant"
            && !["streaming", "interrupted", "deletedAt"].iter().any(|key| set(answer, key));
        let report = whole.then(|| read_report(text(answer, "content"), &self.id)).flatten();
        Ok(report.unwrap_or(rejected))
    }

    async fn deliver(
        &self,
        report: Report,
        trigger: &Trigger,
        at: &Workplace<'_>,
    ) -> Result<(), String> {
        let html = format_report(&trigger.text, report)?;
        if !report.done {
            let sent = self.parts.compliance.deliver(&self.chat, trigger, at, &[html], None).await;
            if let Err(refused) = sent {
                let NotSent::Failed(failure) = &refused else {
                    if let Some((state, reason)) = refused.compliance() {
                        eprintln!("[teams-reactions] Could not answer {}: {reason}", self.id);
                        let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
                        let held = json!({ "state": state, "reason": reason, "checkedAt": now });
                        lock(&self.parts.status.0).compliance = Some(held);
                    }
                    return Ok(());
                };
                return Err(why(failure));
            }
        }
        let reaction = if report.done { "checkmark" } else { "crossmark" };
        let marked = self.chat.mark(&self.message_id, reaction).await;
        marked.map_err(|failure| why(&failure))
    }
}

// The chats.

/// The chats that were started. They outlive the connection: a chat goes on
/// when nobody waits for its report any more.
struct Jobs {
    parts: Arc<Parts>,
    /// Told each time a task ends.
    ended: watch::Sender<()>,
    /// One chat at a time for each message. True once nobody knows whether
    /// its last chat still runs; then no other one starts.
    lanes: Mutex<HashMap<String, Arc<tokio::sync::Mutex<bool>>>>,
}

struct Job {
    workspace_id: String,
    chat_id: String,
    status: String,
}

impl Jobs {
    fn lane(&self, key: String) -> Arc<tokio::sync::Mutex<bool>> {
        let mut lanes = lock(&self.lanes);
        lanes.retain(|_, lane| {
            Arc::strong_count(lane) > 1 || lane.try_lock().is_ok_and(|blocked| *blocked)
        });
        lanes.entry(key).or_default().clone()
    }

    /// Starts a chat after the ones before it for the same message, and waits
    /// for its end.
    async fn run(
        self: Arc<Self>,
        lane: String,
        id: &str,
        context: String,
        stop: &CancellationToken,
        permit: OwnedSemaphorePermit,
    ) -> Result<Job, String> {
        let (lane, id, stop) = (self.lane(lane), id.to_owned(), stop.clone());
        let work = tokio::spawn(async move {
            let _permit = permit;
            let mut blocked = lane.lock().await;
            if stop.is_cancelled() {
                return Err("the connection ended".to_owned());
            }
            if *blocked {
                return Err("nobody knows how the message's last chat ended".to_owned());
            }
            let ended = self.ended.subscribe();
            // Stays so when the call below ends without an answer.
            *blocked = true;
            let (workspace_id, chat_id) = match self.parts.launch(&id, &context).await {
                Ok(queued) => queued,
                Err(Failed::Refused(why)) => {
                    *blocked = false;
                    return Err(why);
                }
                Err(Failed::Unknown(why)) => return Err(why),
            };
            let status = self.end_of(&id, &workspace_id, &chat_id, ended).await?;
            *blocked = false;
            Ok(Job { workspace_id, chat_id, status })
        });
        work.await.map_err(|error| error.to_string())?
    }

    /// How the task ended.
    async fn end_of(
        &self,
        id: &str,
        workspace_id: &str,
        chat_id: &str,
        mut ended: watch::Receiver<()>,
    ) -> Result<String, String> {
        loop {
            let task = self.parts.chats.task(id).ok_or("its task is gone")?;
            let payload = task.prop("payload");
            let ran_in = task.prop("processId");
            let own = text(&task, "type") == "chat"
                && text(&task, "repoId") == workspace_id
                && text(&payload, "kind") == "chat"
                && text(&payload, "mode") == "ask"
                && text(&payload, "relayRequestId") == id
                && !payload.prop("processId").truthy()
                && chat_id == format!("{QUEUE_PREFIX}{id}")
                && (!ran_in.truthy() || ran_in == Js::str(chat_id));
            if !own {
                return Err("its task belongs to something else".into());
            }
            let status = text(&task, "status");
            if is_terminal(status) {
                return Ok(status.to_owned());
            }
            ended.changed().await.map_err(|error| error.to_string())?;
        }
    }
}
