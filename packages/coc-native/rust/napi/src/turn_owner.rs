//! Turn owners (`coc_base::turn_owner`): which process runs each agent
//! provider's chat turns.

use coc_base::turn_owner::process_turn_owners;
use napi::bindgen_prelude::{Error, Result};
use napi_derive::napi;

/// One provider and the process that runs its turns (`node` or `server`).
#[napi(object)]
pub struct TurnOwnerEntry {
    pub provider: String,
    pub owner: String,
}

/// Every provider's turn owner, read once per process from
/// `COC_TURN_OWNER_<PROVIDER>`. Throws on a value other than `node` or
/// `server`, or a switch no provider has.
#[napi]
pub fn turn_owners() -> Result<Vec<TurnOwnerEntry>> {
    let owners = process_turn_owners().map_err(|e| Error::from_reason(e.to_string()))?;
    Ok(owners
        .iter()
        .map(|(provider, owner)| TurnOwnerEntry {
            provider: provider.as_str().into(),
            owner: owner.as_str().into(),
        })
        .collect())
}
