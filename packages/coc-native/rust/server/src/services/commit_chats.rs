//! The chats bound to commits: `GitService/Run`'s `bind_chat`, `unbind_chat`,
//! `rebind_chat` and `fresh_chat`, as coc's `server/git/commit-chat-ops.ts`
//! does them. The bindings are rows of the chat database, so Node answers while
//! it owns that. Node hears of a chat that changed (`chat-changed`).

use coc_api::v1::run_request::Op;
use coc_api::v1::RunResponse;
use coc_native_core::providers::util::iso_from_millis;
use coc_native_core::ralph::json::Js;
use coc_native_core::server_git::git_rules::is_commit_hash;
use coc_native_core::sqlite::Database;
use coc_native_core::store::chat_bindings::{BoundTo, ChatBindings};
use coc_native_core::store::process_ops::{get_process_head_json, update_process_json};
use serde_json::json;

use super::git_run::now_ms;
use super::git_service::invalid;
use super::pull_request_state::{archive_bound_chat, bare, bound_chat};
use super::{failed, Answer, Code, ConnectError};
use crate::chat_database::ChatDatabase;
use crate::chat_messages::Read;
use crate::rpc::{send_event, Upstream};

pub(super) fn is_of_chat(op: &Op) -> bool {
    matches!(op, Op::BindChat(_) | Op::UnbindChat(_) | Op::RebindChat(_) | Op::FreshChat(_))
}

/// What an operation answers, and the chat it changed.
struct Done {
    chat_id: String,
    changed: Option<String>,
}

/// Runs an operation of [`is_of_chat`] on the registered repo `repo_id`.
pub(super) async fn run(
    database: Database,
    node: &Upstream,
    repo_id: String,
    op: Op,
) -> Result<RunResponse, Answer> {
    let done = tokio::task::spawn_blocking(move || change(&database, &repo_id, op)).await;
    let done = done.map_err(chat_failed)??;
    if let Some(chat) = done.changed {
        let body = json!({ "chatId": chat, "change": "updated" });
        send_event(node, "chat-changed", &body).await;
    }
    Ok(RunResponse { success: true, chat_id: done.chat_id, ..Default::default() })
}

fn change(database: &Database, repo: &str, op: Op) -> Read<Done> {
    let bindings = ChatBindings::new(database.clone(), BoundTo::Commit);
    let (mut chat_id, mut changed) = (String::new(), None);
    match op {
        Op::BindChat(op) => {
            check(&op.sha, "commitHash")?;
            if op.chat_id.is_empty() {
                return Err(invalid("Missing or invalid field: taskId"));
            }
            let now = iso_from_millis(now_ms());
            bindings.bind(repo, &op.sha, &op.chat_id, &now).map_err(chat_failed)?;
            chat_id = op.chat_id;
        }
        Op::UnbindChat(sha) => {
            check(&sha, "commitHash")?;
            bindings.unbind(repo, &sha).map_err(chat_failed)?;
        }
        Op::RebindChat(op) => {
            check(&op.old_sha, "oldHash")?;
            check(&op.new_sha, "newHash")?;
            // One step, so the binding and the commit its chat shows never differ.
            let step = || rebind(database, &bindings, repo, &op.old_sha, &op.new_sha);
            (chat_id, changed) = database.transaction_with(step).map_err(chat_failed)??;
        }
        Op::FreshChat(sha) => {
            check(&sha, "commitHash")?;
            let archived = archive_bound_chat(database, &bindings, repo, &sha, chat_failed)?;
            if let Some((task_id, chat)) = archived {
                (chat_id, changed) = (task_id, Some(chat));
            }
        }
        _ => return Err(Answer::Decline),
    }
    Ok(Done { chat_id, changed })
}

/// Moves a binding, and the commit its chat is about, to the hash an amend or a
/// rebase gave it. Answers the bound id, and the chat's when it still exists.
fn rebind(
    database: &Database,
    bindings: &ChatBindings,
    repo: &str,
    old: &str,
    new: &str,
) -> Read<(String, Option<String>)> {
    let moved = bindings.rebind(repo, old, new).map_err(chat_failed)?;
    let bound = bindings.get(repo, new).map_err(chat_failed)?.filter(|_| moved);
    let task_id =
        bound.ok_or_else(|| ConnectError::new(Code::NotFound, "Binding not found"))?.task_id;
    let Some(chat) = bound_chat(database, &bare(&task_id)).map_err(chat_failed)? else {
        return Ok((task_id, None));
    };
    let head = get_process_head_json(database, &chat, true).map_err(chat_failed)?;
    let head = head.and_then(|head| Js::parse(&head)).ok_or_else(|| chat_failed("not JSON"))?;
    let mut metadata = Js::Obj(head.prop("metadata").spread_entries());
    if matches!(metadata.prop("type"), Js::Undef | Js::Null) {
        metadata.set("type", head.prop("type"));
    }
    let mut commit = vec![("commitHash", Js::str(new))];
    let before = metadata.prop("commitChat");
    // The message counts only with the hash it belongs to.
    if matches!(before.prop("commitHash"), Js::Str(hash) if !hash.is_empty()) {
        if let Js::Str(message) = before.prop("commitMessage") {
            commit.extend((!message.is_empty()).then(|| ("commitMessage", Js::Str(message))));
        }
    }
    metadata.set("commitChat", Js::obj(commit));
    let updates = Js::obj(vec![("metadata", metadata)]).stringify().unwrap_or_default();
    update_process_json(database, &chat, &updates, &["metadata".to_owned()])
        .map_err(chat_failed)?;
    Ok((task_id, Some(chat)))
}

fn check(hash: &str, field: &str) -> Read<()> {
    match is_commit_hash(hash) {
        true => Ok(()),
        false => Err(invalid(&format!("Missing or invalid field: {field}"))),
    }
}

fn chat_failed(error: impl std::fmt::Display) -> Answer {
    failed("the commit's chat", error)
}
