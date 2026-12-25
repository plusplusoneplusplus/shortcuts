//! The `notifications` target of `EventService.Watch`: a chat of a project
//! needs the user, a turn finished, or a thread came back from being set
//! aside, as far as the project's switches (group.json `notifications`) let it
//! through. For the Node server it is coc's
//! `server/workspaces/project-notifications.ts`.
//!
//! What changed in a chat, and the text of a notification, are decided by
//! `coc_native_core::project_activity::notifications`, the rules Node runs.
//! Node's stream `project-chat-changes` says how each chat that was written
//! now stands, how a thread on another server was last listed, and which
//! threads came back from a reminder. It is followed from the start, so that
//! the first subscriber already hears of the next change. Chats, projects and
//! threads are read here.

use std::sync::{Arc, Once};
use std::time::Duration;

use coc_api::v1::ProjectNotification;
use coc_native_core::dreams::now_millis;
use coc_native_core::project_activity::notifications::Notifier;
use coc_native_core::project_activity;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file::read as read_group;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::sqlite::Database;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process_ops::get_process_head_json;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::broadcast;

use super::project_service::{items, text, with_database};
use super::sandbox_results::THREADS;
use super::sandbox_service::read_records;
use super::sandbox_threads::LOCAL;
use super::{failed, Answer};
use crate::chat_database::ChatDatabase;
use crate::chat_messages::{timestamp, Read};
use crate::rpc::{self, RpcError, Upstream};

const RECONNECT_DELAY: Duration = Duration::from_secs(1);
/// Notifications a slow client may fall behind by; the oldest go first.
const KEPT: usize = 100;
/// A thread in a sandbox, which names no chat of this server.
const SANDBOX_THREAD: &str = "sandbox:";
const WHAT: &str = "making a project notification";

/// One line of Node's stream.
#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Line {
    /// A chat of this server was written.
    Chat { id: String, status: String, asks: f64, open_decision_ids: Vec<String> },
    /// The chat of a thread on another server, as last listed.
    Remote { chat: Value },
    /// Threads whose reminder was due.
    Reminders { project_id: String, thread_ids: Vec<String> },
}

/// A project's notifications as they happen.
#[derive(Clone)]
pub struct ProjectNotifications {
    chats: ChatDatabase,
    /// `None` when Node's stream broke: changes may have been missed.
    sent: broadcast::Sender<Option<Arc<ProjectNotification>>>,
}

pub struct Subscription(broadcast::Receiver<Option<Arc<ProjectNotification>>>);

