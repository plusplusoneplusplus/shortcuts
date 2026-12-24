//! What keeps projects tidy without anyone asking, while this process owns it
//! (`COC_STORE_OWNER_PROJECTS=server`); for `node` it is coc's
//! `server/workspaces/project-upkeep.ts`, which runs the same jobs:
//!
//! - every chat of a repo that belongs to one project moves into it, and back
//!   once that no longer holds ([`ProjectUpkeep::reconcile_chats`]): when Node
//!   says so (at its start and after a project changed) and every 10 minutes;
//! - threads resolved long enough ago are archived
//!   ([`ProjectUpkeep::archive_threads`]): a minute after the start and daily;
//! - threads set aside come back when their reminder is due
//!   ([`ProjectUpkeep::wake_reminders`]): every minute;
//! - threads that asked to be resolved are, once their pull requests merged
//!   ([`ThreadResolves`]): every minute.
//!
//! The rules are `coc_native_core`'s, the ones Node runs. Node is asked for the
//! archive settings and for the chats in its queues, and hears of each chat
//! archived and each thread that came back.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::future::Future;
use std::path::Path;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use coc_base::store_owner::StoreId;
use coc_native_core::canvas::store::CanvasStore;
use coc_native_core::chat_tools::side_notes;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::forge_queue::to_task_id;
use coc_native_core::project_activity::chats::{Move, ProjectChats};
use coc_native_core::project_activity::threads;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::lock::lock;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::store::documents;
use coc_native_core::store::process::{mark_seen, set_processes_archived};
use coc_native_core::store::process_index::{summaries_json, ReplyPreviews};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::time::{interval_at, Instant, MissedTickBehavior};

use super::project_changes::{refused, run_op};
use super::project_service::{items, text, with_database, Known};
use super::pull_request_actions::Actions;
use super::thread_resolves::{ReadState, ThreadResolves};
use super::{failed, node_query_failed, Answer};
use crate::chat_database::ChatDatabase;
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::rpc::{query_as, send_event, Upstream};

const MINUTE: Duration = Duration::from_secs(60);
const RECONCILE_EVERY: Duration = Duration::from_secs(10 * 60);
const ARCHIVE_EVERY: Duration = Duration::from_secs(24 * 60 * 60);
const DAY_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;
/// Chats read, and archived, at a time.
const PAGE: usize = 100;
/// The documents collection of the chat pads (coc's `pad/pad-store.ts`).
const PADS: &str = "chat-pads";
/// A thread in a sandbox: its chat's read state is kept elsewhere.
const SANDBOX_THREAD: &str = "sandbox:";

/// Node's `chat.resolvedThreadArchive` settings as they are now.
#[derive(Deserialize)]
struct ArchiveSettings {
    enabled: bool,
    days: f64,
}

#[derive(Clone)]
pub struct ProjectUpkeep {
    chats: ChatDatabase,
    node: Arc<OnceLock<Upstream>>,
    /// Held while chats move, so two passes never move the same files.
    moving: Arc<tokio::sync::Mutex<()>>,
}

impl ProjectUpkeep {
    pub fn new(chats: ChatDatabase) -> Self {
        Self { chats, node: Arc::default(), moving: Arc::default() }
    }

    /// The call Node makes.
    pub fn register(&self, registry: &mut Registry) {
        let upkeep = self.clone();
        registry.register(StoreId::Projects.as_str(), "reconcile_chats", move |_| {
            let upkeep = upkeep.clone();
            async move {
                let done = upkeep.reconcile_chats().await;
                let (moved, restored) = done
                    .map_err(|answer| ChannelError::new(ErrorCode::Internal, message(&answer)))?;
                Ok(json!({ "moved": moved, "restored": restored }))
            }
        });
    }

    /// Starts the jobs; Node must be up.
    pub fn start(&self, node: &Upstream) {
        if self.node.set(node.clone()).is_err() {
            return;
        }
        let upkeep = self.clone();
        every(RECONCILE_EVERY, RECONCILE_EVERY, "moving chats into projects", move || {
            let upkeep = upkeep.clone();
            async move { upkeep.reconcile_chats().await.map(|_| ()) }
        });
        let upkeep = self.clone();
        every(MINUTE, ARCHIVE_EVERY, "archiving resolved threads", move || {
            let upkeep = upkeep.clone();
            async move { upkeep.archive_threads(now_millis()).await.map(|_| ()) }
        });
        let upkeep = self.clone();
        every(MINUTE, MINUTE, "thread reminders", move || {
            let upkeep = upkeep.clone();
            async move { upkeep.wake_reminders().await }
        });
        let pull_requests = Actions::new(node.clone());
        let read: ReadState = Arc::new(move |(repo, number)| {
            let pull_requests = pull_requests.clone();
            Box::pin(async move {
                let read = pull_requests.checks_of(&repo, &number).await;
                let read = read.map_err(|error| error.message())?;
                Ok(read["prStatus"].as_str().unwrap_or_default().to_owned())
            })
        });
        let resolves = Arc::new(ThreadResolves::new(self.chats.clone(), read));
        let node = node.clone();
        every(MINUTE, MINUTE, "resolving finished threads", move || {
            let (resolves, node) = (Arc::clone(&resolves), node.clone());
            async move { resolves.run(&node, now_millis()).await.map(|_| ()) }
        });
    }

