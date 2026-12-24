//! The comments of a "Resolve with AI" turn. Its agent says with
//! `resolve_comment` which ones it dealt with; they are marked resolved once
//! the model has replied, and stay as they are when the turn failed or was
//! stopped ([`crate::turn_tools`]). Only for turns that run here: Node keeps
//! the list of its own (coc's `executors/resolve-comments-executor.ts`).

use coc_native_core::comments::stored::{StoredComments, StoredKind};
use coc_native_core::comments::JsJson;
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use serde::Deserialize;
use serde_json::{json, Value};

use super::{lock, AgentTools, ToolError, ToolResult};
use crate::rpc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InFile {
    #[serde(default)]
    ws_id: String,
    file_path: String,
    comment_ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InDiffs {
    #[serde(default)]
    ws_id: String,
    files: Vec<DiffFile>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiffFile {
    storage_key: String,
    comment_ids: Vec<String>,
}

/// What a turn was given to resolve, and what its agent marked.
pub struct Resolving {
    workspace: String,
    kind: StoredKind,
    /// Each comment with where it is stored.
    asked: Vec<(String, String)>,
    marked: Vec<String>,
}

impl Resolving {
    fn of(payload: &Value) -> Option<Self> {
        let context = &payload["context"];
        let place =
            |key: String, ids: Vec<String>| ids.into_iter().map(move |id| (id, key.clone()));
        let (workspace, kind, asked) = if context["resolveComments"].is_object() {
            let given = InFile::deserialize(&context["resolveComments"]).ok()?;
            let asked = place(given.file_path, given.comment_ids).collect();
            (given.ws_id, StoredKind::Task, asked)
        } else {
            let given = InDiffs::deserialize(&context["resolveDiffCommentsMulti"]).ok()?;
            let files = given.files.into_iter();
            let asked = files.flat_map(|file| place(file.storage_key, file.comment_ids)).collect();
            (given.ws_id, StoredKind::Diff, asked)
        };
        Some(Self { workspace, kind, asked, marked: Vec::new() })
    }

    /// The comments to mark, with where each is stored. An agent that marked
    /// none addressed them all.
    fn addressed(&self) -> Vec<(String, String)> {
        if self.marked.is_empty() {
            return self.asked.clone();
        }
        let stored = |id: &String| self.asked.iter().find(|(asked, _)| asked == id).cloned();
        self.marked.iter().filter_map(stored).collect()
    }
}

impl AgentTools {
    /// `turn` was given the comments that `payload` names.
    pub(crate) fn resolves(&self, turn: &str, payload: &Value) {
        if let Some(given) = Resolving::of(payload) {
            lock(&self.0.resolving).insert(turn.to_owned(), given);
        }
    }

    /// `comments.resolved`: the agent of `turn` dealt with the comment `id`.
    pub(super) fn mark_comment(&self, turn: &str, id: String) -> ToolResult {
        let mut resolving = lock(&self.0.resolving);
        let given = resolving
            .get_mut(turn)
            .ok_or_else(|| ToolError::new("this turn has no comments to resolve"))?;
        if !given.marked.contains(&id) {
            given.marked.push(id);
        }
        Ok(Js::Undef)
    }

    /// The turn is over: what is left to do with its comments.
    pub(crate) fn resolved(&self, turn: &str) -> Option<Resolving> {
        lock(&self.0.resolving).remove(turn)
    }

    /// Mark the comments the agent addressed resolved, and tell Node for the
    /// open pages. One that is gone is left out.
    pub(crate) async fn save_resolved(&self, given: Resolving) {
        let Resolving { kind, ref workspace, .. } = given;
        if workspace.is_empty() {
            return;
        }
        for (id, key) in given.addressed() {
            let (ws, at, comment) = (workspace.clone(), key.clone(), id.clone());
            let saved = self
                .database(move |database| {
                    let now = now_millis();
                    let status = JsJson::parse(r#"{"status":"resolved"}"#).expect("JSON");
                    let store = StoredComments::new(database.clone(), kind);
                    Ok(store.and_then(|store| {
                        store.update(&ws, &at, &comment, &status, &iso_from_millis(now), now)
                    }))
                })
                .await
                .and_then(|saved| saved.map_err(|error| ToolError::new(error.to_string())));
            let (event, body) = match (saved, kind) {
                (Ok(None), _) => continue,
                (Err(error), _) => {
                    eprintln!(
                        "[coc-server] comment {id} was not marked resolved: {}",
                        error.message
                    );
                    continue;
                }
                (Ok(Some(_)), StoredKind::Task) => {
                    ("file-comment-resolved", json!({ "filePath": key, "commentId": id }))
                }
                (Ok(Some(_)), StoredKind::Diff) => (
                    "diff-comment-changed",
                    json!({ "workspaceId": workspace, "storageKey": key, "action": "updated", "commentId": id }),
                ),
            };
            if let Ok(node) = self.node() {
                rpc::send_event(node, event, &body).await;
            }
        }
    }
}
