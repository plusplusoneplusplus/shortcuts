//! The small reads of `chat_service` beside its chats: an attachment's bytes,
//! the prompts typed last in a project, and the runs that tie chats together.
//! Node's are in coc's `server/rpc/chat-service.ts` and `chat-groups.ts`.

use coc_api::v1::{
    Attachment, ChatGroup, ChatGroupMember, GetAttachmentRequest, GetAttachmentResponse,
    ListChatGroupsRequest, ListChatGroupsResponse, ListRecentPromptsRequest,
    ListRecentPromptsResponse,
};

use coc_native_core::ralph::json::Js;
use coc_native_core::schedules::js_trim;
use coc_native_core::shared_chat::attached_file_blocks;
use coc_native_core::sqlite::{Database, Parameters, Value};
use coc_native_core::store::prompt_history::recent_user_prompts;
use coc_native_core::store::task_group::GroupFilter;
use coc_native_core::store::task_group_domain::list_groups_json;
use prost_types::Timestamp;

use super::chat_service::History;
use super::{failed, Answer, Code, ConnectError};
use crate::chat_messages::values::{
    date_if_set, int32, is_true, items, number, text, unreadable, Read,
};
use crate::chat_messages::{attachments, timestamp, turn_index, units};
use crate::chats::GLOBAL_WORKSPACE;
use crate::json::json_struct;

const PROMPTS: i32 = 50;
const MAX_PROMPTS: i32 = 200;

fn not_found(what: String) -> Answer {
    ConnectError::new(Code::NotFound, format!("{what} not found")).into()
}

/// The turn a message comes from; `t<n>.<k>` is a later section of the reply
/// of turn n.
fn turn_of(message: &str) -> Option<i64> {
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    let id = message.strip_prefix('t')?;
    let (turn, section) = id.split_once('.').unwrap_or((id, "0"));
    (digits(turn) && digits(section)).then(|| turn.parse().ok()).flatten()
}

pub fn attachment(database: &Database, req: &GetAttachmentRequest) -> Read<GetAttachmentResponse> {
    let index =
        turn_of(&req.message_id).ok_or_else(|| not_found(format!("message {}", req.message_id)))?;
    let history = History::read(database, &req.chat_id, "", 1, Some(index + 1))?
        .ok_or_else(|| not_found(format!("chat {}", req.chat_id)))?;
    let missing =
        || not_found(format!("attachment {} of message {}", req.attachment_id, req.message_id));
    let turn = history.turns.last().ok_or_else(missing)?;
    if i64::from(turn_index(turn)?) != index || text(turn, "role") != "user" {
        return Err(missing());
    }
    let attachments = attachments(turn)?;
    let at = (0..attachments.len()).find(|at| format!("a{}", at + 1) == req.attachment_id);
    let at = at.ok_or_else(missing)?;
    let content = text(turn, "content");
    let context = text(turn, "attachmentContext");
    let context = if !context.is_empty() && content.ends_with(context) { context } else { "" };
    let blocks = attached_file_blocks(&units(context));
    // The images come first; they have their bytes.
    let images = attachments.len() - blocks.len();
    let found = attachments.into_iter().nth(at).ok_or_else(missing)?;
    let mut found = Attachment { id: req.attachment_id.clone(), ..found };
    if let Some(file_index) = at.checked_sub(images).filter(|at| *at < blocks.len()) {
        found.data = file_data(database, &req.chat_id, index, file_index)?.ok_or_else(missing)?;
    }
    Ok(GetAttachmentResponse { attachment: Some(found) })
}

pub(super) fn file_data(
    database: &Database,
    chat: &str,
    turn: i64,
    file: usize,
) -> Read<Option<Vec<u8>>> {
    let row = database.prepare(
        "SELECT data FROM conversation_file_data WHERE process_id = ? AND turn_index = ? AND file_index = ?",
    ).get(&Parameters::Positional(vec![
        Value::Text(chat.to_owned()), Value::Integer(turn), Value::Integer(file as i64),
    ])).map_err(|error| failed("reading the attachment", error))?;
    Ok(row.and_then(|mut row| match row.remove("data") {
        Some(Value::Blob(data)) => Some(data),
        _ => None,
    }))
}

pub fn recent_prompts(
    database: &Database,
    req: &ListRecentPromptsRequest,
) -> Read<ListRecentPromptsResponse> {
    let limit = if req.limit >= 1 { req.limit.min(MAX_PROMPTS) } else { PROMPTS };
    let prompts = recent_user_prompts(database, &req.project_id, i64::from(limit))
        .map_err(|error| failed("reading the recent prompts", error))?;
    Ok(ListRecentPromptsResponse { prompts })
}

pub fn groups(database: &Database, req: &ListChatGroupsRequest) -> Read<ListChatGroupsResponse> {
    let workspace = match req.project_id.as_str() {
        "" => GLOBAL_WORKSPACE,
        project => project,
    };
    let filter = GroupFilter {
        group_type: Some(js_trim(&req.r#type).to_owned()).filter(|kind| !kind.is_empty()),
        include_hidden: req.include_hidden,
        ..Default::default()
    };
    let groups = list_groups_json(database, workspace, &filter)
        .map_err(|error| failed("reading the chat groups", error))?;
    let Some(Js::Arr(groups)) = Js::parse(&groups) else {
        return Err(failed("reading the chat groups", "not a JSON list"));
    };
    Ok(ListChatGroupsResponse { groups: groups.iter().map(group).collect::<Read<_>>()? })
}

fn time(record: &Js, key: &str) -> Read<Option<Timestamp>> {
    Ok(date_if_set(record, key)?.map(timestamp))
}

fn group(record: &Js) -> Read<ChatGroup> {
    let owned = |key: &str| text(record, key).to_owned();
    let members: Vec<_> = items(record, "children")?.iter().map(member).collect::<Read<_>>()?;
    let extra = match record.get("extra") {
        Some(extra @ Js::Obj(fields)) => (!fields.is_empty()).then(|| json_struct(extra)),
        Some(_) => return Err(unreadable("extra")),
        None => None,
    };
    Ok(ChatGroup {
        id: owned("groupId"),
        project_id: owned("workspaceId"),
        r#type: owned("type"),
        title: owned("title"),
        status: owned("status"),
        hidden: is_true(record, "hidden"),
        origin_chat_id: owned("originProcessId"),
        created_at: time(record, "createdAt")?,
        updated_at: time(record, "updatedAt")?,
        completed_at: time(record, "completedAt")?,
        member_count: members.len() as i32,
        members,
        extra,
    })
}

fn member(link: &Js) -> Read<ChatGroupMember> {
    let owned = |key: &str| text(link, key).to_owned();
    Ok(ChatGroupMember {
        role: owned("role"),
        chat_id: owned("processId"),
        task_id: owned("taskId"),
        item_key: owned("itemKey"),
        member_index: number(link, "memberIndex").map(|n| int32("memberIndex", n)).transpose()?,
        linked_at: time(link, "linkedAt")?,
    })
}

#[cfg(test)]
mod tests {
    use super::turn_of;

    #[test]
    fn a_message_id_names_its_turn() {
        assert_eq!(turn_of("t12"), Some(12));
        assert_eq!(turn_of("t3.2"), Some(3));
        for other in ["", "t", "12", "t1.", "t1.2.3", "t-1", "t+1", "side"] {
            assert_eq!(turn_of(other), None, "{other}");
        }
    }
}
