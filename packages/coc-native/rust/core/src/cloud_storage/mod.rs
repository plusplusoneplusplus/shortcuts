//! Sharing files through a person's own cloud storage.
//!
//! [`CloudStorage`] is what CoC needs of a provider: [`onedrive`], or a bucket
//! at S3, Azure Storage or Google Cloud Storage ([`buckets`]). [`shares`] shares artifacts through any of them and remembers what is
//! shared. Nothing here signs in: the caller hands over a [`TokenSource`].

use std::fmt;
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

pub mod buckets;
pub mod onedrive;
pub mod shares;

#[cfg(test)]
mod mocked;

/// Who can open a link. Every link only shows the file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Audience {
    /// Whoever has the link, without signing in.
    Anyone,
    /// The people in the account's organization.
    Organization,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    /// The provider's id of the link, to remove it with.
    pub id: String,
    pub url: String,
    pub audience: Audience,
    /// Milliseconds since the epoch. `None`: it works until it is removed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
}

/// Who an account belongs to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Owner {
    /// Their sign-in name, such as an e-mail address.
    pub login: String,
    pub name: String,
}

/// A file to store.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Upload {
    /// A title, which the provider turns into a name it accepts.
    pub title: String,
    /// Without its dot.
    pub extension: String,
    pub content_type: String,
    pub bytes: Vec<u8>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StorageErrorKind {
    /// The account has to sign in again.
    SignIn,
    /// The provider or the account's organization doesn't allow it.
    Forbidden,
    /// The file is gone.
    NotFound,
    /// The storage is full.
    Full,
    /// Too many requests; later it works again.
    Busy,
    /// The provider can't be reached or failed.
    Unavailable,
    /// What was asked can't be done.
    Invalid,
}

/// Why a provider didn't do something. The message is safe to show: it never
/// holds a token or a link.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StorageError {
    pub kind: StorageErrorKind,
    pub message: String,
}

impl StorageError {
    pub fn new(kind: StorageErrorKind, message: impl Into<String>) -> Self {
        Self { kind, message: message.into() }
    }
}

impl fmt::Display for StorageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for StorageError {}

pub type Stored<T> = Result<T, StorageError>;

/// Access tokens of one signed-in account.
#[async_trait]
pub trait TokenSource: Send + Sync {
    /// `renew` when the provider refused the last one.
    async fn token(&self, renew: bool) -> Stored<String>;
}

/// One account at a cloud storage provider. Files go to a folder of CoC's own.
#[async_trait]
pub trait CloudStorage: Send + Sync {
    /// The provider's id, such as `onedrive`.
    fn provider(&self) -> &'static str;

    /// The provider's id of the account.
    fn account(&self) -> &str;

    async fn owner(&self) -> Stored<Owner>;

    /// Who a link of this account can be for. The first one is the default.
    async fn audiences(&self) -> Stored<Vec<Audience>>;

    /// Whether its links end by themselves. A new one can be made then.
    fn links_expire(&self) -> bool {
        false
    }

    /// Whether a link shows Markdown as a document, and not its source.
    fn shows_markdown(&self) -> bool {
        true
    }

    /// Stores a new file next to any other of its name, and answers its id.
    async fn upload(&self, file: &Upload) -> Stored<String>;

    /// Changes a file's content. Its links stay the same.
    async fn replace(&self, file_id: &str, content_type: &str, bytes: &[u8]) -> Stored<()>;

    /// A link that shows the file to exactly `audience`, or an error.
    async fn create_link(&self, file_id: &str, audience: Audience) -> Stored<Link>;

    /// A link that is already gone is no error.
    async fn remove_link(&self, file_id: &str, link_id: &str) -> Stored<()>;

    /// A file that is already gone is no error.
    async fn delete(&self, file_id: &str) -> Stored<()>;
}

pub type Storage = Arc<dyn CloudStorage>;
