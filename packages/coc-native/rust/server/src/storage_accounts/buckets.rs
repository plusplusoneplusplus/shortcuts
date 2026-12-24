//! Connecting a bucket at S3, Azure Storage or Google Cloud Storage: the form,
//! and its key in the system's secret store. The bucket itself is
//! `coc_native_core::cloud_storage::buckets`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;

use async_trait::async_trait;
use auth::{AppSecretStore, AppSecretStoreOptions, AuthError, Secret};
use coc_native_core::cloud_storage::buckets::{Bucket, BucketSettings, Service};
use coc_native_core::cloud_storage::{Storage, StorageError, StorageErrorKind, Stored};
use serde_json::{json, Value};
use url::Url;

use super::provider::{Connects, Field, Form, Provider, SignedIn, StorageApp};
use crate::credentials::uses_os_store;
use crate::teams_sign_in::browser::make_private;

const fn field(id: &'static str, name: &'static str) -> Field {
    Field { id, name, is_secret: false, is_optional: false, is_long: false }
}

const fn secret(id: &'static str, name: &'static str) -> Field {
    Field { is_secret: true, ..field(id, name) }
}

const fn optional(id: &'static str, name: &'static str) -> Field {
    Field { is_optional: true, ..field(id, name) }
}

const S3: &[Field] = &[
    field("bucket", "Bucket"),
    field("region", "Region"),
    field("accessKeyId", "Access key ID"),
    secret("secretAccessKey", "Secret access key"),
    optional("address", "Endpoint, if not the usual one"),
    optional("publicAddress", "Public address, if files open at another one"),
];
const AZURE: &[Field] = &[
    field("container", "Container"),
    field("accountName", "Storage account name"),
    secret("accountKey", "Account key"),
    optional("address", "Endpoint, if not the usual one"),
];
const GOOGLE: &[Field] = &[
    field("bucket", "Bucket"),
    Field { is_long: true, ..secret("serviceAccountKey", "Service account key (JSON file)") },
];

/// Needs nothing on the server: a person brings the key of their own bucket.
pub struct App {
    service: Service,
    /// The address of a stand-in for the service.
    mock: Option<String>,
}

impl App {
    pub fn new(service: Service) -> Self {
        Self { service, mock: None }
    }

    pub fn of_mock(service: Service, address: &str) -> Self {
        Self { service, mock: Some(address.to_owned()) }
    }
}

#[async_trait]
impl StorageApp for App {
    fn is_mock(&self) -> bool {
        self.mock.is_some()
    }

    async fn open(&self, folder: &Path) -> Result<Arc<dyn Provider>, String> {
        let denied = |error: AuthError| format!("Can't keep storage keys here ({:?})", error.code);
        let locks = folder.join("auth").join("buckets");
        make_private(&locks).await.map_err(denied)?;
        let keys = AppSecretStore::new(AppSecretStoreOptions {
            namespace: format!("buckets:{}", folder.display()),
            file: folder.join("storage-keys.json"),
            coordination_dir: locks,
            os_store: !self.is_mock() && uses_os_store(),
        });
        let (service, mock) = (self.service, self.mock.clone());
        Ok(Arc::new(Buckets { service, mock, keys: keys.map_err(denied)? }))
    }
}

/// One service's buckets.
struct Buckets {
    service: Service,
    mock: Option<String>,
    keys: AppSecretStore,
}

fn invalid(message: impl Into<String>) -> StorageError {
    StorageError::new(StorageErrorKind::Invalid, message)
}

/// Without a `/` at the end, so that an address is always the same.
fn address(answer: &str) -> Stored<String> {
    let url = Url::parse(answer).ok();
    let is_address = url.is_some_and(|url| {
        matches!(url.scheme(), "https" | "http")
            && url.query().is_none()
            && url.fragment().is_none()
    });
    if !is_address {
        return Err(invalid(format!("{answer} isn't an address such as https://example.com")));
    }
    Ok(answer.trim_end_matches('/').to_owned())
}

/// Google's key file: whose key it is, and what of it is needed, on one line.
fn service_account(file: &str) -> Stored<(String, String)> {
    let file: Value = serde_json::from_str(file).unwrap_or_default();
    let text = |name: &str| file[name].as_str().filter(|text| !text.is_empty());
    let (Some(email), Some(key)) = (text("client_email"), text("private_key")) else {
        return Err(invalid("That isn't the JSON key file of a Google service account"));
    };
    let id = text("private_key_id").unwrap_or_default();
    let needed = json!({ "client_email": email, "private_key": key, "private_key_id": id });
    Ok((email.to_owned(), needed.to_string()))
}