    fn node(&self) -> Result<&Upstream, Answer> {
        self.node.get().ok_or_else(|| failed("project upkeep", "the CoC server is still starting"))
    }

    /// Brings chat ownership in line with the projects: how many chats moved
    /// into their project, and how many back to their repo. A chat's wake-ups,
    /// Chat Pad, side notes, artifacts and canvases go with it.
    pub async fn reconcile_chats(&self) -> Result<(usize, usize), Answer> {
        let _alone = self.moving.lock().await;
        with_database(&self.chats, |database, data_dir| {
            let known = Known::read(database, data_dir)?;
            let owners: Vec<(String, String)> = items(&run_op(&known, "chatOwners", "", vec![])?)
                .iter()
                .filter_map(|pair| match items(pair) {
                    [repo, project] => Some((repo.js_string(), project.js_string())),
                    _ => None,
                })
                .collect();
            let registered: HashSet<String> = known.all().iter().map(|w| text(w, "id")).collect();
            let moves = ProjectChats::new(database.clone())
                .reconcile(&owners, &registered, PADS)
                .map_err(|error| failed("moving chats into projects", error))?;
            if moves.is_empty() {
                return Ok((0, 0));
            }
            documents::note_written();
            let data_dir = known.data_dir();
            move_side_notes(&data_dir, &moves);
            move_canvases(&data_dir, &moves);
            let restored = moves.iter().filter(|change| change.origin.is_none()).count();
            let moved = moves.len() - restored;
            eprintln!(
                "[coc-server] moved {moved} chat(s) into projects, {restored} back to their repos"
            );
            Ok((moved, restored))
        })
        .await
    }

    /// Archives, never deletes, each project's chats resolved for longer than
    /// the settings say; answers how many. Chats bound to a pull request stay:
    /// whether it is still open is not known here.
    pub async fn archive_threads(&self, now: i64) -> Result<usize, Answer> {
        let node = self.node()?;
        let settings: ArchiveSettings = query_as(node, "thread-archive-settings", &json!({}))
            .await
            .map_err(|error| node_query_failed("the archive settings", error))?;
        if !settings.enabled || settings.days.is_nan() || settings.days < 1.0 {
            return Ok(0);
        }
        let cutoff = now as f64 - settings.days * DAY_MS;
        let projects = with_database(&self.chats, |database, data_dir| {
            let known = Known::read(database, data_dir)?;
            let ids = known.all().iter().map(|workspace| text(workspace, "id"));
            Ok(ids.filter(|id| is_group_id(id)).collect::<Vec<_>>())
        })
        .await?;
        let mut archived = 0;
        for project in projects {
            let active: Vec<String> =
                query_as(node, "active-chats", &json!({ "projectId": project }))
                    .await
                    .map_err(|error| node_query_failed("the chats in the queue", error))?;
            archived += self.archive_project(node, &project, &active, cutoff).await?;
        }
        if archived > 0 {
            let days = settings.days;
            eprintln!(
                "[coc-server] archived {archived} resolved project thread(s) older than {days} day(s)"
            );
        }
        Ok(archived)
    }

    /// One project, a page at a time so a long list never blocks the database.
    async fn archive_project(
        &self,
        node: &Upstream,
        project: &str,
        active: &[String],
        cutoff: f64,
    ) -> Result<usize, Answer> {
        let mut archived = 0;
        // Chats archived from a page leave the list, so only those kept count.
        let mut kept = 0;
        loop {
            let (project, active) = (project.to_owned(), active.to_vec());
            let (read, ids) = with_database(&self.chats, move |database, data_dir| {
                let known = Known::read(database, data_dir)?;
                let Some(group) = known.group(&project) else { return Ok((0, Vec::new())) };
                let filter = ProcessFilter {
                    workspace_id: Some(project),
                    statuses: Some(["completed", "failed", "cancelled"].map(str::to_owned).into()),
                    archived: Some(false),
                    until: Some(iso_from_millis(cutoff as i64)),
                    limit: Some(PAGE as i64),
                    offset: Some(kept as i64),
                    ..Default::default()
                };
                let unreadable = |error| failed("reading the resolved threads", error);
                let page =
                    summaries_json(database, &ReplyPreviews::default(), &filter, &HashMap::new())
                        .map_err(unreadable)?;
                let page = Js::parse(&page)
                    .ok_or_else(|| failed("reading the resolved threads", "not JSON"))?;
                let entries = page.prop("entries");
                let due = threads::due(&Js::obj(vec![
                    ("entries", entries.clone()),
                    ("group", group),
                    ("active", Js::Arr(active.iter().map(Js::str).collect())),
                    ("cutoff", Js::Num(cutoff)),
                ]));
                let due: Vec<(String, String)> = items(&due)
                    .iter()
                    .map(Js::js_string)
                    .map(|id| (to_task_id(&id).unwrap_or_else(|| id.clone()), id))
                    .collect();
                let tasks: Vec<String> = due.iter().map(|(task, _)| task.clone()).collect();
                let bound: HashSet<String> = ProjectChats::new(database.clone())
                    .pull_request_counts(&tasks)
                    .map_err(unreadable)?
                    .into_iter()
                    .map(|(task, _)| task)
                    .collect();
                let ids: Vec<String> = due
                    .into_iter()
                    .filter(|(task, _)| !bound.contains(task))
                    .map(|(_, id)| id)
                    .collect();
                if !ids.is_empty() {
                    set_processes_archived(database, &ids, true)
                        .map_err(|error| failed("archiving resolved threads", error))?;
                }
                Ok((items(&entries).len(), ids))
            })
            .await?;
            for id in &ids {
                send_event(node, "chat-changed", &json!({ "chatId": id, "change": "updated" }))
                    .await;
            }
            archived += ids.len();
            kept += read - ids.len();
            if read < PAGE {
                return Ok(archived);
            }
        }
    }

