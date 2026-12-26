//! One chat (`GetChat`) and the project and global chat lists (`ListChats`)
//! of `chat_service`: the stored part is read from the chat database, the part
//! only Node knows is asked for with the `chat-context` query (coc's
//! `server/rpc/chat-context.ts`; `chat_context` without Node). Whole records, one repo's list and the index
//! of every workspace are in `chat_records`.
//!
//! A chat that is not stored and a queued task's own data are
//! `chat_waiting`'s, the project feed is `chat_feed`'s.
//!
//! The streaming reply put over the stored turns (`live`) is Node's, except
//! for a turn this process writes (`crate::turn_writes`): that one is taken
//! from its live turn once its row is stored, and is gone once its final
//! turn and status are.

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use base64::prelude::{Engine, BASE64_STANDARD};
use coc_api::v1::{
    Chat, ChatState, ChatView, GetChatRequest, GetChatResponse, ListChatsRequest, ListChatsResponse,
};
use coc_api::Message;
use coc_api_core::paging::offset_page;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::file::read as read_group;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process::get_seen_map;
use coc_native_core::store::process_index::{heads_json, summaries_json, ReplyPreviews};
use coc_native_core::store::process_ops::{get_process_head_json, get_workspaces_json};
use coc_native_core::store::workspace::{deleted_projects, get_workspace_row};
use serde::{Deserialize, Serialize};
use serde_json::json;

use super::chat_service::{History, PAGE_SIZE};
use super::project_service::not_open;
use super::{failed, node_query_failed, page_offset, Answer};
use crate::chat_database::ChatDatabase;
use crate::chat_messages::Read;
use crate::chats::{Entry, Listed, Workspace, GLOBAL_WORKSPACE};
use crate::rpc::{query_within, Upstream, SLOW_QUERY_TIMEOUT};
use crate::transforms::Transforms;

const CONTEXT_QUERY: &str = "chat-context";
/// Chats asked for at once; Node takes 500, and a body of 64 KiB.
const CONTEXT_CHATS: usize = 250;
/// Ids per read of the chat index, as Node splits them.
const SUMMARY_IDS: usize = 500;

/// A chat Node is asked about.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Asked {
    pub id: String,
    pub workspace_id: String,
}

impl Asked {
    pub fn of(id: &str, workspace: &str) -> Self {
        Self { id: id.to_owned(), workspace_id: workspace.to_owned() }
    }
}

/// How much of a chat Node is asked for.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Parts {
    /// What a list row carries.
    Row,
    /// That and the chat's folder.
    Folder,
    /// All of it, and the reply that is streaming.
    Whole,
}

/// What Node answers.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    /// The chat's streaming reply as JSON; its newest text is only in Node.
    #[serde(default)]
    live: Option<String>,
    #[serde(default)]
    chats: String,
    /// Chats with a command still running after their turn.
    #[serde(default)]
    running: HashSet<String>,
    /// When each streaming chat last produced output.
    #[serde(default)]
    pub last_output: HashMap<String, String>,
    /// Whether readers see which bot controls a chat.
    #[serde(default)]
    pub bot_control: bool,
}

impl Context {
    pub async fn ask(node: &Upstream, chats: &[Asked], parts: Parts) -> Read<Self> {
        // Give a busy Node time to answer, but end the read if it stays stuck.
        Self::ask_within(node, chats, parts, SLOW_QUERY_TIMEOUT).await
    }

    async fn ask_within(
        node: &Upstream,
        chats: &[Asked],
        parts: Parts,
        limit: Duration,
    ) -> Read<Self> {
        let body = json!({ "chats": chats, "parts": parts });
        let answer = query_within(node, CONTEXT_QUERY, &body, limit)
            .await
            .map_err(|error| node_query_failed("asking Node for the chats' context", error))?;
        serde_json::from_value(answer).map_err(|error| failed("reading Node's chat context", error))
    }

    /// The asked chats, holding only Node's part.
    fn parts(&self, asked: usize) -> Read<Vec<Chat>> {
        let bytes = BASE64_STANDARD
            .decode(&self.chats)
            .map_err(|error| failed("reading Node's chat list", error))?;
        let answer = ListChatsResponse::decode(bytes.as_slice())
            .map_err(|error| failed("reading Node's chat list", error))?;
        Some(answer.chats)
            .filter(|chats| chats.len() == asked)
            .ok_or_else(|| failed("reading Node's chat list", "it has another number of chats"))
    }
}