impl Buckets {
    /// Where the bucket is, and its key.
    fn read(
        &self,
        answers: &HashMap<String, String>,
        links_expire: bool,
    ) -> Stored<(BucketSettings, String)> {
        let answer =
            |id: &str| answers.get(id).map(|text| text.trim()).filter(|text| !text.is_empty());
        let missing = |field: &&Field| !field.is_optional && answer(field.id).is_none();
        if let Some(field) = self.fields().iter().find(missing) {
            return Err(invalid(format!("{} is missing", field.name)));
        }
        let given = |id: &str| answer(id).unwrap_or_default().to_owned();
        let (bucket, identity, key) = match self.service {
            Service::S3 => (given("bucket"), given("accessKeyId"), given("secretAccessKey")),
            Service::Azure => (given("container"), given("accountName"), given("accountKey")),
            Service::Google => {
                let (email, key) = service_account(&given("serviceAccountKey"))?;
                (given("bucket"), email, key)
            }
        };
        // Both become a part of an address.
        let is_name = |name: &str| {
            name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        };
        if !is_name(&bucket) || (self.service == Service::Azure && !is_name(&identity)) {
            return Err(invalid("A name has a character that it can't have; enter only the name"));
        }
        let at = answer("address").or(self.mock.as_deref()).map(address).transpose()?;
        let public = answer("publicAddress").filter(|_| !links_expire).map(address).transpose()?;
        let settings = BucketSettings {
            service: self.service,
            bucket,
            identity,
            region: answer("region").map(str::to_owned),
            address: at,
            public_address: public,
            links_expire,
        };
        Ok((settings, key))
    }

    /// The id that a bucket's key is kept under.
    fn key_id(&self, settings: &BucketSettings) -> String {
        format!("{}.{}", self.service.id(), settings.id())
    }
}

fn settings_of(credential: &Value) -> Result<BucketSettings, String> {
    serde_json::from_value(credential.clone())
        .map_err(|error| format!("Can't read how the bucket is connected: {error}"))
}

#[async_trait]
impl Provider for Buckets {
    fn id(&self) -> &'static str {
        self.service.id()
    }

    fn name(&self) -> &'static str {
        self.service.name()
    }

    fn connects(&self) -> Connects<'_> {
        Connects::Form(self)
    }

    async fn storage(&self, account: &str, credential: &Value) -> Stored<Storage> {
        let settings = settings_of(credential).map_err(invalid)?;
        let key = self.keys.read(&self.key_id(&settings)).await.map_err(|error| {
            let why = format!("Can't read the key of this bucket ({:?})", error.code);
            StorageError::new(StorageErrorKind::Unavailable, why)
        })?;
        let key = key.ok_or_else(|| {
            let why = "The key of this bucket is gone. Connect it again.";
            StorageError::new(StorageErrorKind::SignIn, why)
        })?;
        Ok(Arc::new(Bucket::new(account, settings, key.expose())?))
    }

    async fn forget(&self, credential: &Value) -> Result<(), String> {
        let id = self.key_id(&settings_of(credential)?);
        let deleted = self.keys.delete(&id).await;
        deleted.map_err(|error| format!("Can't delete the key ({:?})", error.code))
    }
}

#[async_trait]
impl Form for Buckets {
    fn fields(&self) -> &'static [Field] {
        match self.service {
            Service::S3 => S3,
            Service::Azure => AZURE,
            Service::Google => GOOGLE,
        }
    }

    async fn connect(
        &self,
        answers: &HashMap<String, String>,
        links_expire: bool,
    ) -> Stored<SignedIn> {
        let (settings, key) = self.read(answers, links_expire)?;
        Bucket::new("", settings.clone(), &key)?.check().await?;
        let saved = self.keys.save(&self.key_id(&settings), &Secret::new(key)).await;
        saved.map_err(|error| {
            let why = format!("The key can't be saved on this server ({:?})", error.code);
            StorageError::new(StorageErrorKind::Unavailable, why)
        })?;
        Ok(SignedIn { id: settings.id(), credential: json!(settings) })
    }
}
