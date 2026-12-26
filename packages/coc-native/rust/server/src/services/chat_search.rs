//! `SearchChats` of `chat_service`: the chats whose title, messages or preview
//! match, or with `messages_only` every matching message.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use coc_api::v1::{
    Chat, ChatListDetail, ChatSearchResult, ListChatsRequest, SearchChatsRequest, SearchChatsResponse,
};
use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::js_trim;
use coc_native_core::sqlite::process_search::{
    search_chat_titles, search_conversations, SearchFilter, SearchHit, SearchPage,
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
            let all = ListChatsRequest {
                all_projects: req.project_id.is_empty(),
                project_id: req.project_id.clone(),
                include_done: true,
                ..Default::default()
            };
            let rows = reads.rows(&store, &all, &context)?;
            let filter =
                SearchFilter { limit: most as i64 * HITS_PER_RESULT, ..Default::default() };
            let hits = search(&store.database, query, &filter)?.results;
            Ok(best(&rows, js_trim(query), hits, most))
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

/// One result a chat, with its workspace: matching titles first, then
/// messages, best first, then previews.
fn best(
    rows: &[(Chat, String)],
    query: &str,
    hits: Vec<SearchHit>,
    most: usize,
) -> (Vec<ChatSearchResult>, Vec<String>) {
    let by_id: HashMap<&str, usize> =
        rows.iter().enumerate().map(|(at, (chat, _))| (chat.id.as_str(), at)).collect();
    let titles = rows.iter().enumerate().filter_map(|(at, (chat, _))| {
        Some((at, String::new(), around(&chat.title, query)?))
    });
    let messages = hits.into_iter().filter_map(|hit| {
        let at = *by_id.get(hit.process_id.as_str())?;
        Some((at, format!("t{}", hit.turn_index), from_marked(&hit.snippet)))
    });
    let previews = rows.iter().enumerate().filter_map(|(at, (chat, _))| {
        Some((at, String::new(), around(&chat.preview, query)?))
    });
    let mut seen = HashSet::new();
    titles
        .chain(messages)
        .chain(previews)
        .filter(|(at, ..)| seen.insert(*at))
        .take(most)
        .map(|(at, message, found)| {
            let (chat, workspace) = &rows[at];
            (result(chat.clone(), message, found), workspace.clone())
        })
        .unzip()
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
    // In one workspace, chats whose title or prompt matches come first, even when no message does. Only the first
    // page carries them, so paging on does not repeat them.
    let titled: Vec<SearchHit> = match (&filter.workspace_id, filter.offset) {
        (Some(workspace), 0) if req.since.is_none() && req.until.is_none() => {
            search_chat_titles(database, &req.query, workspace, filter.limit)
                .map_err(|error| failed("searching the chat titles", error))?
                .into_iter()
                .filter(|hit| filter.statuses.is_empty() || filter.statuses.contains(&hit.process_status))
                .filter(|hit| filter.process_type.as_ref().map_or(true, |kind| *kind == hit.process_type))
                .collect()
        }
        _ => Vec::new(),
    };
    Ok(SearchChatsResponse {
        total: page.total as i32,
        results: titled.into_iter().chain(page.results).map(message).collect::<Read<_>>()?,
    })
}
