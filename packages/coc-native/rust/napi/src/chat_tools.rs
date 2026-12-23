//! N-API bindings for `core::chat_tools` and `store::chat_layout`; wrapped by
//! `src/chat-tools.ts` and `src/chat-layout.ts`. The stores are synchronous on
//! the writer connection, so calls join an enclosing transaction; the side
//! note files are read and written on a worker.

use coc_native_core::chat_tools::{self, side_notes, thread_resolve};
use coc_native_core::ralph::json::Js;
use coc_native_core::store::chat_layout::{self, ChatLayout, LayoutError, PinItem};
use napi::bindgen_prelude::AsyncTask;
use napi::{Error, Result, Status};
use napi_derive::napi;

use crate::sqlite::{to_napi_error, NativeDatabaseHandle};
use crate::task::Blocking;

fn parse(json: &str) -> Result<Js> {
    Js::parse(json).ok_or_else(|| Error::new(Status::InvalidArg, "invalid JSON"))
}

fn stringify(value: &Js) -> String {
    value.stringify().unwrap_or_else(|| "null".into())
}

/// Runs one rule (`op` names it; see `chat_tools::run`).
#[napi]
pub fn chat_tool_run(op_json: String) -> Result<String> {
    chat_tools::run(&parse(&op_json)?).map(|answer| stringify(&answer)).map_err(Error::from_reason)
}

/// The line that names a turn's images in its prompt; empty without images.
#[napi]
pub fn chat_image_ids_block(images: Vec<String>) -> String {
    chat_tools::image_ids_block(&images)
}

/// An image to send on; `image` is its place in the chat's images.
#[napi(object)]
pub struct ChatImageAttachment {
    pub name: String,
    pub mime_type: String,
    pub size: f64,
    pub image: u32,
}

/// The chosen images of a chat, or why none of them can be sent.
#[napi(object)]
pub struct ChatImageChoice {
    pub attachments: Option<Vec<ChatImageAttachment>>,
    pub error: Option<String>,
}

#[napi]
pub fn chat_image_attachments(ids_json: String, images: Vec<String>) -> Result<ChatImageChoice> {
    let Js::Arr(ids) = parse(&ids_json)? else {
        return Err(Error::new(Status::InvalidArg, "expected a list of ids"));
    };
    Ok(match chat_tools::chat_image_attachments(&ids, &images) {
        Ok(found) => {
            let attachments = found.into_iter().map(|a| ChatImageAttachment {
                name: a.name,
                mime_type: a.mime_type,
                size: a.size as f64,
                image: a.image as u32,
            });
            ChatImageChoice { attachments: Some(attachments.collect()), error: None }
        }
        Err(error) => ChatImageChoice { attachments: None, error: Some(error) },
    })
}

/// Name of a chat's side note file.
#[napi]
pub fn side_note_file_name(process_id: String) -> String {
    side_notes::file_name(&process_id)
}

/// The side notes of one chat. Notes cross as JSON text.
#[napi]
pub struct NativeSideNotes {
    notes: side_notes::SideNotes,
}

#[napi]
impl NativeSideNotes {
    #[napi(constructor)]
    pub fn new(data_dir: String, workspace_id: String, process_id: String) -> Self {
        Self { notes: side_notes::SideNotes::new(&data_dir, &workspace_id, &process_id) }
    }

    fn work<T>(
        &self,
        job: impl FnOnce(side_notes::SideNotes) -> std::io::Result<T> + Send + 'static,
    ) -> AsyncTask<Blocking<T>>
    where
        Blocking<T>: napi::Task,
    {
        let notes = self.notes.clone();
        AsyncTask::new(Blocking::new(move || {
            job(notes).map_err(|error| Error::from_reason(error.to_string()))
        }))
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn list(&self) -> AsyncTask<Blocking<String>> {
        self.work(|notes| Ok(stringify(&Js::Arr(notes.list()))))
    }

    #[napi(ts_return_type = "Promise<string>")]
    pub fn add(
        &self,
        note_json: String,
        id: String,
        now: String,
    ) -> Result<AsyncTask<Blocking<String>>> {
        let note = parse(&note_json)?;
        Ok(self.work(move |notes| notes.add(&note, &id, &now).map(|note| stringify(&note))))
    }

    /// The note with the new turn, or `null` when it is gone or full.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn append_turn(
        &self,
        id: String,
        turn_json: String,
    ) -> Result<AsyncTask<Blocking<String>>> {
        let turn = parse(&turn_json)?;
        Ok(self
            .work(move |notes| Ok(stringify(&notes.append_turn(&id, &turn)?.unwrap_or(Js::Null)))))
    }

