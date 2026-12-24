//! N-API bindings for `store::chat_pads`; wrapped by `src/chat-pads.ts`. Pads
//! cross as JSON text, and refused input as `{ "invalid": message }`.

use coc_native_core::ralph::json::Js;
use coc_native_core::store::chat_pads::{ChatPads, PadError};
use napi::Result;
use napi_derive::napi;

use crate::sqlite::{to_napi_error, NativeDatabaseHandle};

fn answer(done: std::result::Result<Js, PadError>) -> Result<String> {
    match done {
        Ok(value) => Ok(value.to_json()),
        Err(PadError::Invalid(message)) => {
            Ok(Js::obj(vec![("invalid", Js::Str(message))]).to_json())
        }
        Err(PadError::Database(error)) => Err(to_napi_error(error)),
    }
}

/// The Chat Pads of the chats in one data folder.
#[napi]
pub struct NativeChatPads {
    pads: ChatPads,
}

#[napi]
impl NativeChatPads {
    #[napi(constructor)]
    pub fn new(database: &NativeDatabaseHandle, data_dir: String) -> Result<Self> {
        let pads = ChatPads::new(database.database.clone(), data_dir).map_err(to_napi_error)?;
        Ok(Self { pads })
    }

    #[napi]
    pub fn get(&self, workspace_id: String, process_id: String) -> Result<String> {
        answer(self.pads.get(&workspace_id, &process_id))
    }

    #[napi]
    pub fn set_value(
        &self,
        workspace_id: String,
        process_id: String,
        key: String,
        value: String,
        editor: String,
    ) -> Result<String> {
        let (key, value) = (Js::Str(key), Js::Str(value));
        answer(self.pads.set_value(&workspace_id, &process_id, &key, value, &editor))
    }

    /// `edit` is JSON: `{ rows, note, expectedRevision }`.
    #[napi]
    pub fn replace(
        &self,
        workspace_id: String,
        process_id: String,
        edit: String,
    ) -> Result<String> {
        let edit = Js::parse(&edit).unwrap_or(Js::Null);
        answer(self.pads.replace(&workspace_id, &process_id, &edit))
    }

    #[napi]
    pub fn delete(&self, workspace_id: String, process_id: String) -> Result<()> {
        self.pads.delete(&workspace_id, &process_id).map_err(to_napi_error)
    }
}
