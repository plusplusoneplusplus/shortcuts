//! `ProjectService`'s chat list of one repo or project: folders, pinned and
//! filed chat groups, the pin order and what was read, as coc's
//! `server/rpc/chat-list-service.ts` answers them. The rules and the tables
//! are `store::chat_layout`'s. Node hears of each change
//! (`chat-list-changed`), so that the open pages read the list again.

use std::collections::HashMap;

use coc_api::v1::pinned_item::Item;
use coc_api::v1::{
    ChatFolder, ChatGroupPlacement, ChatList, CreateChatFolderRequest, CreateChatFolderResponse,
    DeleteChatFolderRequest, DeleteChatFolderResponse, GetChatListRequest, GetChatListResponse,
    PinnedItem, UpdateChatFolderRequest, UpdateChatFolderResponse, UpdateChatGroupPlacementRequest,
    UpdateChatGroupPlacementResponse, UpdateChatListRequest, UpdateChatListResponse,
};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::repos::pr_review_state::date_parse;
use coc_native_core::schedules::iso_from_ms;
use coc_native_core::sqlite::Database;
use coc_native_core::store::chat_layout::{self as layout, ChatLayout, LayoutError, PinItem};
use coc_native_core::store::process::{get_seen_map, get_unseen_count, mark_seen};
use coc_native_core::store::workspace::get_workspace_row;
use prost_types::{FieldMask, Timestamp};
use serde_json::json;

use super::project_changes::invalid;
use super::project_service::with_database;
use super::{failed, Answer, Code, ConnectError, Registry};
use crate::chat_database::ChatDatabase;
use crate::chat_messages::{timestamp, Read};
use crate::rpc::{send_event, Upstream};

pub fn register(registry: &mut Registry, node: &Upstream, chats: &ChatDatabase) {
    let of = chats.clone();
    registry.register_unary("coc.v1.ProjectService/GetChatList", move |req| {
        let of = of.clone();
        async move { with_database(&of, move |database, _| get(database, req)).await }
    });
    macro_rules! change {
        ($method:literal, $change:expr) => {
            let (of, node) = (chats.clone(), node.clone());
            registry.register_unary(concat!("coc.v1.ProjectService/", $method), move |req| {
                let (of, node) = (of.clone(), node.clone());
                async move {
                    let answer = with_database(&of, move |database, _| $change(database, req));
                    let answer = answer.await?;
                    send_event(&node, "chat-list-changed", &json!({})).await;
                    Ok(answer)
                }
            });
        };
    }
    change!("CreateChatFolder", create_folder);
    change!("UpdateChatFolder", update_folder);
    change!("DeleteChatFolder", delete_folder);
    change!("UpdateChatGroupPlacement", place_group);
    change!("UpdateChatList", update);
}

pub(super) fn refused(error: LayoutError) -> Answer {
    match error {
        LayoutError::Invalid(message) => invalid(message),
        LayoutError::NotFound(message) => ConnectError::new(Code::NotFound, message).into(),
        LayoutError::Database(error) => broken(error),
    }
}

fn broken(error: coc_native_core::sqlite::Error) -> Answer {
    failed("the chat list", error)
}

/// The layout, once the repo or project `scope` is known to exist.
fn layout_of(database: &Database, scope: &str) -> Read<ChatLayout> {
    if scope.is_empty() {
        return Err(invalid("a workspace id is required"));
    }
    if get_workspace_row(database, scope).map_err(broken)?.is_none() {
        let message = format!("workspace {scope} not found");
        return Err(ConnectError::new(Code::NotFound, message).into());
    }
    ChatLayout::new(database.clone()).map_err(refused)
}

/// `checkUpdateMask`: the fields a request changes, of those it may.
pub(super) fn checked(mask: Option<FieldMask>, updatable: &[&str]) -> Read<Vec<String>> {
    let paths = mask.unwrap_or_default().paths;
    let unknown = paths.iter().map(String::as_str).filter(|path| !updatable.contains(path));
    let unknown: Vec<&str> = unknown.collect();
    match (paths.is_empty(), unknown.is_empty()) {
        (true, _) => Err(invalid("can't update nothing")),
        (_, false) => Err(invalid(format!("can't update {}", unknown.join(", ")))),
        _ => Ok(paths),
    }
}

fn now() -> String {
    iso_from_millis(now_millis())
}

/// A stored time.
fn time(iso: &str) -> Read<Timestamp> {
    let ms = date_parse(iso);
    if ms.is_nan() {
        return Err(failed("reading the chat list", format!("{iso} is not a time")));
    }
    Ok(timestamp(ms))
}

fn folder(folder: layout::ChatFolder) -> Read<ChatFolder> {
    Ok(ChatFolder {
        created_at: Some(time(&folder.created_at)?),
        updated_at: Some(time(&folder.updated_at)?),
        id: folder.id,
        name: folder.name,
        color: folder.color,
        sort_index: folder.sort_index,
    })
}

fn group(group: layout::ChatGroup) -> Read<ChatGroupPlacement> {
    Ok(ChatGroupPlacement {
        r#type: group.group_type,
        id: group.group_id,
        pinned_at: group.pinned_at.as_deref().map(time).transpose()?,
        folder_id: group.folder_id.unwrap_or_default(),
    })
}

fn chat_list(database: &Database, scope: String) -> Read<ChatList> {
    let seen = get_seen_map(database, &scope).map_err(broken)?;
    let read_at = seen.into_iter().map(|(chat, at)| Ok((chat, time(&at)?)));
    let read_at = read_at.collect::<Read<HashMap<_, _>>>()?;
    let unread = get_unseen_count(database, &scope).map_err(broken)?;
    Ok(ChatList { scope_id: scope, read_at, unread_count: unread as i32 })
}

