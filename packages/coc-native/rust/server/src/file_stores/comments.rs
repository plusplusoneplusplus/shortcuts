//! Web page comments (`COC_STORE_OWNER_COMMENTS`).

use coc_base::store_owner::StoreId;
use coc_native_core::comments::page_service;
use coc_native_core::comments::JsJson;

use crate::file_store::{invalid, FileStore};
use crate::internal::{ChannelError, ErrorCode};

pub fn store() -> FileStore {
    FileStore::new(StoreId::Comments, &page_service::OPS, |data_dir, op, args| {
        let args = JsJson::parse(args).map_err(|_| invalid("args must be JSON text"))?;
        page_service::call(data_dir, op, &args)
            .map(|answer| answer.stringify())
            .map_err(|message| ChannelError::new(ErrorCode::Internal, message))
    })
}
