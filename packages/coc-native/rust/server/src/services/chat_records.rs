//! The reads of `chat_service` for clients that keep a chat's whole record
//! (the dashboard): `GetChat` with the full or record view, and `ListChats`
//! of one repo and over the index of every workspace.
//!
//! A chat that waits in the queue without a record is read as the record it
//! will get (`queue_rows::waiting_record`).

use std::collections::HashMap;
use std::sync::Arc;

use coc_api::v1::{
    Chat, ChatJobPreview, ChatKind, ChatView, GetChatRequest, GetChatResponse, ListChatsRequest, ListChatsResponse,
};
use coc_api_core::paging::continue_after;
use coc_native_core::canvas::js::utf16_prefix;
use coc_native_core::ralph::grilling;
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::{iso_from_ms, js_trim};
use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::sqlite::Database;
use coc_native_core::store::job_modes::{chat_job_modes, ChatJob};
use coc_native_core::store::process::get_seen_map;
use coc_native_core::store::process_index::{pinned_json, summaries_json};
use coc_native_core::store::process_ops::{
    get_all_processes_json, get_process_head_json, get_process_json,
};
use prost_types::Timestamp;

use super::chat_acts::invalid;
use super::chat_reads::{blocking, complete, node_parts, Asked, ChatReads, Context, Parts, Store};
use super::chat_service::{owner_asked, resolve_with, stored_ids, History};
use super::{failed, page_offset, Answer, Code, ConnectError};
use crate::chat_messages::values::{date_if_set, string, text, timestamp, Read};
use crate::chats::{Entry, Whole, Workspace, GLOBAL_WORKSPACE};

/// Most turns a full view covers when the request names a number.
const MAX_TURNS: i32 = 200;
/// UTF-16 units of a job's result or progress its preview shows.
const PREVIEW_LENGTH: usize = 800;
/// Rows of a page when the request names no size.
const PAGE_SIZE: i32 = 100;
/// Most rows of a repo's page.
const MAX_REPO_PAGE: i64 = 200;
/// The statuses the index filters by; a request's others are ignored.
const STATUSES: [&str; 6] = ["queued", "running", "cancelling", "completed", "failed", "cancelled"];

/// A chat's record with the turns a full view covers.
struct Record {
    process: Js,
    turns: Vec<Js>,
}

impl Record {
    /// `None` when the chat is not stored, or is another workspace's.
    fn read(database: &Database, req: &GetChatRequest) -> Read<Option<Self>> {
        let (id, workspace) = (req.id.as_str(), req.workspace_id.as_str());
        if req.job_preview {
            return Self::whole(database, id, workspace);
        }
        if req.view() != ChatView::Full {
            let head = resolve_with(id, workspace, |id| get_process_head_json(database, id, true));
            return Ok(head?.map(|(_, process)| Self { process, turns: Vec::new() }));
        }
        if req.turns_limit <= 0 {
            return Self::whole(database, id, workspace);
        }
        let limit = i64::from(req.turns_limit.min(MAX_TURNS));
        for stored in stored_ids(id) {
            let page = History::read(database, stored, workspace, limit, None)?;
            let Some(History { process, turns, total, .. }) = page else { continue };
            // A chat without turns still shows its prompt and result, which a
            // page of history leaves out.
            let whole = if total == 0 { Self::whole(database, id, workspace)? } else { None };
            return Ok(Some(whole.unwrap_or(Self { process, turns })));
        }
        Ok(None)
    }

    fn whole(database: &Database, id: &str, workspace: &str) -> Read<Option<Self>> {
        let found = resolve_with(id, workspace, |id| get_process_json(database, id))?;
        let Some((_, mut process)) = found else { return Ok(None) };
        let Js::Obj(fields) = &mut process else {
            return Err(failed("reading the chat", "not a JSON object"));
        };
        let at = fields.iter().position(|(key, _)| key == "conversationTurns");
        let turns = match at.map(|at| fields.remove(at).1) {
            Some(Js::Arr(turns)) => turns,
            _ => return Err(failed("reading the chat", "it has no list of turns")),
        };
        Ok(Some(Self { process, turns }))
    }