    /// Clears the reminders that are due, marks those threads' chats unread and
    /// tells Node which threads came back.
    pub async fn wake_reminders(&self) -> Result<(), Answer> {
        let node = self.node()?;
        let due = with_database(&self.chats, |database, data_dir| {
            let _held = lock(&data_dir.to_string_lossy()).map_err(refused)?;
            let known = Known::read(database, data_dir)?;
            let mut due = Vec::new();
            for project in known.all().iter().map(|workspace| text(workspace, "id")) {
                if !is_group_id(&project) {
                    continue;
                }
                // One project whose file cannot be changed must not hold up the others.
                let Ok(threads) = run_op(&known, "clearDueReminders", &project, vec![]) else {
                    continue;
                };
                let threads: Vec<String> = items(&threads).iter().map(Js::js_string).collect();
                if threads.is_empty() {
                    continue;
                }
                let unread: Vec<(String, Option<String>)> = threads
                    .iter()
                    .filter(|thread| !thread.starts_with(SANDBOX_THREAD))
                    .map(|chat| (chat.clone(), None))
                    .collect();
                if let Err(error) = mark_seen(database, &unread) {
                    // The threads are back all the same, so Node still hears of them.
                    failed("marking threads unread", error);
                }
                due.push((project, threads));
            }
            Ok(due)
        })
        .await?;
        for (project, threads) in due {
            let body = json!({ "projectId": project, "threadIds": Value::from(threads).to_string() });
            send_event(node, "thread-reminders-due", &body).await;
        }
        Ok(())
    }
}

/// Runs `job` first after `wait` and then every `period`; a pass that fails is
/// logged, and the next one runs as planned.
fn every<F: Future<Output = Result<(), Answer>> + Send>(
    wait: Duration,
    period: Duration,
    what: &'static str,
    job: impl Fn() -> F + Send + Sync + 'static,
) {
    tokio::spawn(async move {
        let mut ticks = interval_at(Instant::now() + wait, period);
        ticks.set_missed_tick_behavior(MissedTickBehavior::Delay);
        loop {
            ticks.tick().await;
            if let Err(answer) = job().await {
                eprintln!("[coc-server] {what}: {}", message(&answer));
            }
        }
    });
}

fn message(answer: &Answer) -> String {
    match answer {
        Answer::Error(error) => error.message.clone(),
        _ => "the chat database is not open".to_owned(),
    }
}

/// A chat's side notes follow it. One that cannot be moved is logged: the chat
/// itself has moved.
fn move_side_notes(data_dir: &str, moves: &[Move]) {
    for Move { id, from, to, .. } in moves {
        let name = side_notes::file_name(id);
        let source = repo_data_path(data_dir, from, side_notes::DIR_NAME);
        let source = Path::new(&source).join(&name);
        if !source.exists() {
            continue;
        }
        let target = repo_data_path(data_dir, to, side_notes::DIR_NAME);
        let moved = fs::create_dir_all(&target)
            .and_then(|()| fs::rename(&source, Path::new(&target).join(&name)));
        if let Err(error) = moved {
            eprintln!("[coc-server] could not move the side notes of {id}: {error}");
        }
    }
}

/// Artifacts and canvases follow their chats, one scan per pair of folders.
fn move_canvases(data_dir: &str, moves: &[Move]) {
    let mut pairs: HashMap<(&str, &str), HashSet<String>> = HashMap::new();
    for Move { id, from, to, .. } in moves {
        pairs.entry((from, to)).or_default().insert(id.clone());
    }
    let store = CanvasStore::new(data_dir);
    for ((from, to), chats) in pairs {
        if let Err(error) = store.move_process_records(from, to, &chats) {
            eprintln!("[coc-server] could not move artifacts from {from}: {}", error.message);
        }
    }
}
