//! `coc.v1.ChatService` methods answered by this front when it owns the chat
//! database (`sqlite`): a chat's messages here, chats in `chat_reads` and
//! `chat_records`, search in `chat_search`, attachments, recent prompts and
//! groups in `chat_lookups`, slash commands in `chat_commands`, running an
//! extension's command and opening a terminal in `chat_programs`, changes of a
//! chat's record in `chat_updates`. With the task queues here too (`queue`),
//! `chat_feed` lists a project's chats with its repos', `chat_queue` answers the queue's calls, `chat_delete` deletes a chat,
//! `chat_create` makes new ones, `chat_send` sends a message to one and
//! `chat_acts` stops, compacts and answers one, and `chat_edits` forks one,
//! changes the rest of its record and edits or deletes a message.
//! Side notes are in `chat_side_notes`, asked for with the queues here too.
//! While this front starts the agents' tools too (`agent_catalog`),
//! `prompt_completion` suggests how a prompt goes on.
//! The Copilot CLI's sessions are in `cli_sessions`.
//! Live updates and every other method are Node's, and so is
//! what the database does not have: a chat still waiting in the queue.
//!
//! The Node implementation is coc's `server/rpc/chat-service.ts` and
//! `chat-reads.ts`; the mapping of a turn is in `chat_messages`.

use std::sync::Arc;

use coc_api::v1::{ListChatsRequest, ListMessagesRequest, ListMessagesResponse, Message, MessageView};
use coc_api::Name;
use coc_base::store_owner::StoreId;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::{Database, Error as SqliteError};
use coc_native_core::store::process_ops::{
    get_pinned_turns_json, get_process_head_json, get_process_history_json,
};

use super::chat_edits::is_edit;
use super::chat_lookups;
use super::queue_rows::QUEUE_PREFIX;
use super::chat_queue::{is_queue_change, ChatQueue};
use super::chat_reads::{blocking, ChatReads};
use super::chat_send::Sends;
use super::cli_sessions;
use super::{failed, page_offset, Answer, Registry};
use crate::chat_database::ChatDatabase;
use crate::chat_messages::values::{is_true, object, text};
use crate::chat_messages::{
    add_file_edits, has_strayed_steer, limit_outputs, limit_turn_outputs, number_attachments,
    pinned_at, turn_index, whole_turn, Chat, Read,
};
use crate::services::ServiceContext;

pub const SERVICE: &str = "ChatService";
/// Works only while this process owns these stores; the start checks.
pub const STORES: &[StoreId] = &[StoreId::Sqlite];
pub const LIST_MESSAGES: &str = "coc.v1.ChatService/ListMessages";
pub const GET_CHAT: &str = "coc.v1.ChatService/GetChat";
pub const LIST_CHATS: &str = "coc.v1.ChatService/ListChats";
pub const SEARCH_CHATS: &str = "coc.v1.ChatService/SearchChats";
pub const GET_ATTACHMENT: &str = "coc.v1.ChatService/GetAttachment";
pub const LIST_RECENT_PROMPTS: &str = "coc.v1.ChatService/ListRecentPrompts";
pub const LIST_CHAT_GROUPS: &str = "coc.v1.ChatService/ListChatGroups";
pub const COMPLETE_PROMPT: &str = "coc.v1.ChatService/CompletePrompt";
pub const LIST_COMMANDS: &str = "coc.v1.ChatService/ListCommands";
pub const RUN_COMMAND: &str = "coc.v1.ChatService/RunCommand";
pub const LAUNCH_TERMINAL: &str = "coc.v1.ChatService/LaunchTerminal";
pub const CREATE_CHAT: &str = "coc.v1.ChatService/CreateChat";
pub const SEND_MESSAGE: &str = "coc.v1.ChatService/SendMessage";
pub const UPDATE_CHAT: &str = "coc.v1.ChatService/UpdateChat";
pub const STOP_CHAT: &str = "coc.v1.ChatService/StopChat";
pub const ANSWER_QUESTION: &str = "coc.v1.ChatService/AnswerQuestion";
pub const COMPACT_CHAT: &str = "coc.v1.ChatService/CompactChat";
pub const RETRY_NOW: &str = "coc.v1.ChatService/RetryNow";
pub const DELETE_CHAT: &str = "coc.v1.ChatService/DeleteChat";
pub const GET_QUEUE: &str = "coc.v1.ChatService/GetQueue";
pub const UPDATE_QUEUE: &str = "coc.v1.ChatService/UpdateQueue";
pub const DELETE_MESSAGE: &str = "coc.v1.ChatService/DeleteMessage";
pub const FORK_CHAT: &str = "coc.v1.ChatService/ForkChat";
pub const UPDATE_MESSAGE: &str = "coc.v1.ChatService/UpdateMessage";