    /// While Ralph interviews the user in this chat, how far the goal is: it
    /// is in a file of the session's. Nothing is written.
    fn add_goal(&mut self, data_dir: &str) -> Read<()> {
        let metadata = self.process.prop("metadata");
        let ralph = metadata.prop("ralph");
        let (workspace, session) = (string(&metadata, "workspaceId"), text(&ralph, "sessionId"));
        let (Some(workspace), "grilling", false) =
            (workspace, text(&ralph, "phase"), session.is_empty())
        else {
            return Ok(());
        };
        let chat = self.process.spread(vec![("conversationTurns", Js::Arr(self.turns.clone()))]);
        let goal = grilling::run(
            data_dir,
            &Js::obj(vec![
                ("op", Js::str("project")),
                ("ws", Js::str(workspace)),
                ("sid", Js::str(session)),
                ("process", chat),
            ]),
        );
        let goal = goal.map_err(|error| failed("reading the Ralph goal", error))?;
        if !goal.is_nullish() {
            let mut shown = metadata.clone();
            for (key, value) in goal.js_entries() {
                shown.set(key, value.clone());
            }
            self.process.set("metadata", shown);
        }
        Ok(())
    }

    /// The little of a job that its row shows, and its result, error or last reply.
    fn preview(&self) -> Read<(Self, ChatJobPreview)> {
        let (chat, status) = (&self.process, text(&self.process, "status"));
        let reply = self.turns.iter().rfind(|turn| text(turn, "role") == "assistant");
        let ended = matches!(status, "completed" | "failed" | "cancelled");
        let shown = |shows: bool, key| if shows { js_trim(text(chat, key)) } else { "" };
        let (result, error) = (shown(ended, "result"), shown(status == "failed", "error"));
        let progress = reply.map_or("", |reply| js_trim(text(reply, "content")));
        let (excerpt, source) = match (result, error, progress) {
            ("", "", "") => ("", "empty"),
            ("", "", progress) => (progress, "progress"),
            ("", error, _) => (error, "error"),
            (result, _, _) => (result, "result"),
        };
        let updated = match source {
            "result" | "error" => date_if_set(chat, "endTime")?,
            _ => reply.map_or(Ok(None), |reply| date_if_set(reply, "timestamp"))?,
        };
        let preview = ChatJobPreview {
            excerpt: utf16_prefix(excerpt, PREVIEW_LENGTH),
            source: source.to_owned(),
            updated_at: updated.map(timestamp),
        };
        let workspace = chat.prop("metadata").prop("workspaceId");
        let mut process =
            Js::obj(vec![("promptPreview", Js::str("")), ("workspaceId", workspace)]);
        for key in ["id", "type", "status", "startTime"] {
            process.set(key, chat.prop(key));
        }
        Ok((Self { process, turns: Vec::new() }, preview))
    }
}

/// Workspaces read once for an answer.
struct Workspaces<'a> {
    store: &'a Store,
    read: HashMap<String, Workspace>,
}

impl<'a> Workspaces<'a> {
    fn of(store: &'a Store) -> Self {
        Self { store, read: HashMap::new() }
    }

    fn get(&mut self, id: &str) -> Read<&Workspace> {
        if !self.read.contains_key(id) {
            self.read.insert(id.to_owned(), self.store.workspace(id)?);
        }
        Ok(&self.read[id])
    }
}

/// A project's own chat reads as "<project> project chat" unless it was renamed.
fn name_project_chat(chat: &mut Chat) {
    let own = chat.kind() == ChatKind::ProjectChat;
    if let Some(detail) = chat.detail.as_mut().filter(|d| own && d.custom_title.is_empty()) {
        detail.generated_title.clone_from(&chat.title);
    }
}

/// `whole`: the detail holds every field of the record.
fn record_chat(
    workspaces: &mut Workspaces,
    record: &Record,
    whole: Option<Whole>,
    part: Chat,
    shows_bot: bool,
) -> Read<Chat> {
    let entry = Entry::whole(&record.process)?;
    let workspace = workspaces.get(entry.workspace)?;
    let mut chat = entry.record(workspace, !part.background_commands.is_empty(), &record.turns)?;
    let bot = entry.bot_control(shows_bot);
    chat.detail = Some(match whole {
        Some(whole) => entry.whole_detail(bot, whole)?,
        None => entry.detail(bot)?,
    });
    name_project_chat(&mut chat);
    chat.metadata = whole.and_then(|_| entry.shown_metadata());
    chat.answered_questions = entry.answered_questions()?;
    complete(&mut chat, part);
    Ok(chat)
}

