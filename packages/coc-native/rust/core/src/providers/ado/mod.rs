//! Azure DevOps pull requests and work items: the Rust form of
//! `coc-git-providers/src/ado`.
//!
//! - [`AdoPullRequests`] implements [`PullRequestsService`](crate::providers::PullRequestsService).
//! - [`AdoWorkItems`] implements [`WorkItemsService`](crate::providers::WorkItemsService).
//!
//! The bearer token is a plain `String`; the signed-in user's id is an
//! [`AdoCurrentUserId`] (fixed, or resolved lazily by an async closure).

mod adapter;
mod contracts;
mod rest;
mod service;
mod work_items;

pub use adapter::{
    ado_build_id_from_url, map_ado_auto_merge, map_policy_check, pick_ado_failed_log_record,
    AdoCurrentUserId, AdoPullRequests,
};
pub(crate) use rest::GIT_AREA_ID;
pub use work_items::AdoWorkItems;

#[cfg(test)]
pub(crate) mod tests;
#[cfg(test)]
mod tests_adapter;
#[cfg(test)]
mod tests_review;
#[cfg(test)]
mod tests_service;
#[cfg(test)]
mod tests_work_items;