/// Turns read when the caller names no number.
pub const PAGE_SIZE: i64 = 20;
/// Most turns the store pages at once.
const MAX_PAGE_SIZE: i64 = 200;
/// How many turns past a page a read goes back to find the reply a steered
/// message on it went into.
const STEER_LOOKBACK: i64 = 64;

pub fn register(registry: &mut Registry, context: &ServiceContext) {
    // The start refuses this service without the stores in `STORES`.
    let Some(chats) = context.stores.chats.clone() else { return };
    let reads = ChatReads::new(
        chats.clone(),
        context.node.clone(),
        context.stores.transforms.clone(),
    );
    let updates = Arc::clone(&reads);
    let marks = Arc::clone(&reads);
    let searches = Arc::clone(&reads);
    let commands = Arc::clone(&reads);
    let extensions = Arc::clone(&reads);
    let terminals = Arc::clone(&reads);
    registry.register_unary(SEARCH_CHATS, move |request| Arc::clone(&searches).search(request));
    registry.register_unary(LIST_COMMANDS, move |request| Arc::clone(&commands).commands(request));
    registry.register_unary(RUN_COMMAND, move |request| Arc::clone(&extensions).run_command(request));
    registry.register_unary(LAUNCH_TERMINAL, move |request| {
        Arc::clone(&terminals).launch_terminal(request)
    });
    if let Some(completion) = context.stores.prompt_completion.clone() {
        completion.serve(context.node.clone());
        let node = context.node.clone();
        registry.register_unary(COMPLETE_PROMPT, move |request| {
            let (completion, node) = (completion.clone(), node.clone());
            async move { completion.complete(&node, request).await }
        });
    }
    let delivery = context.stores.chat_delivery.clone();
    let queue = context.stores.queue.clone();
    let notes = Arc::clone(&updates);
    let queue = queue.map(|queues| Arc::new(ChatQueue { reads: Arc::clone(&updates), queues, sends: Sends::default(), delivery: delivery.clone() }));
    let (one, stored) = (queue.clone(), Arc::clone(&reads));
    registry.register_unary(GET_CHAT, move |request| {
        let (queue, reads) = (one.clone(), Arc::clone(&stored));
        async move {
            match queue {
                Some(queue) => queue.get_chat(request).await,
                None => reads.get(request).await,
            }
        }
    });
    let feeds = queue.clone();
    registry.register_unary(LIST_CHATS, move |mut request: ListChatsRequest| {
        let (feeds, reads) = (feeds.clone(), Arc::clone(&reads));
        async move {
            match (feeds, request.project_feed.take()) {
                (Some(queue), Some(asked)) => queue.feed(request, asked).await,
                (None, Some(_)) => Err(Answer::Decline),
                (_, None) => reads.list(request).await,
            }
        }
    });
    if let Some(queue) = queue.clone() {
        let changes = Arc::clone(&queue);
        let stops = Arc::clone(&queue);
        let deletes = Arc::clone(&queue);
        let creates = Arc::clone(&queue);
        registry.register_unary(CREATE_CHAT, move |request| Arc::clone(&creates).create(request));
        let sends = Arc::clone(&queue);
        registry.register_unary(SEND_MESSAGE, move |request| Arc::clone(&sends).send(request));
        let answers = Arc::clone(&queue);
        let forks = Arc::clone(&queue);
        let removals = Arc::clone(&queue);
        registry.register_unary(FORK_CHAT, move |request| Arc::clone(&forks).fork(request));
        registry.register_unary(DELETE_MESSAGE, move |request| {
            Arc::clone(&removals).delete_message(request)
        });
        let compactions = Arc::clone(&queue);
        let retries = Arc::clone(&queue);
        registry.register_unary(ANSWER_QUESTION, move |request| {
            Arc::clone(&answers).answer_question(request)
        });
        registry
            .register_unary(COMPACT_CHAT, move |request| Arc::clone(&compactions).compact(request));
        registry.register_unary(RETRY_NOW, move |request| Arc::clone(&retries).retry_now(request));
        registry.register_unary(STOP_CHAT, move |request| Arc::clone(&stops).stop(request));
        registry.register_unary(DELETE_CHAT, move |request| Arc::clone(&deletes).delete(request));
        registry.register_unary(GET_QUEUE, move |request| Arc::clone(&queue).get(request));
        registry.register_unary(UPDATE_QUEUE, move |request| Arc::clone(&changes).update(request));
    }
    let edits = queue.clone();
    let waiting = queue.clone();
    registry.register_unary(UPDATE_CHAT, move |request| {
        let (queue, updates) = (queue.clone(), Arc::clone(&updates));
        async move {
            match queue {
                Some(queue) if is_queue_change(&request) => queue.update_chat(request).await,
                Some(queue) => queue.edit_chat(request).await,
                None => updates.update(request).await,
            }
        }
    });
    registry.register_unary(UPDATE_MESSAGE, move |request| {
        let (queue, marks) = (edits.clone(), Arc::clone(&marks));
        async move {
            match queue.filter(|_| is_edit(&request)) {
                Some(queue) => queue.edit_message(request).await,
                None => marks.update_message(request).await,
            }
        }
    });
    let database = chats.clone();
    registry.register_unary(LIST_MESSAGES, move |request: ListMessagesRequest| {
        let (database, notes) = (database.get(), Arc::clone(&notes));
        let waiting = waiting.clone();
        async move {
            if request.side_notes_only {
                let messages = notes.side_notes(&request.workspace_id, &request.chat_id).await?;
                return Ok(ListMessagesResponse { messages, ..Default::default() });
            }
            let database = database.ok_or(Answer::Decline)?;
            let asked = request.clone();
            match blocking(move || list_messages(&database, &asked)).await {
                Err(Answer::Decline) => match waiting {
                    Some(queue) => queue.messages_of_waiting(&request),
                    None => Err(Answer::Decline),
                },
                answer => answer,
            }
        }
    });
    register_read(registry, &chats, GET_ATTACHMENT, chat_lookups::attachment);
    register_read(registry, &chats, LIST_RECENT_PROMPTS, chat_lookups::recent_prompts);
    register_read(registry, &chats, LIST_CHAT_GROUPS, chat_lookups::groups);
    cli_sessions::register(registry, &context.node, &chats);
}