fn get(database: &Database, req: GetChatListRequest) -> Read<GetChatListResponse> {
    let layout = layout_of(database, &req.scope_id)?;
    let folders = layout.folders(&req.scope_id).map_err(refused)?;
    let groups = layout.groups(&req.scope_id).map_err(refused)?;
    Ok(GetChatListResponse {
        folders: folders.into_iter().map(folder).collect::<Read<_>>()?,
        groups: groups.into_iter().map(group).collect::<Read<_>>()?,
        chat_list: Some(chat_list(database, req.scope_id)?),
    })
}

fn create_folder(
    database: &Database,
    req: CreateChatFolderRequest,
) -> Read<CreateChatFolderResponse> {
    let wanted = req.folder.unwrap_or_default();
    let id = format!("folder-{}", uuid::Uuid::new_v4());
    let created = layout_of(database, &req.scope_id)?
        .create_folder(&req.scope_id, &id, &wanted.name, Some(&wanted.color), &now())
        .map_err(refused)?;
    Ok(CreateChatFolderResponse { folder: Some(folder(created)?) })
}

fn update_folder(
    database: &Database,
    req: UpdateChatFolderRequest,
) -> Read<UpdateChatFolderResponse> {
    let paths = checked(req.update_mask, &["name", "color", "sort_index"])?;
    let has = |field: &str| paths.iter().any(|path| path == field);
    let wanted = req.folder.filter(|folder| !folder.id.is_empty());
    let wanted = wanted.ok_or_else(|| invalid("folder.id is required"))?;
    let updated = layout_of(database, &req.scope_id)?
        .update_folder(
            &req.scope_id,
            &wanted.id,
            has("name").then_some(&*wanted.name),
            has("color").then_some(&*wanted.color),
            has("sort_index").then_some(wanted.sort_index),
            &now(),
        )
        .map_err(refused)?;
    Ok(UpdateChatFolderResponse { folder: Some(folder(updated)?) })
}

fn delete_folder(
    database: &Database,
    req: DeleteChatFolderRequest,
) -> Read<DeleteChatFolderResponse> {
    let layout = layout_of(database, &req.scope_id)?;
    let held = layout.delete_folder(&req.scope_id, &req.id).map_err(refused)?;
    let bare = |group: layout::ChatGroup| ChatGroupPlacement {
        r#type: group.group_type,
        id: group.group_id,
        ..Default::default()
    };
    Ok(DeleteChatFolderResponse {
        unfiled_chat_ids: held.chats,
        unfiled_groups: held.groups.into_iter().map(bare).collect(),
    })
}

fn place_group(
    database: &Database,
    req: UpdateChatGroupPlacementRequest,
) -> Read<UpdateChatGroupPlacementResponse> {
    let paths = checked(req.update_mask, &["pinned", "folder_id"])?;
    let wanted = req.group.filter(|group| !group.r#type.is_empty() && !group.id.is_empty());
    let wanted = wanted.ok_or_else(|| invalid("group.type and group.id are required"))?;
    let (scope, kind, id) = (&*req.scope_id, &*wanted.r#type, &*wanted.id);
    let layout = layout_of(database, scope)?;
    let mut placed = layout::ChatGroup::default();
    if paths.iter().any(|path| path == "pinned") {
        let pinned = wanted.pinned_at.is_some();
        placed = layout.pin_group(scope, kind, id, pinned, now_millis()).map_err(refused)?;
    }
    if paths.iter().any(|path| path == "folder_id") {
        let folder = Some(&*wanted.folder_id).filter(|folder| !folder.is_empty());
        placed = layout.file_group(scope, kind, id, folder, now_millis()).map_err(refused)?;
    }
    Ok(UpdateChatGroupPlacementResponse { group: Some(group(placed)?) })
}

fn update(database: &Database, req: UpdateChatListRequest) -> Read<UpdateChatListResponse> {
    let paths = checked(req.update_mask, &["pin_order", "read_at"])?;
    if req.scope_id.is_empty() {
        return Err(invalid("scope_id is required"));
    }
    let mut pinned = Vec::new();
    if paths.iter().any(|path| path == "pin_order") {
        let item = |item: PinnedItem| match item.item {
            Some(Item::ChatId(id)) => Ok(PinItem { group_type: None, id }),
            Some(Item::Group(group)) => {
                Ok(PinItem { group_type: Some(group.r#type), id: group.id })
            }
            None => Err(invalid("each pin_order item needs chat_id or group")),
        };
        let items = req.pin_order.into_iter().map(item).collect::<Read<Vec<_>>>()?;
        let order = layout_of(database, &req.scope_id)?
            .set_pin_order(&req.scope_id, &items, now_millis())
            .map_err(refused)?;
        for (chat, at) in order.chats {
            let item = Some(Item::ChatId(chat));
            pinned.push(PinnedItem { item, pinned_at: Some(time(&at)?) });
        }
        for held in order.groups {
            let mut placed = group(held)?;
            placed.folder_id.clear();
            let pinned_at = placed.pinned_at.take();
            pinned.push(PinnedItem { item: Some(Item::Group(placed)), pinned_at });
        }
    }
    if paths.iter().any(|path| path == "read_at") {
        let seen = |(chat, at): (String, Timestamp)| {
            let ms = at.seconds as f64 * 1000.0 + (f64::from(at.nanos) / 1e6).round();
            let at = iso_from_ms(ms).map_err(|_| invalid("read_at is not a valid time"))?;
            Ok((chat, Some(at)))
        };
        let seen = req.read_at.into_iter().map(seen).collect::<Read<Vec<_>>>()?;
        mark_seen(database, &seen).map_err(broken)?;
    }
    Ok(UpdateChatListResponse { chat_list: Some(chat_list(database, req.scope_id)?), pinned })
}
