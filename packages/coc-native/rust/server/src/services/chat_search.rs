//! `SearchChats` of `chat_service`: the chats whose title, messages or last
//! message match, in every workspace or one, or with `messages_only` every
//! matching message.
//!
//! Titles and last messages are matched in SQL (`search_titles`) and messages
//! by the full-text index; only the chats found are read, never every chat.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use coc_api::v1::{Chat, ChatListDetail, ChatSearchResult, SearchChatsRequest, SearchChatsResponse};
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::js_trim;
use coc_native_core::sqlite::process_search::{
    search_conversations, search_titles, ChatText, SearchFilter, SearchHit, SearchPage,
};
use coc_native_core::sqlite::Database;

use super::chat_reads::{blocking, complete, node_parts, Asked, ChatReads, Context, Parts};
use super::chat_records::{iso, statuses};
use super::{failed, Answer};
use crate::chat_messages::values::{date_if_set, Read};
use crate::chat_messages::timestamp;
use crate::snippets::{around, from_marked, Snippet};

const LIMIT: i32 = 20;
const MAX_LIMIT: i32 = 100;
const MESSAGES_LIMIT: i32 = 50;
const MAX_MESSAGES_LIMIT: i32 = 200;
/// Matching messages read for each chat that can be answered.
const HITS_PER_RESULT: i64 = 5;
/// Chats whose title may match read for each chat that can be answered.
const TITLE_CANDIDATES: i64 = 2;

fn limit(asked: i32, default: i32, most: i32) -> i32 {
    if asked > 0 { asked.min(most) } else { default }
}

fn search(database: &Database, query: &str, filter: &SearchFilter) -> Read<SearchPage> {
    search_conversations(database, query, filter)
        .map_err(|error| failed("searching the messages", error))
}

fn result(chat: Chat, message_id: String, found: Snippet) -> ChatSearchResult {
    ChatSearchResult {
        chat: Some(chat),
        message_id,
        snippet: found.text,
        highlights: found.highlights,
        ..Default::default()
    }
}

/// A matching message, its chat with only what the search read.
fn message(hit: SearchHit) -> Read<ChatSearchResult> {
    let prompt = hit.prompt_preview.unwrap_or_default();
    let generated = hit.process_title.unwrap_or_default();
    let started = Js::obj(vec![("at", Js::str(hit.start_time))]);
    let chat = Chat {
        id: hit.process_id,
        title: if generated.is_empty() { prompt.clone() } else { generated.clone() },
        created_at: date_if_set(&started, "at")?.map(timestamp),
        detail: Some(ChatListDetail {
            r#type: hit.process_type,
            status: hit.process_status,
            prompt_preview: prompt,
            workspace_id: hit.workspace_id,
            generated_title: generated,
            ..Default::default()
        }),
        ..Default::default()
    };
    Ok(ChatSearchResult {
        turn_index: hit.turn_index as i32,
        role: hit.role,
        rank: hit.rank,
        ..result(chat, format!("t{}", hit.turn_index), from_marked(&hit.snippet))
    })
    .map(|found| ChatSearchResult { raw_snippet: hit.snippet, ..found })
}