fn array(json: Result<String, coc_native_core::sqlite::Error>) -> Read<Vec<Js>> {
    let json = json.map_err(|error| failed("reading the chats", error))?;
    match Js::parse(&json) {
        Some(Js::Arr(items)) => Ok(items),
        _ => Err(failed("reading the chats", "not a JSON array")),
    }
}

fn asked<'a>(entries: impl Iterator<Item = Read<Entry<'a>>>) -> Read<Vec<Asked>> {
    entries.map(|entry| entry.map(|entry| Asked::of(entry.id, entry.workspace))).collect()
}

/// The workspace of a repo's list, which shows a chat without its project.
fn repo_workspace(store: &Store, id: &str) -> Read<Workspace> {
    let seen = get_seen_map(&store.database, id)
        .map_err(|error| failed("reading the chats seen", error))?;
    Ok(Workspace { seen: seen.into_iter().collect(), ..Default::default() })
}

fn page_size(asked: i32) -> i64 {
    i64::from(if asked > 0 { asked } else { PAGE_SIZE })
}

fn next_page(offset: u64, returned: usize, more: bool) -> String {
    continue_after(offset, returned as u64, more).map_or(String::new(), |next| next.to_string())
}

/// The asked statuses the index knows; none means any.
pub fn statuses(asked: &[String]) -> Vec<String> {
    asked.iter().filter(|status| STATUSES.contains(&status.as_str())).cloned().collect()
}

/// `timestampDate(at).toISOString()`.
pub fn iso(at: &Timestamp) -> Read<String> {
    let ms = at.seconds as f64 * 1000.0 + (f64::from(at.nanos) / 1e6 + 0.5).floor();
    iso_from_ms(ms).map_err(|_| invalid("a time is out of range"))
}

/// The filters of a repo's list that look at the finished row.
fn keeps(req: &ListChatsRequest, chat: &Chat) -> bool {
    (req.kinds.is_empty() || req.kinds.contains(&chat.kind))
        && (req.states.is_empty() || req.states.contains(&chat.state))
        && (req.include_archived || !chat.archived)
}

impl ChatReads {
    /// `GetChat` with a whole record, a job's preview, its children, or scoped
    /// to a workspace. `waiting`: the record of a chat that has none yet.
    /// `None` when there is neither.
    pub async fn record(
        self: Arc<Self>,
        req: GetChatRequest,
        waiting: Option<Js>,
    ) -> Read<Option<GetChatResponse>> {
        if req.job_preview && req.workspace_id.is_empty() {
            let message = "workspace is required for job previews";
            return Err(ConnectError::new(Code::InvalidArgument, message).into());
        }
        let store = self.store()?;
        let view = if req.job_preview { ChatView::Record } else { req.view() };
        let read = blocking(move || {
            let workspace_id = owner_asked(&store.database, &req.id, &req.workspace_id)?;
            let req = GetChatRequest { workspace_id, ..req };
            let mut record = match (Record::read(&store.database, &req)?, waiting) {
                (Some(record), _) => record,
                (None, Some(process)) => Record { process, turns: Vec::new() },
                (None, None) => return Ok(None),
            };
            let (mut children, mut preview) = (Vec::new(), None);
            if req.job_preview {
                let (row, shown) = record.preview()?;
                (record, preview) = (row, Some(shown));
            } else {
                record.add_goal(&store.data_dir.to_string_lossy())?;
            }
            if req.include_children && !req.job_preview {
                let filter = ProcessFilter {
                    workspace_id: Some(req.workspace_id).filter(|id| !id.is_empty()),
                    parent_process_id: Some(Entry::whole(&record.process)?.id.to_owned()),
                    exclude_conversation: true,
                    ..Default::default()
                };
                let found = array(get_all_processes_json(&store.database, &filter, false))?;
                children.extend(found.into_iter().map(|process| Record { process, turns: vec![] }));
            }
            Ok(Some((store, record, preview, children)))
        })
        .await?;
        let Some((store, record, preview, children)) = read else { return Ok(None) };
        let records = std::iter::once(&record).chain(&children);
        let asked = asked(records.map(|record| Entry::whole(&record.process)))?;
        let (parts, shows_bot) = node_parts(&self.node, &asked, Parts::Folder).await?;
        blocking(move || {
            let mut workspaces = Workspaces::of(&store);
            let mut parts = parts.into_iter();
            let whole = match view {
                ChatView::Full => Some(Whole::Conversation(&record.turns)),
                ChatView::Record => Some(Whole::Record),
                _ => None,
            };
            let part = parts.next().ok_or_else(|| failed("reading the chat", "Node left it out"))?;
            let mut chat = record_chat(&mut workspaces, &record, whole, part, shows_bot)?;
            if let Some(detail) = chat.detail.as_mut() {
                detail.job_preview = preview;
            }
            let children = children.iter().zip(parts).map(|(child, part)| {
                record_chat(&mut workspaces, child, Some(Whole::Record), part, shows_bot)
            });
            let children = children.collect::<Read<_>>()?;
            Ok(Some(GetChatResponse { chat: Some(chat), children }))
        })
        .await
    }