/// A method that only reads the database.
fn register_read<Req, Res>(
    registry: &mut Registry,
    chats: &ChatDatabase,
    method: &'static str,
    read: fn(&Database, &Req) -> Read<Res>,
) where
    Req: coc_api::Message + Name + Default + Send + Sync + 'static,
    Res: coc_api::Message + Name + Send + 'static,
{
    let chats = chats.clone();
    registry.register_unary(method, move |request: Req| {
        let database = chats.get();
        async move {
            let database = database.ok_or(Answer::Decline)?;
            blocking(move || read(&database, &request)).await
        }
    });
}

/// A chat's row and a page of its turns.
pub struct History {
    pub process: Js,
    pub turns: Vec<Js>,
    pub has_more: bool,
    pub total: i32,
    pub revision: i64,
    /// When the chat was last seen.
    pub seen: Option<String>,
}

impl History {
    /// A page without the chat's stored result and full prompt.
    pub fn read(
        database: &Database,
        chat: &str,
        workspace: &str,
        limit: i64,
        before: Option<i64>,
    ) -> Read<Option<Self>> {
        Self::page(database, chat, workspace, limit, before, true)
    }

    /// The newest turns, with everything the chat's row has.
    pub fn newest(
        database: &Database,
        chat: &str,
        workspace: &str,
        limit: i64,
    ) -> Read<Option<Self>> {
        Self::page(database, chat, workspace, limit, None, false)
    }

    fn page(
        database: &Database,
        chat: &str,
        workspace: &str,
        limit: i64,
        before: Option<i64>,
        light: bool,
    ) -> Read<Option<Self>> {
        let workspace = Some(workspace).filter(|workspace| !workspace.is_empty());
        let mut page = None;
        for id in stored_ids(chat) {
            page = get_process_history_json(database, id, workspace, limit, before, light)
                .map_err(|error| failed("reading the chat's history", error))?;
            if page.is_some() {
                break;
            }
        }
        let Some(page) = page else { return Ok(None) };
        let Some(Js::Obj(fields)) = Js::parse(&page) else {
            return Err(failed("reading the chat's history", "not a JSON object"));
        };
        let mut history = History {
            process: Js::Null,
            turns: vec![],
            has_more: false,
            total: 0,
            revision: 0,
            seen: None,
        };
        for (name, value) in fields {
            match (name.as_str(), value) {
                ("process", value) => history.process = value,
                ("turns", Js::Arr(turns)) => history.turns = turns,
                ("hasMore", Js::Bool(more)) => history.has_more = more,
                ("totalTurns", Js::Num(total)) => history.total = total as i32,
                ("historyRevision", Js::Num(revision)) => history.revision = revision as i64,
                ("seenAt", Js::Str(seen)) => history.seen = Some(seen),
                _ => {}
            }
        }
        let pending = object(&history.process, "metadata")
            .is_some_and(|metadata| is_true(metadata, "initialTurnPending"));
        if pending && history.total == 0 {
            if light {
                // Reread a bounded page with its prompt; execution may have started.
                return Self::page(database, chat, workspace.unwrap_or(""), limit, before, false);
            }
            history.total = 1;
            if before.is_none_or(|before| before > 0) {
                history.turns.push(Js::obj(vec![
                    ("role", Js::str("user")),
                    ("content", history.process.prop("fullPrompt")),
                    ("timestamp", history.process.prop("startTime")),
                    ("turnIndex", Js::Num(0.0)),
                    ("timeline", Js::Arr(vec![])),
                ]));
            }
        }
        Ok(Some(history))
    }

