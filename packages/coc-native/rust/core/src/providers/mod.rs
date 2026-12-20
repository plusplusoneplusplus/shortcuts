//! Git hosting providers: the Rust form of the `coc-git-providers` package.
//!
//! One provider-neutral API for pull requests and work items with GitHub and
//! Azure DevOps behind it, the connected-accounts model, and the factory that
//! picks a service from a git remote URL.
//!
//! - [`types`]: the canonical shapes (JSON-compatible with the old
//!   TypeScript, camelCase, ISO timestamps).
//! - [`error`]: [`ProviderError`], the one failure type.
//! - `github`, `ado`: the adapters, over the REST clients in
//!   [`crate::github`] and [`crate::ado`].
//! - `accounts`, `factory`, `token`: account resolution, remote parsing and
//!   service reuse, Azure CLI token reuse.

pub mod accounts;
pub mod ado;
pub mod dispatch;
pub mod error;
pub mod factory;
pub mod github;
pub mod identity;
pub mod service;
pub mod token;
pub mod types;
pub mod util;

pub use coc_base::CancellationToken;
pub use error::{ProviderError, ProviderResult};
pub use service::{Capabilities, PullRequestsService, WorkItemsService};
pub use types::*;
