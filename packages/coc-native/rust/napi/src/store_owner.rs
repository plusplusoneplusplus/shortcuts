//! Store owners (`coc_base::store_owner`): which process opens each store.

use coc_base::store_owner::{process_store_owners, StoreId};
use napi::bindgen_prelude::{Error, Result, Status};
use napi_derive::napi;

/// One store and the process that opens it (`node` or `server`).
#[napi(object)]
pub struct StoreOwnerEntry {
    pub id: String,
    pub owner: String,
}

fn store_id(id: &str) -> Result<StoreId> {
    StoreId::parse(id)
        .ok_or_else(|| Error::new(Status::InvalidArg, format!("unknown store id `{id}`")))
}

/// Every store's owner, read once per process from `COC_STORE_OWNER_<ID>`.
/// Throws on a value other than `node` or `server`.
#[napi]
pub fn store_owners() -> Result<Vec<StoreOwnerEntry>> {
    let owners = process_store_owners().map_err(|e| Error::from_reason(e.to_string()))?;
    Ok(owners
        .iter()
        .map(|(id, owner)| StoreOwnerEntry { id: id.as_str().into(), owner: owner.as_str().into() })
        .collect())
}

/// Throw unless this (Node) process may open store `id` itself.
#[napi]
pub fn assert_node_may_open_store(id: String) -> Result<()> {
    node_may_open(store_id(&id)?)
}

/// The guard every store constructor bound here runs before opening.
pub(crate) fn node_may_open(id: StoreId) -> Result<()> {
    let owners = process_store_owners().map_err(|e| Error::from_reason(e.to_string()))?;
    owners.check_node_may_open(id).map_err(|reason| Error::new(Status::GenericFailure, reason))
}
