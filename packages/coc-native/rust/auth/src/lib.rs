//! Source-pinned authentication. Access tokens live only in memory.
//! Default features build the `auth` executable alongside this library.
//! Library consumers can disable default features to omit CLI dependencies.
//! See the crate README for lifecycle, storage and registration constraints.

pub mod claude;
mod contracts;
pub mod github;
pub mod microsoft;
pub mod oauth;
mod process;
mod storage;

pub use contracts::*;
pub use storage::{AuthSdkCredentialStore, CredentialStore, OsCredentialStore};