    /// `ListChats` of one repo: its chats, most recently active first.
    pub async fn repo(self: Arc<Self>, req: ListChatsRequest) -> Result<ListChatsResponse, Answer> {
        let offset = page_offset(&req.page_token)?;
        let limit = page_size(req.page_size).min(MAX_REPO_PAGE);
        let store = self.store()?;
        let (req, workspace, rows, more) = blocking(move || {
            let workspace = repo_workspace(&store, &req.repo_id)?;
            let start = offset as i64;
            let mut filter = ProcessFilter {
                workspace_id: Some(req.repo_id.clone()),
                statuses: Some(req.status_in.clone()).filter(|statuses| !statuses.is_empty()),
                exclude_conversation: true,
                ..Default::default()
            };
            if !req.unseen_only {
                filter = ProcessFilter { limit: Some(limit + 1), offset: Some(start), ..filter };
            }
            let mut rows = array(get_all_processes_json(&store.database, &filter, false))?;
            if req.unseen_only {
                rows.retain(|row| {
                    let seen = workspace.seen.get(text(row, "id")).map(String::as_str);
                    string(row, "endTime").is_some_and(|ended| seen != Some(ended))
                });
                rows.drain(..rows.len().min(offset as usize));
            }
            let more = rows.len() as i64 > limit;
            rows.truncate(limit as usize);
            Ok((req, workspace, rows, more))
        })
        .await?;
        let next_page_token = next_page(offset, rows.len(), more);
        let asked = asked(rows.iter().map(Entry::whole))?;
        let (parts, shows_bot) = node_parts(&self.node, &asked, Parts::Row).await?;
        blocking(move || {
            let mut chats = Vec::with_capacity(rows.len());
            for (row, part) in rows.iter().zip(parts) {
                let entry = Entry::whole(row)?;
                let runs_commands = !part.background_commands.is_empty();
                let mut chat = entry.record(&workspace, runs_commands, &[])?;
                if !keeps(&req, &chat) {
                    continue;
                }
                if req.include_detail {
                    let seen = workspace.seen.get(entry.id).map(String::as_str);
                    chat.detail = Some(entry.history_detail(entry.bot_control(shows_bot), seen)?);
                }
                complete(&mut chat, part);
                chats.push(chat);
            }
            Ok(ListChatsResponse { chats, next_page_token, ..Default::default() })
        })
        .await
    }