/// Node's part of each asked chat, in order, and whether bot control shows.
pub async fn node_parts(node: &Upstream, asked: &[Asked], parts: Parts) -> Read<(Vec<Chat>, bool)> {
    let mut chats = Vec::with_capacity(asked.len());
    let mut bot_control = false;
    for asked in asked.chunks(CONTEXT_CHATS) {
        let context = Context::ask(node, asked, parts).await?;
        bot_control = context.bot_control;
        chats.extend(context.parts(asked.len())?);
    }
    Ok((chats, bot_control))
}

/// Put Node's part into a stored chat.
pub fn complete(chat: &mut Chat, node: Chat) {
    chat.pull_requests = node.pull_requests;
    chat.run_location = node.run_location;
    chat.background_commands = node.background_commands;
    chat.folder_id = node.folder_id;
    chat.queue = node.queue;
    chat.work_repo_ids = node.work_repo_ids;
    chat.pad = node.pad;
}

/// The light view of one chat.
pub struct Light {
    pub chat: Chat,
    /// Its streaming reply, for the turns read after it.
    pub live: Option<Js>,
}

pub struct ChatReads {
    pub chats: ChatDatabase,
    pub node: Upstream,
    /// Asks the model for side notes; `None` when Node starts the agents' tools.
    pub transforms: Option<Transforms>,
    /// Kept between lists: reading one takes a chat's last turns.
    pub previews: ReplyPreviews,
}

/// The open database and the data directory it is in.
pub struct Store {
    pub database: Database,
    pub data_dir: PathBuf,
}

impl Store {
    pub fn workspace(&self, id: &str) -> Read<Workspace> {
        let seen = get_seen_map(&self.database, id)
            .map_err(|error| failed("reading the chats seen", error))?;
        let seen = seen.into_iter().collect();
        Ok(Workspace { seen, ..self.owner(id)? })
    }

    /// What a chat's row needs of its workspace, without when chats were
    /// seen. A deleted project's folder stays, but its chats are chats with
    /// no project.
    fn owner(&self, id: &str) -> Read<Workspace> {
        let deleted = is_group_id(id)
            && get_workspace_row(&self.database, id)
                .map_err(|error| failed("reading the workspaces", error))?
                .is_none();
        let group = if deleted { None } else { self.group(id) };
        Ok(Workspace { group, deleted, ..Default::default() })
    }

    /// The deleted projects whose chats a list of chats with no project shows.
    pub fn deleted_projects(&self) -> Read<Vec<String>> {
        let ids = deleted_projects(&self.database)
            .map_err(|error| failed("reading the deleted projects", error))?;
        Ok(ids.into_iter().filter(|id| is_group_id(id)).collect())
    }

    /// The light view of a stored chat, with the part only Node knows.
    pub fn light_chat(&self, history: &History, node: Chat) -> Read<Chat> {
        let entry = Entry::whole(&history.process)?;
        let runs_commands = !node.background_commands.is_empty();
        let seen = history.seen.iter().map(|seen| (entry.id.to_owned(), seen.clone())).collect();
        let workspace = Workspace { seen, ..self.owner(entry.workspace)? };
        let mut chat = entry.chat(&workspace, runs_commands, &history.turns)?;
        complete(&mut chat, node);
        Ok(chat)
    }

    fn group(&self, id: &str) -> Option<Js> {
        read_group(&self.data_dir.to_string_lossy(), id, false)
    }
}

pub async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Read<T> + Send + 'static,
) -> Result<T, Answer> {
    tokio::task::spawn_blocking(work)
        .await
        .unwrap_or_else(|error| Err(failed("reading the chats", error)))
}

/// Whether the answer needs more than the light view of a chat.
pub fn wants_record(req: &GetChatRequest) -> bool {
    matches!(req.view(), ChatView::Full | ChatView::Record)
        || req.include_children
        || req.job_preview
        || !req.workspace_id.is_empty()
}

impl ChatReads {
    pub fn new(chats: ChatDatabase, node: Upstream, transforms: Option<Transforms>) -> Arc<Self> {
        Arc::new(Self { chats, node, transforms, previews: ReplyPreviews::default() })
    }

