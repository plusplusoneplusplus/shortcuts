//! ChatService's sessions of the GitHub Copilot CLI on this machine: the list
//! for a repo, and the import of one as a chat. Reading `~/.copilot` and
//! building the chat are `coc_native_core::cli_sessions`; the checks and the
//! sessions that already are chats follow coc's
//! `server/copilot-cli-sessions/index.ts`.
//!
//! Node hears of an imported chat after it is stored (`chat-changed`).

use std::collections::HashMap;
use std::sync::{Arc, Mutex, PoisonError};

use coc_api::v1::{
    CopilotCliSession, ImportCopilotCliSessionRequest, ImportCopilotCliSessionResponse,
    ListCopilotCliSessionsRequest, ListCopilotCliSessionsResponse,
};
use coc_base::paths::home_dir;
use coc_native_core::cli_sessions::import::NewChat;
use coc_native_core::cli_sessions::{
    default_session_state_dir, ListQuery, SessionIndex, SessionInfo,
};
use coc_native_core::dreams::now_millis;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::process_reads::ProcessFilter;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process::mark_seen;
use coc_native_core::store::process_ops::{get_all_processes_json, insert_process_json};
use coc_native_core::transcripts::is_safe_session_id;
use serde_json::json;

use super::project_service::{items, text, with_database, Known};
use super::{failed, Answer, Code, ConnectError, Registry};
use crate::chat_database::ChatDatabase;
use crate::chat_messages::values::timestamp;
use crate::chat_messages::Read;
use crate::rpc::{send_event, Upstream};

pub const LIST: &str = "coc.v1.ChatService/ListCopilotCliSessions";
pub const IMPORT: &str = "coc.v1.ChatService/ImportCopilotCliSession";

pub fn register(registry: &mut Registry, node: &Upstream, chats: &ChatDatabase) {
    let home = home_dir().unwrap_or_default();
    let copilot_home = std::env::var("COPILOT_HOME").ok();
    let folder = default_session_state_dir(copilot_home.as_deref(), &home.to_string_lossy());
    let sessions = Arc::new(Sessions {
        index: SessionIndex::new(folder),
        importing: Mutex::new(()),
        node: node.clone(),
        chats: chats.clone(),
    });
    let of = Arc::clone(&sessions);
    registry.register_unary(LIST, move |request| Arc::clone(&of).list(request));
    registry.register_unary(IMPORT, move |request| Arc::clone(&sessions).import(request));
}

struct Sessions {
    index: SessionIndex,
    /// Held by an import, so that two of one session make one chat.
    importing: Mutex<()>,
    node: Upstream,
    chats: ChatDatabase,
}

fn error(code: Code, message: impl Into<String>) -> Answer {
    ConnectError::new(code, message).into()
}

fn repo_root(known: &Known, repo_id: &str) -> Read<String> {
    let repo = known.get(repo_id);
    let repo = repo.ok_or_else(|| error(Code::NotFound, format!("no repo {repo_id}")))?;
    Ok(text(repo, "rootPath"))
}

/// The repo's chats that already stand for a Copilot session, by session id:
/// imports first, then the chats CoC ran on it. Per repo, so one session can
/// be imported into several.
fn chats_by_session(database: &Database, repo_id: &str) -> Read<HashMap<String, String>> {
    const READ: &str = "reading the repo's chats";
    let filter = ProcessFilter {
        workspace_id: Some(repo_id.to_owned()),
        exclude_conversation: true,
        ..Default::default()
    };
    let chats = get_all_processes_json(database, &filter, false);
    let chats = chats.map_err(|error| failed(READ, error))?;
    let chats = Js::parse(&chats).ok_or_else(|| failed(READ, "not JSON"))?;
    let mut by_session = HashMap::new();
    for chat in items(&chats) {
        let session = text(&chat.prop("metadata").prop("importedFrom"), "nativeSessionId");
        by_session.insert(session, text(chat, "id"));
    }
    for chat in items(&chats) {
        by_session.entry(text(chat, "sdkSessionId")).or_insert_with(|| text(chat, "id"));
    }
    by_session.remove("");
    Ok(by_session)
}