impl ChatReads {
    pub async fn search(
        self: Arc<Self>,
        req: SearchChatsRequest,
    ) -> Result<SearchChatsResponse, Answer> {
        if js_trim(&req.query).is_empty() {
            return Ok(SearchChatsResponse::default());
        }
        let store = self.store()?;
        if req.messages_only {
            return blocking(move || messages(&store.database, req)).await;
        }
        let context = Context::ask(&self.node, &[], Parts::Row).await?;
        let reads = Arc::clone(&self);
        let (mut results, workspaces) = blocking(move || {
            let query = req.query.as_str();
            let most = limit(req.limit, LIMIT, MAX_LIMIT) as usize;
            let workspace = Some(req.project_id.as_str()).filter(|id| !id.is_empty());
            let database = &store.database;
            let titles = candidates(database, query, ChatText::Title, workspace, most)?;
            let filter = SearchFilter {
                workspace_id: workspace.map(str::to_owned),
                limit: most as i64 * HITS_PER_RESULT,
                ..Default::default()
            };
            let hits = search(database, query, &filter)?.results;
            let mut ids: Vec<String> = titles.clone();
            ids.extend(hits.iter().map(|hit| hit.process_id.clone()));
            let mut rows = reads.rows_of(&store, &unique(ids), &context)?;
            let mut found = best(&rows, js_trim(query), &titles, &hits, &[], most);
            // A last message is looked at only when titles and messages
            // leave room.
            if found.len() < most {
                let previews = candidates(database, query, ChatText::Preview, workspace, most)?;
                let more: Vec<String> =
                    previews.iter().filter(|id| !rows.contains_key(*id)).cloned().collect();
                rows.extend(reads.rows_of(&store, &more, &context)?);
                found = best(&rows, js_trim(query), &titles, &hits, &previews, most);
            }
            let found: (Vec<ChatSearchResult>, Vec<String>) = found.into_iter().unzip();
            Ok(found)
        })
        .await?;
        let chats = || results.iter().filter_map(|result| result.chat.as_ref());
        let asked: Vec<Asked> =
            chats().zip(&workspaces).map(|(chat, at)| Asked::of(&chat.id, at)).collect();
        let (parts, _) = node_parts(&self.node, &asked, Parts::Row).await?;
        for (chat, part) in results.iter_mut().filter_map(|found| found.chat.as_mut()).zip(parts) {
            complete(chat, part);
        }
        Ok(SearchChatsResponse { results, total: 0 })
    }
}

/// Chats read by id, with their workspace.
type Rows = HashMap<String, (Chat, String)>;

/// The chats whose title (or last message) may contain the query, newest
/// first; a few more than are shown, as SQL finds some the snippet doesn't.
fn candidates(
    database: &Database,
    query: &str,
    within: ChatText,
    workspace: Option<&str>,
    most: usize,
) -> Read<Vec<String>> {
    search_titles(database, query, within, workspace, most as i64 * TITLE_CANDIDATES)
        .map_err(|error| failed("searching the titles", error))
}

fn unique(ids: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    ids.into_iter().filter(|id| seen.insert(id.clone())).collect()
}

/// One result a chat, with its workspace: matching titles first, newest
/// first, then messages, best first, then last messages.
fn best(
    rows: &Rows,
    query: &str,
    titles: &[String],
    hits: &[SearchHit],
    previews: &[String],
    most: usize,
) -> Vec<(ChatSearchResult, String)> {
    let titles = titles.iter().filter_map(|id| {
        let (chat, _) = rows.get(id)?;
        Some((id, String::new(), around(&chat.title, query)?, None))
    });
    let messages = hits.iter().filter(|hit| rows.contains_key(&hit.process_id)).map(|hit| {
        let message = format!("t{}", hit.turn_index);
        (&hit.process_id, message, from_marked(&hit.snippet), Some(hit))
    });
    let previews = previews.iter().filter_map(|id| {
        let (chat, _) = rows.get(id)?;
        Some((id, String::new(), around(&chat.preview, query)?, None))
    });
    let mut seen = HashSet::new();
    titles
        .chain(messages)
        .chain(previews)
        .filter(|(id, ..)| seen.insert(*id))
        .take(most)
        .map(|(id, message, found, hit)| {
            let (chat, workspace) = &rows[id];
            let found = match hit {
                Some(hit) => ChatSearchResult {
                    turn_index: hit.turn_index as i32,
                    role: hit.role.clone(),
                    rank: hit.rank,
                    raw_snippet: hit.snippet.clone(),
                    ..result(chat.clone(), message, found)
                },
                None => result(chat.clone(), message, found),
            };
            (found, workspace.clone())
        })
        .collect()
}

fn messages(database: &Database, req: SearchChatsRequest) -> Read<SearchChatsResponse> {
    let filter = SearchFilter {
        workspace_id: Some(req.workspace_id).filter(|id| !id.is_empty()),
        statuses: statuses(&req.status_in),
        process_type: Some(req.r#type).filter(|kind| !kind.is_empty()),
        since: req.since.as_ref().map(iso).transpose()?,
        until: req.until.as_ref().map(iso).transpose()?,
        limit: i64::from(limit(req.limit, MESSAGES_LIMIT, MAX_MESSAGES_LIMIT)),
        offset: i64::from(req.offset.max(0)),
        include_archived: false,
        earlier_in: None,
    };
    let page = search(database, &req.query, &filter)?;
    Ok(SearchChatsResponse {
        total: page.total as i32,
        results: page.results.into_iter().map(message).collect::<Read<_>>()?,
    })
}
