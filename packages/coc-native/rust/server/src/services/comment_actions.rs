//! `CommentService`'s work with the AI: Ask AI on a comment
//! (`CreateComment.ask_ai`) and `ResolveComments`. This front reads and
//! changes the comments and writes the prompts; Node talks to the model and
//! starts or messages the chat (`comments-ask-ai`, `comments-resolve-chat`
//! and `page-comments-send`, coc's `server/comments/front-registration.ts`).
//!
//! Each runs to its end even when the client leaves, so that an answer is
//! stored and sent comments are marked sent.

use std::collections::HashSet;
use std::future::Future;
use std::sync::{Arc, Mutex, PoisonError};

use bytes::Bytes;
use coc_api::v1::{CreateCommentRequest, ResolveCommentsRequest};
use coc_native_core::comments::ask_ai::{ask_ai_prompt, AskAiSubject};
use coc_native_core::comments::ops::Mutation;
use coc_native_core::comments::page_store::attachment_json;
use coc_native_core::comments::stored::{prepare_note_resolve, PreparedResolve, Refused};
use coc_native_core::comments::JsJson;
use coc_native_core::storage_snapshot::json::{utf16, ObjectBuilder};
use serde_json::{json, Value};

use super::comment_records::{invalid, struct_json, Fields, Kind, Named, Place, Target, WireComment};
use super::comment_service::{
    find, internal, now, refused, task_file, unread, unsaved, workspace_folder, Read, Service, Store,
};
use super::{failed, node_query_failed, Codec};
use crate::rpc::{query_and_wait, slow_query};

const DEFAULT_QUESTION: &str = "Please explain this section and suggest improvements.";

/// Run `work` to its end, whatever becomes of the request.
async fn finish<T: Send + 'static>(
    what: &str,
    work: impl Future<Output = Read<T>> + Send + 'static,
) -> Read<T> {
    tokio::spawn(work).await.unwrap_or_else(|error| Err(failed(what, error)))
}

/// Node's answer, or its `{ error, status }`.
fn answered(answer: Value) -> Read<Value> {
    let Some(error) = answer["error"].as_str() else { return Ok(answer) };
    let status = answer["status"].as_u64().and_then(|status| u16::try_from(status).ok());
    Err(refused(status.unwrap_or(400), error))
}

/// A chat in [`Service::sending`], until dropped.
struct Sending(Arc<Mutex<HashSet<String>>>, String);

impl Sending {
    fn start(chats: &Arc<Mutex<HashSet<String>>>, chat: String) -> Option<Sending> {
        let new = chats.lock().unwrap_or_else(PoisonError::into_inner).insert(chat.clone());
        new.then(|| Sending(chats.clone(), chat))
    }
}

impl Drop for Sending {
    fn drop(&mut self) {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).remove(&self.1);
    }
}

impl Service {
    /// Ask the AI about a comment and store its answer as a reply.
    pub(super) async fn ask_ai(&self, codec: Codec, req: CreateCommentRequest) -> Read<Bytes> {
        if req.parent_id.is_empty() {
            return Err(invalid("ask_ai needs parent_id"));
        }
        let at = Named::of(&req.parent_id)?;
        if at.reply_id.is_some() {
            return Err(invalid("a reply cannot have replies"));
        }
        at.check()?;
        let mut body = struct_json(req.data.unwrap_or_default());
        if !body.get("question").is_some_and(JsJson::truthy) {
            body.assign(&utf16("question"), JsJson::string(DEFAULT_QUESTION));
        }
        let service = self.clone();
        finish("asking the AI", async move { service.answer(codec, at, body).await }).await
    }

    async fn answer(&self, codec: Codec, at: Named, body: JsJson) -> Read<Bytes> {
        let named = at.clone();
        let prompt = move |store: &Store| {
            let comments = store.read(&named.place)?;
            let comment = find(&comments, &named.comment_id)
                .ok_or_else(|| refused(404, "Comment not found"))?;
            // One this front cannot answer goes to Node before the AI is asked.
            WireComment::of(&named.place, comment)?;
            let subject = match named.place.kind {
                Kind::Page => return Err(invalid("Page comments are sent to their chat")),
                Kind::Diff => AskAiSubject::Diff,
                Kind::File | Kind::Note | Kind::Artifact => AskAiSubject::Document,
            };
            Ok(ask_ai_prompt(subject, comment, &body))
        };
        let prompt = self.with_store(&at.place, prompt).await?;
        let answer = slow_query(&self.node, "comments-ask-ai", &json!({ "prompt": prompt }))
            .await
            .map_err(|error| node_query_failed("asking the AI", error))?;
        let answer = answered(answer)?;
        let text = answer["response"].as_str().ok_or_else(internal)?.to_owned();
        let reply_id = uuid::Uuid::new_v4().to_string();
        let reply = Mutation::AiReply { reply_id: reply_id.clone(), text: text.clone() };
        let parent = self.mutate(&at, reply).await?;
        let reply = parent.or_reply(&Some(reply_id))?;
        Ok(Fields::new(codec)
            .message(1, "comment", &reply)
            .message(2, "parent", &parent)
            .text(3, "answer", &text)
            .end())
    }