    pub fn store(&self) -> Read<Store> {
        let database = self.chats.get().ok_or_else(not_open)?;
        let data_dir = self.chats.data_dir().ok_or_else(not_open)?;
        Ok(Store { database, data_dir })
    }

    /// The chat as it is stored; `None` when it is not.
    pub async fn find(self: Arc<Self>, req: GetChatRequest) -> Read<Option<GetChatResponse>> {
        if wants_record(&req) {
            return self.record(req, None).await;
        }
        let light = self.light(req.id).await?;
        Ok(light.map(|light| GetChatResponse { chat: Some(light.chat), children: Vec::new() }))
    }

    /// The light view of a chat; `None` when it is not stored.
    pub async fn light(&self, id: String) -> Read<Option<Light>> {
        let store = self.store()?;
        let (store, head) = blocking(move || {
            let head = get_process_head_json(&store.database, &id, true)
                .map_err(|error| failed("reading the chat", error))?;
            Ok((store, head))
        })
        .await?;
        let Some(head) = head.as_deref().and_then(Js::parse) else { return Ok(None) };
        let entry = Entry::whole(&head)?;
        let asked = [Asked::of(entry.id, entry.workspace)];
        // Before the turns: a reply that is saved meanwhile is then whole.
        let context = Context::ask(&self.node, &asked, Parts::Whole).await?;
        let id = entry.id.to_owned();
        // A reply this process writes (`crate::turn_writes`) is its own, not Node's.
        let written = match self.chats.live_turns().get(&id) {
            Some(turn) => {
                let live = turn.stored_live(store.database.clone()).await;
                Some(live.map_err(|error| failed("storing the reply", error))?)
            }
            None => None,
        };
        blocking(move || {
            let part = context.parts(1)?.remove(0);
            let live = match written {
                Some(live) => Some(live).filter(|live| *live != Js::Null),
                None => context.live.as_deref().and_then(Js::parse),
            };
            let history = History::read(&store.database, &id, "", PAGE_SIZE, None)?;
            let Some(mut history) = history else { return Ok(None) };
            history.with_live(live.as_ref());
            Ok(Some(Light { chat: store.light_chat(&history, part)?, live }))
        })
        .await
    }

    pub async fn list(self: Arc<Self>, req: ListChatsRequest) -> Result<ListChatsResponse, Answer> {
        if req.all_workspaces {
            return self.index(req).await;
        }
        if !req.repo_id.is_empty() {
            return if req.pinned_only { self.pinned(req).await } else { self.repo(req).await };
        }
        let offset = page_offset(&req.page_token)?;
        let store = self.store()?;
        let context = Context::ask(&self.node, &[], Parts::Row).await?;
        let reads = Arc::clone(&self);
        let (mut chats, workspaces, next_page_token) = blocking(move || {
            let mut rows = reads.rows(&store, &req, &context)?;
            let size = match u64::try_from(req.page_size) {
                Ok(size) if size > 0 => size,
                _ => (rows.len() as u64).max(1),
            };
            let page = offset_page(rows.len() as u64, offset, size);
            let next = if page.more { page.end.to_string() } else { String::new() };
            let page = rows.drain(page.start as usize..page.end as usize);
            let (chats, workspaces): (Vec<Chat>, Vec<String>) = page.unzip();
            Ok((chats, workspaces, next))
        })
        .await?;
        let asked = chats.iter().zip(&workspaces).map(|(chat, at)| Asked::of(&chat.id, at));
        let (parts, _) = node_parts(&self.node, &asked.collect::<Vec<_>>(), Parts::Row).await?;
        for (chat, part) in chats.iter_mut().zip(parts) {
            complete(chat, part);
        }
        Ok(ListChatsResponse { chats, next_page_token, ..Default::default() })
    }

