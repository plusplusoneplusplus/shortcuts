//! N-API bindings for the Copilot CLI's sessions (`core::cli_sessions`).
//! `src/cli-sessions.ts` wraps them. Every read runs on a libuv worker.

use std::sync::Arc;

use coc_native_core::cli_sessions::import::NewChat;
use coc_native_core::cli_sessions::{
    default_session_state_dir, is_folder_within, ListQuery, SessionIndex, SessionInfo,
};
use coc_native_core::transcripts;
use napi::bindgen_prelude::AsyncTask;
use napi_derive::napi;

use crate::task::Blocking;

/// One session the Copilot CLI started on this machine.
#[napi(object)]
pub struct CopilotCliSession {
    pub id: String,
    /// The CLI's summary or name, else the first user message, on one line.
    pub title: String,
    /// Folder the session started in (its git root when known).
    pub folder: String,
    pub branch: Option<String>,
    /// Milliseconds since the epoch.
    pub created_at_ms: Option<f64>,
    pub updated_at_ms: f64,
}

impl From<SessionInfo> for CopilotCliSession {
    fn from(info: SessionInfo) -> Self {
        Self {
            id: info.id,
            title: info.title,
            folder: info.folder,
            branch: info.branch,
            created_at_ms: info.created_at,
            updated_at_ms: info.updated_at,
        }
    }
}

/// Which of a repo's sessions to list.
#[napi(object)]
pub struct CopilotCliSessionQuery {
    /// The repo's root folder.
    pub root: String,
    /// Sessions that already are chats of the repo.
    pub hidden: Vec<String>,
    /// Only sessions started in the root or below it.
    pub repo_folder_only: Option<bool>,
    /// Text the title or folder contains.
    pub query: Option<String>,
    pub offset: Option<i64>,
    /// 50 by default, at most 200.
    pub limit: Option<i64>,
}

#[napi(object)]
pub struct CopilotCliSessionPage {
    pub sessions: Vec<CopilotCliSession>,
    pub total: u32,
}

/// What the caller decides about an imported chat.
#[napi(object)]
pub struct CopilotCliNewChat {
    pub id: String,
    pub workspace_id: String,
    pub working_directory: Option<String>,
    pub now_ms: f64,
}

/// The sessions of one `session-state` folder. A session's files are read
/// again only when they change.
#[napi]
pub struct NativeCopilotCliSessions {
    index: Arc<SessionIndex>,
}

#[napi]
impl NativeCopilotCliSessions {
    #[napi(constructor)]
    pub fn new(session_state_dir: String) -> Self {
        Self { index: Arc::new(SessionIndex::new(session_state_dir)) }
    }

    /// One page of a repo's sessions, newest activity first.
    #[napi(ts_return_type = "Promise<CopilotCliSessionPage>")]
    pub fn list(
        &self,
        query: CopilotCliSessionQuery,
    ) -> AsyncTask<Blocking<CopilotCliSessionPage>> {
        let index = self.index.clone();
        AsyncTask::new(Blocking::new(move || {
            let (sessions, total) = index.page(&ListQuery {
                root: query.root,
                hidden: query.hidden.into_iter().collect(),
                repo_folder_only: query.repo_folder_only.unwrap_or(false),
                query: query.query.unwrap_or_default(),
                offset: query.offset.unwrap_or(0),
                limit: query.limit.unwrap_or(0),
            });
            Ok(CopilotCliSessionPage {
                sessions: sessions.into_iter().map(Into::into).collect(),
                total: total as u32,
            })
        }))
    }

    /// A session as a new idle chat (process JSON with ISO dates), or `null`
    /// when it has no readable history.
    #[napi(ts_return_type = "Promise<string | null>")]
    pub fn import_chat(
        &self,
        session_id: String,
        chat: CopilotCliNewChat,
    ) -> AsyncTask<Blocking<Option<String>>> {
        let index = self.index.clone();
        AsyncTask::new(Blocking::new(move || {
            let chat = NewChat {
                id: chat.id,
                workspace_id: chat.workspace_id,
                working_directory: chat.working_directory,
                now: chat.now_ms,
            };
            Ok(index.import(&session_id, &chat).map(|process| process.to_json()))
        }))
    }
}

/// `<copilot home>/session-state`; `copilot_home` is `COPILOT_HOME`.
#[napi]
pub fn copilot_session_state_dir(home: String, copilot_home: Option<String>) -> String {
    default_session_state_dir(copilot_home.as_deref(), &home)
}

/// Whether `folder` is `root` or inside it.
#[napi]
pub fn is_session_folder_within(folder: String, root: String) -> bool {
    is_folder_within(&folder, &root)
}

/// A session id is one safe path segment.
#[napi]
pub fn is_safe_copilot_session_id(id: String) -> bool {
    transcripts::is_safe_session_id(&id)
}