    /// `ListChats` of one repo's pinned chats, newest pin first.
    pub async fn pinned(
        self: Arc<Self>,
        req: ListChatsRequest,
    ) -> Result<ListChatsResponse, Answer> {
        let store = self.store()?;
        let (req, workspace, rows, modes) = blocking(move || {
            let workspace = repo_workspace(&store, &req.repo_id)?;
            let rows = array(pinned_json(&store.database, &req.repo_id))?;
            let jobs = rows.iter().map(|row| ChatJob {
                process_id: text(row, "id").to_owned(),
                owner: Some(req.repo_id.clone()),
                ralph: false,
                mode: string(row, "mode").map(str::to_owned),
            });
            let modes = chat_job_modes(Some(&store.database), &jobs.collect::<Vec<_>>());
            let modes = modes.map_err(|error| failed("reading the chats' modes", error))?;
            Ok((req, workspace, rows, modes))
        })
        .await?;
        let asked = asked(rows.iter().map(Entry::listed))?;
        let (parts, shows_bot) = node_parts(&self.node, &asked, Parts::Row).await?;
        let mut chats = Vec::with_capacity(rows.len());
        for ((row, mode), part) in rows.iter().zip(modes).zip(parts) {
            let entry = Entry::listed(row)?;
            let mut chat = entry.row(&workspace, !part.background_commands.is_empty())?;
            if !keeps(&req, &chat) {
                continue;
            }
            if req.include_detail {
                let mode = mode.filter(|_| text(row, "type") == "chat");
                chat.detail = Some(entry.pinned_detail(entry.bot_control(shows_bot), mode)?);
            }
            complete(&mut chat, part);
            chats.push(chat);
        }
        Ok(ListChatsResponse { chats, ..Default::default() })
    }

    /// `ListChats` over the index of every workspace, in its order.
    pub async fn index(
        self: Arc<Self>,
        req: ListChatsRequest,
    ) -> Result<ListChatsResponse, Answer> {
        let offset = req.offset.max(0);
        let statuses = statuses(&req.status_in);
        let filter = ProcessFilter {
            workspace_id: Some(req.workspace_id).filter(|id| !id.is_empty()),
            statuses: Some(statuses).filter(|statuses| !statuses.is_empty()),
            process_type: Some(req.r#type).filter(|kind| !kind.is_empty()),
            archived: req.archived,
            since: req.since.as_ref().map(iso).transpose()?,
            until: req.until.as_ref().map(iso).transpose()?,
            limit: Some(page_size(req.page_size)),
            offset: Some(i64::from(offset)),
            ..Default::default()
        };
        let store = self.store()?;
        let context = Context::ask(&self.node, &[], Parts::Row).await?;
        let reads = Arc::clone(&self);
        let (store, rows, total) = blocking(move || {
            let mut filter = filter;
            if filter.workspace_id.as_deref() == Some(GLOBAL_WORKSPACE) {
                filter.also_workspaces = store.deleted_projects()?;
            }
            let page =
                summaries_json(&store.database, &reads.previews, &filter, &context.last_output);
            let page = page.map_err(|error| failed("reading the chat list", error))?;
            let page = Js::parse(&page).ok_or_else(|| failed("reading the chat list", "not JSON"))?;
            let (Js::Arr(rows), Js::Num(total)) = (page.prop("entries"), page.prop("total")) else {
                return Err(failed("reading the chat list", "it has no entries"));
            };
            Ok((store, rows, total as i32))
        })
        .await?;
        let asked = asked(rows.iter().map(Entry::listed))?;
        let (parts, shows_bot) = node_parts(&self.node, &asked, Parts::Row).await?;
        blocking(move || {
            let mut workspaces = Workspaces::of(&store);
            let mut chats = Vec::with_capacity(rows.len());
            for (row, part) in rows.iter().zip(parts) {
                let entry = Entry::listed(row)?;
                let runs_commands = !part.background_commands.is_empty();
                let mut chat = entry.row(workspaces.get(entry.workspace)?, runs_commands)?;
                chat.detail = Some(entry.detail(entry.bot_control(shows_bot))?);
                name_project_chat(&mut chat);
                complete(&mut chat, part);
                chat.folder_id = text(row, "folderId").to_owned();
                chats.push(chat);
            }
            let end = offset as u64 + chats.len() as u64;
            let next_page_token = next_page(offset as u64, chats.len(), end < total as u64);
            Ok(ListChatsResponse { chats, next_page_token, total, ..Default::default() })
        })
        .await
    }
}