fn session(info: SessionInfo) -> CopilotCliSession {
    CopilotCliSession {
        session_id: info.id,
        title: info.title,
        folder: info.folder,
        branch: info.branch.unwrap_or_default(),
        created_at: info.created_at.map(|ms| timestamp(ms.trunc())),
        updated_at: Some(timestamp(info.updated_at.trunc())),
    }
}

/// Stores the chat with its turns, as read: opening it to import it is no
/// unread completion.
fn store_chat(database: &Database, chat: &Js) -> Read<()> {
    let seen = (text(chat, "id"), Some(text(chat, "endTime")));
    let turns = chat.prop("conversationTurns").to_json();
    let write = || {
        insert_process_json(database, &chat.to_json(), &turns)?;
        mark_seen(database, &[seen])
    };
    database.transaction(write).map_err(|error| failed("saving the chat", error))
}

impl Sessions {
    async fn list(
        self: Arc<Self>,
        req: ListCopilotCliSessionsRequest,
    ) -> Result<ListCopilotCliSessionsResponse, Answer> {
        if req.repo_id.is_empty() {
            return Err(error(Code::InvalidArgument, "repo_id is required"));
        }
        let chats = self.chats.clone();
        with_database(&chats, move |database, data_dir| {
            let query = ListQuery {
                root: repo_root(&Known::read(database, data_dir)?, &req.repo_id)?,
                hidden: chats_by_session(database, &req.repo_id)?.into_keys().collect(),
                repo_folder_only: req.repo_folder_only,
                query: req.query,
                offset: req.offset.into(),
                limit: req.page_size.into(),
            };
            let (sessions, total) = self.index.page(&query);
            Ok(ListCopilotCliSessionsResponse {
                sessions: sessions.into_iter().map(session).collect(),
                total: i32::try_from(total).unwrap_or(i32::MAX),
            })
        })
        .await
    }

    async fn import(
        self: Arc<Self>,
        req: ImportCopilotCliSessionRequest,
    ) -> Result<ImportCopilotCliSessionResponse, Answer> {
        if req.repo_id.is_empty() || req.session_id.is_empty() {
            return Err(error(Code::InvalidArgument, "repo_id and session_id are required"));
        }
        if !is_safe_session_id(&req.session_id) {
            return Err(error(Code::InvalidArgument, "invalid session id"));
        }
        // On its own task: a client that goes away must not leave a stored
        // chat that Node never hears of.
        let import = tokio::spawn(async move {
            let (node, chats) = (self.node.clone(), self.chats.clone());
            let work = move |database: &Database, data_dir| {
                let known = Known::read(database, data_dir)?;
                self.import_once(database, &repo_root(&known, &req.repo_id)?, &req)
            };
            let imported = with_database(&chats, work).await?;
            if imported.created {
                let body = json!({ "chatId": imported.chat_id, "change": "added" });
                send_event(&node, "chat-changed", &body).await;
            }
            Ok(imported)
        });
        import.await.map_err(|error| failed("importing the session", error))?
    }

    fn import_once(
        &self,
        database: &Database,
        root: &str,
        req: &ImportCopilotCliSessionRequest,
    ) -> Read<ImportCopilotCliSessionResponse> {
        let _one = self.importing.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(chat_id) = chats_by_session(database, &req.repo_id)?.remove(&req.session_id) {
            return Ok(ImportCopilotCliSessionResponse { chat_id, created: false });
        }
        let now = now_millis();
        let random = uuid::Uuid::new_v4().simple().to_string();
        let chat_id = format!("queue_{now}-{}", &random[..7]);
        let chat = NewChat {
            id: chat_id.clone(),
            workspace_id: req.repo_id.clone(),
            working_directory: Some(root.to_owned()),
            now: now as f64,
        };
        let chat = self.index.import(&req.session_id, &chat).ok_or_else(|| {
            let message =
                format!("Copilot CLI session {} has no readable history", req.session_id);
            error(Code::NotFound, message)
        })?;
        store_chat(database, &chat)?;
        Ok(ImportCopilotCliSessionResponse { chat_id, created: true })
    }
}