    /// As [`Self::read`], back far enough to hold the reply each steered
    /// message went into.
    pub fn read_whole_replies(
        database: &Database,
        chat: &str,
        workspace: &str,
        limit: i64,
        before: Option<i64>,
    ) -> Read<Option<Self>> {
        let (mut extra, mut size) = (8, limit);
        loop {
            let history = Self::read(database, chat, workspace, size, before)?;
            let strayed = match &history {
                Some(page) => page.has_more && has_strayed_steer(&page.turns)?,
                None => false,
            };
            let wider = (limit + extra).min(MAX_PAGE_SIZE);
            if !strayed || extra > STEER_LOOKBACK || wider == size {
                return Ok(history);
            }
            size = wider;
            extra *= 2;
        }
    }

    /// Puts the reply as Node has it (`live`) into the stored one, which lags
    /// it. `false` when the two are not of one moment: the reply was saved, or
    /// its first text stored, after Node answered.
    pub fn with_live(&mut self, live: Option<&Js>) -> bool {
        let streaming =
            |turn: &&mut Js| text(turn, "role") == "assistant" && is_true(turn, "streaming");
        match (self.turns.iter_mut().rev().find(streaming), live) {
            (Some(turn), Some(live)) => {
                let fields = ["content", "timeline"].map(|key| (key, live.prop(key)));
                *turn = turn.spread(fields.into());
                true
            }
            (Some(turn), None) => text(turn, "content").is_empty(),
            (None, live) => live.is_none(),
        }
    }

    fn oldest(&self) -> Read<Option<i32>> {
        self.turns.first().map(turn_index).transpose()
    }

    fn next_page(&self) -> Read<String> {
        let oldest = self.oldest()?.filter(|_| self.has_more);
        Ok(oldest.map_or(String::new(), |oldest| oldest.to_string()))
    }
}

fn list_messages(
    database: &Database,
    req: &ListMessagesRequest,
) -> Result<ListMessagesResponse, Answer> {
    if req.pinned_only {
        return pinned_messages(database, req);
    }
    let before = match req.page_token.as_str() {
        "" => None,
        token => {
            Some(page_offset(token)? as i64)
        }
    };
    let full = req.view() == MessageView::Full;
    let default = if full { MAX_PAGE_SIZE } else { PAGE_SIZE };
    let limit = match req.page_size {
        size if size > 0 => i64::from(size).min(MAX_PAGE_SIZE),
        _ => default,
    };
    if full {
        return full_messages(database, req, limit, before);
    }
    let (id, workspace) = (&req.chat_id, &req.workspace_id);
    let history = History::read_whole_replies(database, id, workspace, limit, before)?;
    // Node looks for a chat that is not here in its queue.
    let history = history.ok_or(Answer::Decline)?;
    let mut messages = Chat::of(&req.chat_id, &history.process)?.messages(&history.turns)?;
    for message in &mut messages {
        add_file_edits(message, req.tool_output_max_bytes);
        limit_outputs(message, req.tool_output_max_bytes, &req.keep_tool_names);
        number_attachments(message, req.omit_attachment_data);
    }
    Ok(ListMessagesResponse {
        messages,
        next_page_token: history.next_page()?,
        ..Default::default()
    })
}

/// Every turn of the page as it is stored, with its message.
fn full_messages(
    database: &Database,
    req: &ListMessagesRequest,
    limit: i64,
    before: Option<i64>,
) -> Result<ListMessagesResponse, Answer> {
    let id = resolve(database, &req.chat_id, &req.workspace_id)?.0;
    let history = History::read(database, &id, &req.workspace_id, limit, before)?;
    let history = history.ok_or(Answer::Decline)?;
    let chat = Chat::of(&id, &history.process)?;
    let mut messages = Vec::with_capacity(history.turns.len());
    for (at, turn) in history.turns.iter().enumerate() {
        let previous = at.checked_sub(1).map(|at| &history.turns[at]);
        let mut message = chat.turn_message(turn, previous)?;
        message.turn = Some(whole_turn(chat.answered(turn)?.as_ref())?);
        messages.push(limited(message, req));
    }
    Ok(ListMessagesResponse {
        messages,
        next_page_token: history.next_page()?,
        oldest_turn_index: history.oldest()?,
        has_more: history.has_more,
        total_turns: history.total,
        history_revision: history.revision,
    })
}

