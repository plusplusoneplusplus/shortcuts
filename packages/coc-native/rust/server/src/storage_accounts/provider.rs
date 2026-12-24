//! What a cloud storage provider brings, besides its
//! [`CloudStorage`](coc_native_core::cloud_storage::CloudStorage): how people
//! connect it. A new one implements these traits, and is offered by adding
//! it to [`apps`](super::apps).

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use coc_native_core::cloud_storage::{Storage, Stored};
use serde_json::Value;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

/// A provider that this server is set up for, such as with the id of an app.
#[async_trait]
pub trait StorageApp: Send + Sync {
    /// Whether it plays the provider. Its accounts are kept apart from real
    /// ones.
    fn is_mock(&self) -> bool;

    /// `folder` is where the credentials go that the system's store doesn't
    /// take.
    async fn open(&self, folder: &Path) -> Result<Arc<dyn Provider>, String>;
}

/// The errors are for the person, and never hold a secret.
#[async_trait]
pub trait Provider: Send + Sync {
    /// The one its `CloudStorage` answers too.
    fn id(&self) -> &'static str;

    /// What people call it.
    fn name(&self) -> &'static str;

    fn connects(&self) -> Connects<'_>;

    /// The storage of an account, which CoC calls `account`.
    async fn storage(&self, account: &str, credential: &Value) -> Stored<Storage>;

    /// Deletes the credential.
    async fn forget(&self, credential: &Value) -> Result<(), String>;
}

/// How people connect an account.
pub enum Connects<'a> {
    SignIn(&'a dyn SignInPage),
    Form(&'a dyn Form),
}

/// People sign in at the provider's page.
#[async_trait]
pub trait SignInPage: Send + Sync {
    async fn sign_in(&self) -> Result<Asked, String>;
}

/// People enter where their storage is, and a key to it.
#[async_trait]
pub trait Form: Send + Sync {
    fn fields(&self) -> &'static [Field];

    /// Keeps the key once it turned out to work. `answers` are by a field's id.
    async fn connect(
        &self,
        answers: &HashMap<String, String>,
        links_expire: bool,
    ) -> Stored<SignedIn>;
}

pub struct Field {
    pub id: &'static str,
    pub name: &'static str,
    pub is_secret: bool,
    pub is_optional: bool,
    /// The text of a file.
    pub is_long: bool,
}

/// A sign-in that waits for the person.
pub struct Asked {
    /// The page they sign in at.
    pub page: String,
    /// The code they enter there. `None`: that page shows one instead, which
    /// they enter in CoC.
    pub user_code: Option<String>,
    /// Milliseconds since the epoch. The sign-in then ends by itself.
    pub expires_at: u64,
    pub waiting: Box<dyn Waiting>,
}

#[async_trait]
pub trait Waiting: Send {
    /// Ends when the person signed in, declined or took too long, or soon
    /// after `cancel`. `code` is the one they entered in CoC.
    async fn finish(
        self: Box<Self>,
        code: oneshot::Receiver<String>,
        cancel: &CancellationToken,
    ) -> Result<SignedIn, String>;
}

pub struct SignedIn {
    /// Always the same for an account, and no other has it.
    pub id: String,
    /// What the provider finds the credential with. It goes in a plain file, so
    /// it must hold no secret.
    pub credential: Value,
}
