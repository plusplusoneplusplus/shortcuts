//! Schedule files (`COC_STORE_OWNER_SCHEDULES`).

use coc_base::store_owner::StoreId;
use coc_native_core::schedules::store_service;

use crate::file_store::FileStore;

pub fn store() -> FileStore {
    FileStore::new(StoreId::Schedules, &store_service::OPS, |data_dir, op, args| {
        Ok(store_service::call_json(data_dir, op, args))
    })
}