    /// Every chat the request lists, in order, with its workspace.
    pub fn rows(
        &self,
        store: &Store,
        req: &ListChatsRequest,
        context: &Context,
    ) -> Read<Vec<(Chat, String)>> {
        let mut ids = vec![GLOBAL_WORKSPACE.to_owned()];
        if req.all_projects {
            let known = get_workspaces_json(&store.database)
                .map_err(|error| failed("reading the workspaces", error))?;
            let Some(Js::Arr(known)) = Js::parse(&known) else {
                return Err(failed("reading the workspaces", "not a JSON array"));
            };
            ids.extend(known.iter().filter_map(|workspace| match workspace.get("id") {
                Some(Js::Str(id)) if is_group_id(id) => Some(id.clone()),
                _ => None,
            }));
            ids.extend(store.deleted_projects()?);
        } else if !req.project_id.is_empty() {
            ids = vec![req.project_id.clone()];
        } else {
            ids.extend(store.deleted_projects()?);
        }
        let mut rows = Vec::new();
        for id in ids {
            let workspace = store.workspace(&id)?;
            for record in self.records(store, &id, workspace.group.as_ref(), req, context)? {
                let entry = Entry::listed(&record)?;
                if (entry.archived() && !req.include_archived)
                    || (req.pinned_only && !entry.pinned())
                {
                    continue;
                }
                let mut chat = entry.row(&workspace, context.running.contains(entry.id))?;
                let listed = (req.kinds.is_empty() || req.kinds.contains(&chat.kind))
                    && (req.states.is_empty() || req.states.contains(&chat.state))
                    && (req.include_done || chat.state() != ChatState::Done);
                if !listed {
                    continue;
                }
                if req.include_detail {
                    chat.detail = Some(entry.detail(entry.stored_bot_control())?);
                }
                rows.push((entry.pinned_at(), chat, id.clone()));
            }
        }
        let updated = |chat: &Chat| chat.updated_at.as_ref().map_or(0, |at| at.seconds);
        match req.pinned_only {
            // An app's Pinned list: newest pin first, so rows stay put while
            // their chats run.
            true => rows.sort_by(|(a_pin, a, _), (b_pin, b, _)| {
                b_pin.total_cmp(a_pin).then_with(|| updated(b).cmp(&updated(a)))
            }),
            false => rows.sort_by_key(|(_, chat, _)| Reverse((chat.pinned, updated(chat)))),
        }
        Ok(rows.into_iter().map(|(_, chat, workspace)| (chat, workspace)).collect())
    }

    /// The unarchived chats of `ids`, in any workspace, as a list shows them,
    /// by id, with their workspace. Only these chats are read.
    pub fn rows_of(
        &self,
        store: &Store,
        ids: &[String],
        context: &Context,
    ) -> Read<HashMap<String, (Chat, String)>> {
        let mut workspaces: HashMap<String, Workspace> = HashMap::new();
        let mut rows = HashMap::new();
        for ids in ids.chunks(SUMMARY_IDS) {
            let filter = ProcessFilter {
                ids: Some(ids.to_vec()),
                archived: Some(false),
                ..Default::default()
            };
            let page =
                summaries_json(&store.database, &self.previews, &filter, &context.last_output);
            let page = page.map_err(|error| failed("reading the chats found", error))?;
            let page =
                Js::parse(&page).ok_or_else(|| failed("reading the chats found", "not JSON"))?;
            let Js::Arr(records) = page.prop("entries") else {
                return Err(failed("reading the chats found", "it has no entries"));
            };
            for record in &records {
                let entry = Entry::listed(record)?;
                if entry.archived() {
                    continue;
                }
                if !workspaces.contains_key(entry.workspace) {
                    let workspace = store.workspace(entry.workspace)?;
                    workspaces.insert(entry.workspace.to_owned(), workspace);
                }
                let workspace = &workspaces[entry.workspace];
                let chat = entry.row(workspace, context.running.contains(entry.id))?;
                rows.insert(entry.id.to_owned(), (chat, entry.workspace.to_owned()));
            }
        }
        Ok(rows)
    }