    /// Send comments to the AI: web page comments to their chat, the others to
    /// a new one.
    pub(super) async fn resolve(&self, codec: Codec, req: ResolveCommentsRequest) -> Read<Bytes> {
        let target = Target::of(req.target)?;
        target.check()?;
        let body = struct_json(req.data.unwrap_or_default());
        let service = self.clone();
        let result = finish("sending the comments", async move {
            match target.kind {
                Kind::Page => service.send_to_chat(target.place()?, body).await,
                Kind::Artifact => {
                    Err(invalid("Artifact comments are sent to their chat from the artifact panel"))
                }
                Kind::File | Kind::Diff | Kind::Note => service.start_chat(target, body).await,
            }
        });
        Ok(Fields::new(codec).object(1, "result", &result.await?).end())
    }

    async fn send_to_chat(&self, place: Place, body: JsJson) -> Read<JsJson> {
        let Some(_sending) = Sending::start(&self.sending, format!("{}/{}", place.ws, place.key))
        else {
            return Err(refused(409, "Comments are already being sent"));
        };
        let at = place.clone();
        let prepare = move |store: &Store| {
            let Store::Page(store) = store else { return Err(internal()) };
            let ids = match body.get("commentIds") {
                None => None,
                Some(JsJson::Arr(ids)) => Some(ids.as_slice()),
                Some(_) => return Err(invalid("commentIds must be a list")),
            };
            let prepared = store.prepare_send(&at.ws, &at.key, ids).map_err(unread)?;
            prepared.map_err(|r| refused(r.status, r.message))
        };
        let prepared = self.with_store(&place, prepare).await?;
        let attachments = prepared.attachments.iter().map(|(name, url)| {
            serde_json::from_str(&attachment_json(name, url).stringify()).map_err(|_| internal())
        });
        let attachments = attachments.collect::<Read<Vec<Value>>>()?;
        let message = json!({ "content": prepared.content, "attachments": attachments });
        let query =
            json!({ "workspaceId": place.ws, "processId": place.key, "message": message });
        let answer = query_and_wait(&self.node, "page-comments-send", &query).await;
        answered(answer.map_err(|e| node_query_failed("sending the comments", e))?)?;

        let (at, sent) = (place.clone(), prepared.sent);
        let total = sent.len();
        // One edited or answered while it was being sent stays open.
        let mark = move |store: &Store| {
            let Store::Page(store) = store else { return Err(internal()) };
            store.mark_sent(&at.ws, &at.key, &sent, &now()).map_err(unsaved)
        };
        self.with_store(&place, mark).await?;
        self.changed(&place, "updated", "").await;
        Ok(started(&place.key, Some(total)))
    }

    async fn start_chat(&self, target: Target, body: JsJson) -> Read<JsJson> {
        let (ws, kind) = (target.ws.clone(), target.kind);
        let place = target.at(target.key.clone().unwrap_or_default());
        if kind == Kind::Note {
            target.place()?;
        }
        let prepare = move |store: &Store| {
            let Target { ws, key, .. } = &target;
            let (prepared, folder) = match store {
                Store::Stored(store, database, data_dir) => {
                    let folder = workspace_folder(database, ws)?;
                    let file = folder.is_some().then_some(key.as_ref()).flatten();
                    let file = file.map(|key| task_file(data_dir, ws, key));
                    let prepared =
                        store.prepare_resolve(ws, key.as_deref(), file.as_deref(), &body);
                    (prepared.map_err(unread)?, folder)
                }
                Store::Notes(root, _) => {
                    let place = target.place()?;
                    let comments = store.read(&place)?;
                    let prepared = prepare_note_resolve(ws, &place.key, comments, &body);
                    (prepared, root.workspace_root.clone())
                }
                Store::Page(_) | Store::Artifacts(_) => return Err(internal()),
            };
            let refuse = |r: Refused| refused(r.status.unwrap_or(400), &r.message);
            Ok((prepared.map_err(refuse)?, folder))
        };
        let (PreparedResolve { run, total }, folder) = self.with_store(&place, prepare).await?;
        let query = json!({ "workspaceId": ws, "rootPath": folder, "run": run.stringify() });
        let answer = query_and_wait(&self.node, "comments-resolve-chat", &query).await;
        let answer = answered(answer.map_err(|e| node_query_failed("starting the chat", e))?)?;
        let task = answer["taskId"].as_str().ok_or_else(internal)?;
        Ok(started(task, (kind != Kind::File).then_some(total)))
    }
}

fn started(task: &str, total: Option<usize>) -> JsJson {
    ObjectBuilder::new()
        .set("taskId", Some(JsJson::string(task)))
        .set("totalCount", total.map(|total| JsJson::Num(total as f64)))
        .build()
}