    #[napi(ts_return_type = "Promise<boolean>")]
    pub fn delete(&self, id: String) -> AsyncTask<Blocking<bool>> {
        self.work(move |notes| notes.delete(&id))
    }
}

/// A thread that asked to be resolved.
#[napi(object)]
pub struct ThreadResolveRequest {
    pub process_id: String,
    pub requested_at: String,
}

/// The pending `set_thread_resolved` requests.
#[napi]
pub struct NativeThreadResolveRequests {
    requests: thread_resolve::ThreadResolveRequests,
}

#[napi]
impl NativeThreadResolveRequests {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Result<Self> {
        let requests = thread_resolve::ThreadResolveRequests::new(database.database.clone());
        Ok(Self { requests: requests.map_err(to_napi_error)? })
    }

    #[napi]
    pub fn request(&self, process_id: String, at: String) -> Result<()> {
        self.requests.request(&process_id, &at).map_err(to_napi_error)
    }

    #[napi]
    pub fn cancel(&self, process_id: String) -> Result<bool> {
        self.requests.cancel(&process_id).map_err(to_napi_error)
    }

    #[napi]
    pub fn list(&self) -> Result<Vec<ThreadResolveRequest>> {
        let requests = self.requests.list().map_err(to_napi_error)?;
        Ok(requests
            .into_iter()
            .map(|(process_id, requested_at)| ThreadResolveRequest { process_id, requested_at })
            .collect())
    }
}

/// A chat folder.
#[napi(object)]
pub struct ChatFolder {
    pub id: String,
    pub name: String,
    pub color: String,
    pub sort_index: f64,
    pub created_at: String,
    pub updated_at: String,
}

fn folder(f: chat_layout::ChatFolder) -> ChatFolder {
    ChatFolder {
        id: f.id,
        name: f.name,
        color: f.color,
        sort_index: f.sort_index,
        created_at: f.created_at,
        updated_at: f.updated_at,
    }
}

/// A group of chats as the chat list shows it: pinned, filed, or both.
#[napi(object)]
pub struct ChatGroupState {
    #[napi(js_name = "type")]
    pub group_type: String,
    pub group_id: String,
    pub pinned_at: Option<String>,
    pub folder_id: Option<String>,
}

fn group(g: chat_layout::ChatGroup) -> ChatGroupState {
    ChatGroupState {
        group_type: g.group_type,
        group_id: g.group_id,
        pinned_at: g.pinned_at,
        folder_id: g.folder_id,
    }
}

/// What a deleted folder held.
#[napi(object)]
pub struct UnfiledChats {
    pub chats: Vec<String>,
    pub groups: Vec<ChatGroupState>,
}

/// One item of a pin order: a chat id, or a group's type and id.
#[napi(object)]
pub struct PinOrderItem {
    #[napi(js_name = "type")]
    pub group_type: Option<String>,
    pub id: String,
}

/// A chat and its new pin time.
#[napi(object)]
pub struct PinnedChat {
    pub id: String,
    pub pinned_at: String,
}

/// The chats a pin order moved, and every pinned group.
#[napi(object)]
pub struct PinOrderResult {
    pub chats: Vec<PinnedChat>,
    pub groups: Vec<ChatGroupState>,
}

/// The status is `InvalidArg` for bad input and `ObjectExpected` for an
/// unknown folder; the wrapper turns both into its own error.
fn refused(error: LayoutError) -> Error {
    match error {
        LayoutError::Invalid(message) => Error::new(Status::InvalidArg, message),
        LayoutError::NotFound(message) => Error::new(Status::ObjectExpected, message),
        LayoutError::Database(error) => to_napi_error(error),
    }
}