impl Subscription {
    /// The next notification, or `None` when some may have been missed.
    pub async fn next(&mut self) -> Option<ProjectNotification> {
        loop {
            match self.0.recv().await {
                Ok(sent) => return sent.map(Arc::unwrap_or_clone),
                Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    }
}

impl ProjectNotifications {
    /// Follows Node's chats for as long as this process runs.
    pub fn follow(chats: ChatDatabase, node: Upstream) -> Self {
        let notifications = Self { chats, sent: broadcast::Sender::new(KEPT) };
        let following = notifications.clone();
        tokio::spawn(async move {
            let mut seen = Notifier::default();
            loop {
                let error = following.receive(&node, &mut seen).await;
                let _ = following.sent.send(None);
                rpc::before_reconnect("the chat changes", &error, RECONNECT_DELAY).await;
            }
        });
        notifications
    }

    pub fn subscribe(&self) -> Subscription {
        Subscription(self.sent.subscribe())
    }

    async fn receive(&self, node: &Upstream, seen: &mut Notifier) -> RpcError {
        let mut lines = match rpc::stream(node, "project-chat-changes", &json!({})).await {
            Ok(lines) => lines,
            Err(error) => return error,
        };
        loop {
            let line = match lines.next::<Line>().await {
                Ok(line) => line,
                Err(error) => return error,
            };
            // The state is noted for every chat, also while nobody listens.
            let Some(news) = News::of(line, seen) else { continue };
            if self.sent.receiver_count() == 0 {
                continue;
            }
            match with_database(&self.chats, move |database, data_dir| {
                news.notifications(database, &data_dir.to_string_lossy())
            })
            .await
            {
                Ok(notifications) => {
                    if !notifications.is_empty() {
                        static FIRST: Once = Once::new();
                        FIRST.call_once(|| {
                            eprintln!("[coc-server] first project notification made here");
                        });
                    }
                    for notification in notifications {
                        let _ = self.sent.send(Some(Arc::new(notification)));
                    }
                }
                // Logged where it failed; the next change is told as usual.
                Err(Answer::Error(_)) => {}
                Err(_) => eprintln!("[coc-server] {WHAT}: the chat database is not open"),
            }
        }
    }
}

/// What may be worth a notification.
enum News {
    Chat { id: String, change: &'static str, decision: Option<String> },
    Remote { chat: Js, change: &'static str },
    Reminders { project: String, threads: Vec<String> },
}

impl News {
    fn of(line: Line, seen: &mut Notifier) -> Option<Self> {
        match line {
            Line::Chat { id, status, asks, open_decision_ids } => {
                let changed = seen.changed(id.clone(), status, asks, open_decision_ids)?;
                let change = changed.name();
                Some(News::Chat { id, change, decision: changed.decision() })
            }
            Line::Remote { chat } => {
                let chat = Js::parse(&chat.to_string())?;
                let key = format!("{}:{}", text(&chat, "linkId"), text(&chat, "chatId"));
                let count = |key| chat.prop(key).to_number();
                let change = seen.remote_changed(
                    key,
                    text(&chat, "status"),
                    text(&chat, "endTime"),
                    count("asks"),
                    count("openDecisions"),
                )?;
                Some(News::Remote { chat, change: change.name() })
            }
            Line::Reminders { project_id: project, thread_ids: threads } => {
                Some(News::Reminders { project, threads })
            }
        }
    }

    fn notifications(self, database: &Database, data_dir: &str) -> Read<Vec<ProjectNotification>> {
        let chat = |id: &str| -> Read<Option<Js>> {
            // The whole row: a finished turn is told with its reply.
            let head = get_process_head_json(database, id, false);
            let head = head.map_err(|error| failed(WHAT, error))?;
            Ok(head.as_deref().and_then(Js::parse))
        };
        let mut made = Vec::new();
        match self {
            News::Chat { id, change, decision } => {
                let Some(chat) = chat(&id)? else { return Ok(made) };
                let Some(project) = project_of(database, data_dir, &chat)? else { return Ok(made) };
                let mut op = vec![("op", Js::str("notificationEvent")), ("change", Js::str(change))];
                match (change, decision) {
                    ("failed", _) => op.push(("text", chat.prop("error"))),
                    ("finished", _) => op.push(("text", reply(chat.prop("result")))),
                    ("ask", _) => {
                        let asked = chat.prop("pendingAskUser");
                        // Answered since: nothing waits any more.
                        let Some(last) = items(&asked).last() else { return Ok(made) };
                        op.push(("question", last.prop("question")));
                    }
                    (_, Some(decision)) => {
                        let decisions = chat.prop("decisions");
                        let open = items(&decisions).iter().find(|card| {
                            text(card, "id") == decision && text(card, "state") == "open"
                        });
                        // Answered or withdrawn since: nothing waits any more.
                        let Some(card) = open else { return Ok(made) };
                        op.push(("question", card.prop("question")));
                        let refused = text(card, "kind") == "not-authorized";
                        op.push(("notAuthorized", Js::Bool(refused)));
                    }
                    _ => {}
                }
                made.extend(notification(database, op, &chat, &project)?);
            }
            News::Remote { chat, change } => {
                if let Some(project) = read_project(data_dir, &text(&chat, "projectId")) {
                    let event = run(vec![
                        ("op", Js::str("remoteNotificationEvent")),
                        ("change", Js::str(change)),
                        ("chat", chat),
                        ("project", project),
                    ])?;
                    made.extend(event.map(|event| message(&event, text(&event, "threadId"))));
                }
            }
            News::Reminders { project, threads } => {
                for thread in threads.iter().filter(|id| !id.starts_with(SANDBOX_THREAD)) {
                    let Some(chat) = chat(thread)? else { continue };
                    let Some(own) = project_of(database, data_dir, &chat)? else { continue };
                    if text(&own, "id") == project {
                        let op = vec![("op", Js::str("reminderEvent"))];
                        made.extend(notification(database, op, &chat, &own)?);
                    }
                }
            }
        }
        Ok(made)
    }
}

/// What the agent said in the turn that ended with `result`: a chat's first turn
/// is stored as JSON with its session and tokens, a later one as its text.
fn reply(result: Js) -> Js {
    let stored = match &result {
        Js::Str(text) if text.starts_with('{') => Js::parse(text),
        _ => None,
    };
    let said = stored.map(|stored| stored.prop("response"));
    said.filter(|said| matches!(said, Js::Str(_))).unwrap_or(result)
}

fn run(op: Vec<(&str, Js)>) -> Read<Option<Js>> {
    let event = project_activity::run(&Js::obj(op)).map_err(|error| failed(WHAT, error))?;
    Ok(Some(event).filter(Js::truthy))
}

/// The notification `op` makes of a chat of this server, if the project lets it.
fn notification(
    database: &Database,
    mut op: Vec<(&str, Js)>,
    chat: &Js,
    project: &Js,
) -> Read<Option<ProjectNotification>> {
    let workspace = workspace_of(chat);
    let named = ["id", "customTitle", "title", "promptPreview"].map(|key| (key, chat.prop(key)));
    let mut named = named.to_vec();
    named.push(("workspaceId", Js::str(&*workspace)));
    op.push(("chat", Js::obj(named)));
    op.push(("project", project.clone()));
    let Some(event) = run(op)? else { return Ok(None) };
    let thread = thread_of(database, &text(project, "id"), &workspace, &text(chat, "id"))?;
    Ok(Some(message(&event, thread)))
}

fn message(event: &Js, thread_id: String) -> ProjectNotification {
    ProjectNotification {
        project_id: text(event, "projectId"),
        project_name: text(event, "projectName"),
        chat_id: text(event, "chatId"),
        kind: text(event, "kind"),
        title: text(event, "title"),
        body: text(event, "body"),
        project_chat: event.prop("projectChat").truthy(),
        thread_id,
        at: Some(timestamp(now_millis() as f64)),
    }
}

fn workspace_of(chat: &Js) -> String {
    text(&chat.prop("metadata"), "workspaceId")
}

/// The project a chat belongs to: the one whose folder it runs in, or the one
/// its sandbox on this server was made for.
fn project_of(database: &Database, data_dir: &str, chat: &Js) -> Read<Option<Js>> {
    let project = owning_project(database, &workspace_of(chat));
    Ok(read_project(data_dir, &project.map_err(|error| failed(WHAT, error))?))
}

/// The id of the project that `workspace` is, or that its sandbox on this server
/// was made for; empty when there is none.
pub(crate) fn owning_project(database: &Database, workspace: &str) -> Result<String, String> {
    if workspace.is_empty() || is_group_id(workspace) {
        return Ok(workspace.to_owned());
    }
    let records = read_records(database)?;
    let record = records.iter().find(|record| text(record, "workspaceId") == workspace);
    let own = record.filter(|record| record.prop("local").truthy());
    Ok(own.map(|record| text(&record.prop("origin"), "project")).unwrap_or_default())
}

/// A project as the rules take it.
fn read_project(data_dir: &str, id: &str) -> Option<Js> {
    let file = is_group_id(id).then(|| read_group(data_dir, id, false)).flatten()?;
    let mut project = vec![("id", Js::str(id))];
    for key in ["name", "orchestratorProcessId", "notifications"] {
        project.push((key, file.prop(key)));
    }
    Some(Js::obj(project))
}

/// The project panel's thread id of a chat.
fn thread_of(database: &Database, project: &str, workspace: &str, chat: &str) -> Read<String> {
    if workspace == project {
        return Ok(chat.to_owned());
    }
    let links = Documents::new(database.clone(), THREADS)
        .and_then(|threads| threads.list(project))
        .map_err(|error| failed(WHAT, error))?;
    let link = links.iter().filter_map(|(_, json)| Js::parse(json)).find(|link| {
        text(link, "serverId") == LOCAL && text(link, "workspaceId") == workspace
    });
    Ok(match link {
        None => chat.to_owned(),
        Some(link) if text(&link, "processId") == chat => {
            format!("{SANDBOX_THREAD}{}", text(&link, "id"))
        }
        Some(link) => format!("{SANDBOX_THREAD}{}:{chat}", text(&link, "id")),
    })
}