/// The chat's pinned messages, newest pin first.
fn pinned_messages(
    database: &Database,
    req: &ListMessagesRequest,
) -> Result<ListMessagesResponse, Answer> {
    let (id, process) = resolve(database, &req.chat_id, &req.workspace_id)?;
    let turns = get_pinned_turns_json(database, &id)
        .map_err(|error| failed("reading the pinned messages", error))?;
    let Some(Js::Arr(turns)) = Js::parse(&turns) else {
        return Err(failed("reading the pinned messages", "not a JSON array"));
    };
    let chat = Chat::of(&id, &process)?;
    let mut messages = Vec::with_capacity(turns.len());
    for turn in &turns {
        let mut message = chat.turn_message(turn, None)?;
        message.pinned = true;
        message.pinned_at = pinned_at(turn)?;
        if req.view() == MessageView::Full {
            message.turn = Some(whole_turn(turn)?);
        }
        messages.push(limited(message, req));
    }
    Ok(ListMessagesResponse { messages, ..Default::default() })
}

/// A message of a FULL read as the caller capped it: its parts and its whole
/// turn, and without attachment bytes when asked.
fn limited(mut message: Message, req: &ListMessagesRequest) -> Message {
    let (max, keep) = (req.tool_output_max_bytes, &req.keep_tool_names);
    limit_outputs(&mut message, max, keep);
    if let Some(turn) = &mut message.turn {
        limit_turn_outputs(turn, max, keep);
    }
    if req.omit_attachment_data {
        number_attachments(&mut message, true);
    }
    message
}

fn resolve(database: &Database, id: &str, workspace: &str) -> Read<(String, Js)> {
    let head = resolve_with(id, workspace, |id| get_process_head_json(database, id, true));
    head?.ok_or(Answer::Decline)
}

/// The ids a chat may be stored under: its own, and that without the queue's
/// prefix, which a caller may have added.
pub fn stored_ids(id: &str) -> impl Iterator<Item = &str> {
    [Some(id), id.strip_prefix(QUEUE_PREFIX)].into_iter().flatten()
}

/// The id a chat is stored under and its record as `read` gives it; `None`
/// for a chat that is not there or is in another workspace.
pub fn resolve_with(
    id: &str,
    workspace: &str,
    read: impl Fn(&str) -> Result<Option<String>, SqliteError>,
) -> Read<Option<(String, Js)>> {
    for id in stored_ids(id) {
        let Some(record) = read(id).map_err(|error| failed("reading the chat", error))? else {
            continue;
        };
        let record = Js::parse(&record).ok_or_else(|| failed("reading the chat", "not JSON"))?;
        let own = record.get("metadata").and_then(|metadata| metadata.get("workspaceId"));
        if !workspace.is_empty() && own != Some(&Js::str(workspace)) {
            return Ok(None);
        }
        return Ok(Some((id.to_owned(), record)));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn js(json: &str) -> Js {
        Js::parse(json).unwrap()
    }

    #[test]
    fn the_live_reply_replaces_the_stored_one() {
        let stored = js(r#"[{"role":"assistant","content":"old","streaming":true,"timeline":[],"turnIndex":1},{"role":"user","content":"steer"}]"#);
        let Js::Arr(turns) = stored else { panic!("a list") };
        let mut history = History {
            process: Js::Null,
            turns,
            has_more: false,
            total: 2,
            revision: 0,
            seen: None,
        };
        let live = js(r#"{"content":"old new","timeline":[{"type":"content"}]}"#);
        assert!(history.with_live(Some(&live)));
        assert_eq!(
            history.turns[0].to_json(),
            r#"{"role":"assistant","content":"old new","streaming":true,"timeline":[{"type":"content"}],"turnIndex":1}"#
        );
        // Text stored after Node said that there was none.
        assert!(!history.with_live(None));
        // The reply was saved after Node sent it.
        history.turns[0] = js(r#"{"role":"assistant","content":"old new"}"#);
        assert!(!history.with_live(Some(&live)));
        assert!(history.with_live(None));
        history.turns[0] = js(r#"{"role":"assistant","content":"","streaming":true}"#);
        assert!(history.with_live(None));
    }
}