/// The chat folders, pinned and filed groups and pin order of each workspace.
#[napi]
pub struct NativeChatLayout {
    layout: ChatLayout,
}

#[napi]
impl NativeChatLayout {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle) -> Result<Self> {
        Ok(Self { layout: ChatLayout::new(database.database.clone()).map_err(refused)? })
    }

    #[napi]
    pub fn folders(&self, workspace_id: String) -> Result<Vec<ChatFolder>> {
        let folders = self.layout.folders(&workspace_id).map_err(refused)?;
        Ok(folders.into_iter().map(folder).collect())
    }

    #[napi]
    pub fn create_folder(
        &self,
        workspace_id: String,
        id: String,
        name: String,
        color: Option<String>,
        now: String,
    ) -> Result<ChatFolder> {
        self.layout
            .create_folder(&workspace_id, &id, &name, color.as_deref(), &now)
            .map(folder)
            .map_err(refused)
    }

    #[napi]
    pub fn update_folder(
        &self,
        workspace_id: String,
        id: String,
        name: Option<String>,
        color: Option<String>,
        sort_index: Option<f64>,
        now: String,
    ) -> Result<ChatFolder> {
        self.layout
            .update_folder(&workspace_id, &id, name.as_deref(), color.as_deref(), sort_index, &now)
            .map(folder)
            .map_err(refused)
    }

    #[napi]
    pub fn delete_folder(&self, workspace_id: String, id: String) -> Result<UnfiledChats> {
        let held = self.layout.delete_folder(&workspace_id, &id).map_err(refused)?;
        Ok(UnfiledChats { chats: held.chats, groups: held.groups.into_iter().map(group).collect() })
    }

    #[napi]
    pub fn groups(&self, workspace_id: String) -> Result<Vec<ChatGroupState>> {
        let groups = self.layout.groups(&workspace_id).map_err(refused)?;
        Ok(groups.into_iter().map(group).collect())
    }

    #[napi]
    pub fn pin_group(
        &self,
        workspace_id: String,
        group_type: String,
        group_id: String,
        pinned: bool,
        now: f64,
    ) -> Result<ChatGroupState> {
        self.layout
            .pin_group(&workspace_id, &group_type, &group_id, pinned, now as i64)
            .map(group)
            .map_err(refused)
    }

    #[napi]
    pub fn file_group(
        &self,
        workspace_id: String,
        group_type: String,
        group_id: String,
        folder_id: Option<String>,
        now: f64,
    ) -> Result<ChatGroupState> {
        self.layout
            .file_group(&workspace_id, &group_type, &group_id, folder_id.as_deref(), now as i64)
            .map(group)
            .map_err(refused)
    }

    #[napi]
    pub fn set_pin_order(
        &self,
        workspace_id: String,
        items: Vec<PinOrderItem>,
        now: f64,
    ) -> Result<PinOrderResult> {
        let items: Vec<PinItem> = items
            .into_iter()
            .map(|item| PinItem { group_type: item.group_type, id: item.id })
            .collect();
        let order =
            self.layout.set_pin_order(&workspace_id, &items, now as i64).map_err(refused)?;
        let chat = |(id, pinned_at)| PinnedChat { id, pinned_at };
        Ok(PinOrderResult {
            chats: order.chats.into_iter().map(chat).collect(),
            groups: order.groups.into_iter().map(group).collect(),
        })
    }

    #[napi]
    pub fn file_chat(
        &self,
        workspace_id: String,
        process_id: String,
        folder_id: Option<String>,
        now: String,
    ) -> Result<()> {
        self.layout
            .file_chat(&workspace_id, &process_id, folder_id.as_deref(), &now)
            .map_err(refused)
    }

    #[napi]
    pub fn folder_of(&self, workspace_id: String, process_id: String) -> Result<Option<String>> {
        self.layout.folder_of(&workspace_id, &process_id).map_err(refused)
    }
}