    /// The index entries a list of one workspace can show. Chats it certainly
    /// drops are skipped before their entry is read: a big project has
    /// thousands of finished chats and shows a few.
    fn records(
        &self,
        store: &Store,
        workspace: &str,
        group: Option<&Js>,
        req: &ListChatsRequest,
        context: &Context,
    ) -> Read<Vec<Js>> {
        let read = |filter: ProcessFilter| -> Read<Vec<Js>> {
            let filter = ProcessFilter { workspace_id: Some(workspace.to_owned()), ..filter };
            let page =
                summaries_json(&store.database, &self.previews, &filter, &context.last_output);
            let page = page.map_err(|error| failed("reading the chat list", error))?;
            let page =
                Js::parse(&page).ok_or_else(|| failed("reading the chat list", "not JSON"))?;
            match page.prop("entries") {
                Js::Arr(entries) => Ok(entries),
                _ => Err(failed("reading the chat list", "it has no entries")),
            }
        };
        if req.include_done && !req.pinned_only {
            let archived = if req.include_archived { None } else { Some(false) };
            return read(ProcessFilter { archived, ..Default::default() });
        }
        let heads = heads_json(&store.database, workspace, &[])
            .map_err(|error| failed("reading the chat heads", error))?;
        let heads =
            Js::parse(&heads).ok_or_else(|| failed("reading the chat heads", "not JSON"))?;
        let listed = Listed {
            include_done: req.include_done,
            include_archived: req.include_archived,
            pinned_only: req.pinned_only,
        };
        let Some(ids) = listed.ids(&heads, group, &context.running)? else {
            return read(ProcessFilter::default());
        };
        let mut entries = Vec::with_capacity(ids.len());
        for ids in ids.chunks(SUMMARY_IDS) {
            entries.extend(read(ProcessFilter { ids: Some(ids.to_vec()), ..Default::default() })?);
        }
        Ok(entries)
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use hyper::header::HeaderValue;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::{node_parts, Asked, Context, Parts, Upstream};
    use crate::services::{Answer, Code, ConnectError};

    /// Well under any limit of a call, and enough for Windows, which needs
    /// about two seconds to report a refused connection.
    const PROMPT: Duration = Duration::from_secs(8);

    async fn node(delay: Duration, drop_body: bool) -> Upstream {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = [0; 4096];
            assert!(stream.read(&mut request).await.unwrap() > 0);
            tokio::time::sleep(delay).await;
            let body = r#"{"result":{"chats":"","live":"working"}}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                if drop_body { &body[..10] } else { body }
            );
            let _ = stream.write_all(response.as_bytes()).await;
        });
        Upstream { addr, secret: HeaderValue::from_static("test") }
    }

    fn error(result: Result<Context, Answer>) -> Answer {
        match result {
            Err(error) => error,
            Ok(_) => panic!("expected a failed chat context read"),
        }
    }

    #[tokio::test]
    async fn slow_node_answers_after_the_old_limit_and_timeout_says_busy() {
        let asked = [Asked::of("chat", "workspace")];
        let old_limit = Duration::from_millis(100);
        let delay = Duration::from_millis(120);
        let slow = node(delay, false).await;
        let timed_out = Context::ask_within(&slow, &asked, Parts::Whole, old_limit).await;
        assert_eq!(
            error(timed_out),
            Answer::Error(ConnectError::new(
                Code::Unavailable,
                "the CoC server is busy and took too long to respond"
            ))
        );

        let slow = node(delay, false).await;
        let answer = tokio::time::timeout(PROMPT, Context::ask(&slow, &asked, Parts::Whole))
            .await
            .expect("Node should answer")
            .unwrap();
        assert_eq!(answer.live.as_deref(), Some("working"));
    }

    #[tokio::test]
    async fn refused_and_dropped_connections_are_unreachable_without_waiting_for_a_deadline() {
        let asked = [Asked::of("chat", "workspace")];
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let dropped = node(Duration::ZERO, true).await;
        drop(listener);
        let refused = Upstream { addr, secret: HeaderValue::from_static("test") };
        for node in [refused, dropped] {
            let result = tokio::time::timeout(PROMPT, Context::ask(&node, &asked, Parts::Whole))
                .await
                .expect("a failed connection should not wait for a read deadline");
            assert_eq!(
                error(result),
                Answer::Error(ConnectError::new(
                    Code::Unavailable,
                    "the CoC server is not reachable"
                ))
            );
        }
    }

    #[tokio::test]
    async fn a_broken_context_read_is_not_omitted_from_the_chat() {
        let asked = [Asked::of("chat", "workspace")];
        let dropped = node(Duration::ZERO, true).await;
        let result = tokio::time::timeout(PROMPT, node_parts(&dropped, &asked, Parts::Folder))
            .await
            .expect("the broken connection should fail promptly");
        assert!(matches!(result, Err(Answer::Error(ConnectError { code: Code::Unavailable, .. }))));
    }
}
