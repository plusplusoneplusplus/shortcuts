//! A bucket at Amazon S3 (or a service with its API), Azure Storage or Google
//! Cloud Storage. `object_store` signs the requests and the links.
//!
//! A bucket knows no people, so whoever has a link can open the file: either
//! with a signature that ends, in a bucket that stays private, or for as long as
//! the file is there, in a bucket whose files anyone may read. CoC never changes
//! a bucket's settings; [`Bucket::check`] says when they don't fit.

use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use hmac::{Hmac, Mac};
use http::{Method, StatusCode};
use http_body_util::{BodyExt, Full};
use object_store::aws::AmazonS3Builder;
use object_store::azure::MicrosoftAzureBuilder;
use object_store::client::{
    HttpClient, HttpConnector, HttpError, HttpErrorKind, HttpRequest, HttpResponse,
    HttpResponseBody, HttpService,
};
use object_store::gcp::GoogleCloudStorageBuilder;
use object_store::path::Path;
use object_store::signer::Signer;
use object_store::{
    Attribute, Attributes, ClientOptions, ObjectStore, PutOptions, RetryConfig, RetryError,
};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use url::Url;

use super::onedrive::file_name;
use super::StorageErrorKind as Kind;
use super::{Audience, CloudStorage, Link, Owner, StorageError, Stored, Upload};

/// Enough for the largest artifact on a slow connection.
const TIMEOUT: Duration = Duration::from_secs(180);
/// The longest that S3 and Google sign a link for.
pub const LINK_LIFE: Duration = Duration::from_secs(7 * 24 * 60 * 60);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Service {
    S3,
    Azure,
    Google,
}

impl Service {
    pub fn id(self) -> &'static str {
        match self {
            Self::S3 => "s3",
            Self::Azure => "azure",
            Self::Google => "google",
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::S3 => "Amazon S3",
            Self::Azure => "Azure Storage",
            Self::Google => "Google Cloud Storage",
        }
    }
}

/// Which bucket, and how its links are. Holds no secret.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BucketSettings {
    pub service: Service,
    /// Azure calls it a container.
    pub bucket: String,
    /// Whose key it is: S3's access key id, Azure's storage account, or the
    /// e-mail address of Google's service account.
    pub identity: String,
    /// Only S3 has one.
    pub region: Option<String>,
    /// Where the service is, if not at its usual address.
    pub address: Option<String>,
    /// Where anyone can read the files, if that is another address.
    pub public_address: Option<String>,
    /// Links are signed and end, instead of being the public address.
    pub links_expire: bool,
}

impl BucketSettings {
    /// The same for the same bucket, whatever the key.
    pub fn id(&self) -> String {
        let place = match (&self.address, self.service) {
            (Some(address), Service::Azure) => format!("{address}/{}/", self.identity),
            (Some(address), _) => format!("{address}/"),
            (None, Service::Azure) => format!("{}/", self.identity),
            (None, _) => String::new(),
        };
        format!("{place}{}", self.bucket)
    }
}

trait SigningStore: ObjectStore + Signer {}
impl<T: ObjectStore + Signer> SigningStore for T {}

pub struct Bucket {
    account: String,
    settings: BucketSettings,
    store: Arc<dyn SigningStore>,
    http: reqwest::Client,
    azure_key: Option<Vec<u8>>,
}

impl Bucket {
    /// `secret` is S3's secret access key, Azure's account key, or the JSON key
    /// file of Google's service account.
    pub fn new(account: impl Into<String>, settings: BucketSettings, secret: &str) -> Stored<Self> {
        let http = reqwest::Client::builder()
            .timeout(TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| StorageError::new(Kind::Unavailable, "HTTP client unavailable"))?;
        let unusable = || {
            let what = "can't be used with these settings; check the key and the address";
            StorageError::new(Kind::Invalid, format!("{} {what}", settings.service.name()))
        };
        let store = open(&settings, secret, Connector(http.clone())).map_err(|_| unusable())?;
        let is_azure = settings.service == Service::Azure;
        let azure_key = is_azure.then(|| STANDARD.decode(secret)).transpose();
        let azure_key = azure_key.map_err(|_| unusable())?;
        Ok(Self { account: account.into(), settings, store, http, azure_key })
    }

    /// Stores a test file, opens it the way its link will be opened, and deletes
    /// it. The error says what to change.
    pub async fn check(&self) -> Stored<()> {
        const CONTENT: &[u8] = b"CoC checks that it can share files here.";
        let file = Upload {
            title: "CoC test".into(),
            extension: "txt".into(),
            content_type: "text/plain".into(),
            bytes: CONTENT.to_vec(),
        };
        let id = self.upload(&file).await?;
        let checked = self.check_file(&id, CONTENT).await;
        let deleted = self.delete(&id).await;
        checked.and(deleted)
    }

    async fn check_file(&self, id: &str, content: &[u8]) -> Stored<()> {
        let refuse = |what: &str| Err(StorageError::new(Kind::Forbidden, what));
        let link = self.create_link(id, Audience::Anyone).await?;
        let opens = self.read(&link.url).await?.is_some_and(|bytes| bytes == content);
        if self.settings.links_expire {
            if !opens {
                return refuse(
                    "The key can store files here, but a link that it signs doesn't open them",
                );
            }
            if self.read(&self.public_url(id).await?).await?.is_some() {
                return refuse(
                    "Anyone can read the files in this bucket, so its links would never end. \
                     Make the bucket private, or choose permanent links.",
                );
            }
            return Ok(());
        }
        if !opens {
            return refuse(
                "Files in this bucket don't open without signing in. Allow anyone to read its \
                 files, or choose links that end after 7 days.",
            );
        }
        if self.read(&self.listing_url(id).await?).await?.is_some() {
            return refuse(
                "Anyone can list the files in this bucket, and so find what you share. Allow \
                 anyone to read its files, but not to list them.",
            );
        }
        Ok(())
    }

    /// What anyone gets at `url`; `None` when it isn't for anyone.
    async fn read(&self, url: &str) -> Stored<Option<Vec<u8>>> {
        let unreachable = |error: reqwest::Error| {
            let what =
                if error.is_timeout() { "took too long to answer" } else { "can't be reached" };
            StorageError::new(Kind::Unavailable, format!("The address of a link {what}"))
        };
        let answer = self.http.get(url).send().await.map_err(unreachable)?;
        if !answer.status().is_success() {
            return Ok(None);
        }
        Ok(Some(answer.bytes().await.map_err(unreachable)?.to_vec()))
    }

    async fn signed(&self, method: Method, id: &str, life: Duration) -> Stored<Url> {
        let signed = self.store.signed_url(method, &path(id)?, life).await;
        let signed = signed.map_err(|error| self.refused(&error))?;
        let Some(key) = &self.azure_key else { return Ok(signed) };
        let BucketSettings { bucket, identity, .. } = &self.settings;
        Ok(sign_for_azure(signed, &format!("/blob/{identity}/{bucket}/{id}"), key))
    }

    /// Where the service itself has the file, without a signature.
    async fn service_url(&self, id: &str) -> Stored<Url> {
        let mut url = self.signed(Method::GET, id, LINK_LIFE).await?;
        url.set_query(None);
        Ok(url)
    }

    async fn public_url(&self, id: &str) -> Stored<String> {
        let url = self.service_url(id).await?;
        let Some(address) = &self.settings.public_address else { return Ok(url.into()) };
        // The same characters are escaped there.
        let segments = id.split('/').count();
        let parts: Vec<&str> = url.path().split('/').collect();
        let file = parts[parts.len() - segments..].join("/");
        Ok(format!("{}/{file}", address.trim_end_matches('/')))
    }

    async fn listing_url(&self, id: &str) -> Stored<String> {
        let mut url = self.service_url(id).await?;
        let mut parts: Vec<&str> = url.path().split('/').collect();
        parts.truncate(parts.len() - id.split('/').count());
        let bucket = parts.join("/");
        url.set_path(&bucket);
        url.set_query(Some(match self.settings.service {
            Service::Azure => "restype=container&comp=list",
            Service::S3 | Service::Google => "list-type=2",
        }));
        Ok(url.into())
    }

    async fn put(&self, id: &str, content_type: &str, bytes: &[u8]) -> Stored<()> {
        let attributes = Attributes::from_iter([
            (Attribute::ContentType, content_type.to_owned()),
            // A browser asks again, so an update shows and a deleted file is
            // gone at once. Google else keeps a public file for an hour.
            (Attribute::CacheControl, "no-cache".to_owned()),
        ]);
        let options = PutOptions { attributes, ..Default::default() };
        let put = self.store.put_opts(&path(id)?, bytes.to_vec().into(), options).await;
        put.map(drop).map_err(|error| self.refused(&error))
    }

    /// The library's error would show the file's address and the service's whole
    /// answer, so only the service's code is told.
    fn refused(&self, error: &object_store::Error) -> StorageError {
        let mut source: Option<&(dyn std::error::Error + 'static)> = Some(error);
        let mut answer = None;
        while let Some(at) = source {
            answer = answer.or_else(|| at.downcast_ref::<RetryError>());
            source = at.source();
        }
        let status = answer.and_then(RetryError::status);
        self.refusal(status, answer.and_then(RetryError::body))
    }

    fn refusal(&self, status: Option<StatusCode>, body: Option<&str>) -> StorageError {
        let code = body.and_then(error_code);
        let (kind, what) = match status.map(|status| status.as_u16()) {
            Some(401 | 403) => (Kind::Forbidden, "doesn't allow this key to do that"),
            Some(404) => (Kind::NotFound, "doesn't have this bucket or file"),
            Some(429 | 503) => (Kind::Busy, "is busy; try again in a few minutes"),
            Some(507) => (Kind::Full, "is full"),
            Some(300..=499) => (Kind::Invalid, "refused the request; check the settings"),
            Some(_) => (Kind::Unavailable, "failed; try again later"),
            None => (Kind::Unavailable, "can't be reached"),
        };
        let code = code.map(|code| format!(" ({code})")).unwrap_or_default();
        StorageError::new(kind, format!("{} {what}{code}", self.settings.service.name()))
    }
}

#[async_trait]
impl CloudStorage for Bucket {
    fn provider(&self) -> &'static str {
        self.settings.service.id()
    }

    fn account(&self) -> &str {
        &self.account
    }

    async fn owner(&self) -> Stored<Owner> {
        let login = self.settings.id();
        let login = login.trim_start_matches("https://").trim_start_matches("http://");
        Ok(Owner { login: login.to_owned(), name: String::new() })
    }

    async fn audiences(&self) -> Stored<Vec<Audience>> {
        Ok(vec![Audience::Anyone])
    }

    fn links_expire(&self) -> bool {
        self.settings.links_expire
    }

    /// A browser gets the file as it is.
    fn shows_markdown(&self) -> bool {
        false
    }

    /// The id is where the file is. Nobody can guess it, since that is all that
    /// keeps a public file from others.
    async fn upload(&self, file: &Upload) -> Stored<String> {
        let name = file_name(&file.title, &file.extension);
        let id = format!("coc/{}/{name}", uuid::Uuid::new_v4().simple());
        self.put(&id, &file.content_type, &file.bytes).await?;
        Ok(id)
    }

    async fn replace(&self, file_id: &str, content_type: &str, bytes: &[u8]) -> Stored<()> {
        self.put(file_id, content_type, bytes).await
    }

    async fn create_link(&self, file_id: &str, audience: Audience) -> Stored<Link> {
        if audience != Audience::Anyone {
            let what = "can only share with anyone who has the link";
            let message = format!("{} {what}", self.settings.service.name());
            return Err(StorageError::new(Kind::Invalid, message));
        }
        let id = file_id.to_owned();
        if !self.settings.links_expire {
            return Ok(Link {
                id,
                url: self.public_url(file_id).await?,
                audience,
                expires_at: None,
            });
        }
        let end = SystemTime::now() + LINK_LIFE;
        let end = end.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
        let url = self.signed(Method::GET, file_id, LINK_LIFE).await?.into();
        Ok(Link { id, url, audience, expires_at: u64::try_from(end).ok() })
    }

    /// A bucket has no list of links: one works for as long as the file is there.
    async fn remove_link(&self, _: &str, _: &str) -> Stored<()> {
        Ok(())
    }

    async fn delete(&self, file_id: &str) -> Stored<()> {
        // The library's `delete` asks for a batch of one, which not every service
        // with S3's API has.
        let url = self.signed(Method::DELETE, file_id, TIMEOUT).await?;
        let answer = self.http.delete(url).send().await.map_err(|_| self.refusal(None, None))?;
        let status = answer.status();
        // The file is just as gone when the whole bucket is.
        if status.is_success() || status == StatusCode::NOT_FOUND {
            return Ok(());
        }
        let body = answer.text().await.unwrap_or_default();
        Err(self.refusal(Some(status), Some(&body)))
    }
}

fn path(id: &str) -> Stored<Path> {
    Path::parse(id).map_err(|_| StorageError::new(Kind::Invalid, "Not a file in this bucket"))
}

/// Signs a link again. The library signs the name of the file as it is in the
/// address, with a space as `%20`, but Azure checks it without that.
/// https://learn.microsoft.com/rest/api/storageservices/create-service-sas
fn sign_for_azure(mut url: Url, resource: &str, key: &[u8]) -> Url {
    let mut query: Vec<(String, String)> = url.query_pairs().into_owned().collect();
    let given = |name: &str| {
        query.iter().find(|(known, _)| known == name).map_or("", |(_, value)| value.as_str())
    };
    let [allowed, start, end, version, kind] = ["sp", "st", "se", "sv", "sr"].map(given);
    // The empty ones are what isn't asked for, such as other response headers.
    let text =
        format!("{allowed}\n{start}\n{end}\n{resource}\n\n\n\n{version}\n{kind}\n\n\n\n\n\n\n");
    let mut signature = Hmac::<Sha256>::new_from_slice(key).expect("a key of any length");
    signature.update(text.as_bytes());
    let signature = STANDARD.encode(signature.finalize().into_bytes());
    query.retain(|(name, _)| name != "sig");
    url.query_pairs_mut().clear().extend_pairs(query).append_pair("sig", &signature);
    url
}

/// The code in S3's, Azure's and Google's XML answers. A 404 for a missing
/// bucket and one for a missing file only differ in it.
fn error_code(body: &str) -> Option<&str> {
    let code = body.split_once("<Code>")?.1.split_once("</Code>")?.0;
    let is_code = !code.is_empty() && code.chars().all(|c| c.is_ascii_alphanumeric());
    is_code.then_some(code)
}

fn open(
    settings: &BucketSettings,
    secret: &str,
    http: Connector,
) -> object_store::Result<Arc<dyn SigningStore>> {
    let BucketSettings { bucket, identity, address, .. } = settings;
    let retry = RetryConfig {
        max_retries: 2,
        retry_timeout: Duration::from_secs(60),
        ..Default::default()
    };
    // Only an address that the person typed can be without TLS.
    let options = ClientOptions::new().with_allow_http(address.is_some());
    Ok(match settings.service {
        Service::S3 => {
            let mut s3 = AmazonS3Builder::new()
                .with_bucket_name(bucket)
                .with_access_key_id(identity)
                .with_secret_access_key(secret)
                .with_region(settings.region.as_deref().unwrap_or("us-east-1"))
                .with_client_options(options)
                .with_retry(retry)
                .with_http_connector(http);
            if let Some(address) = address {
                s3 = s3.with_endpoint(address);
            }
            Arc::new(s3.build()?)
        }
        Service::Azure => {
            let mut azure = MicrosoftAzureBuilder::new()
                .with_container_name(bucket)
                .with_account(identity)
                .with_access_key(secret)
                .with_client_options(options)
                .with_retry(retry)
                .with_http_connector(http);
            if let Some(address) = address {
                azure = azure.with_endpoint(address.clone());
            }
            Arc::new(azure.build()?)
        }
        Service::Google => {
            let mut google = GoogleCloudStorageBuilder::new()
                .with_bucket_name(bucket)
                .with_service_account_key(secret)
                .with_client_options(options)
                .with_retry(retry)
                .with_http_connector(http);
            if let Some(address) = address {
                google = google.with_base_url(address);
            }
            Arc::new(google.build()?)
        }
    })
}

/// `object_store`'s requests, through our own `reqwest`.
#[derive(Clone, Debug)]
struct Connector(reqwest::Client);

impl HttpConnector for Connector {
    fn connect(&self, _: &ClientOptions) -> object_store::Result<HttpClient> {
        Ok(HttpClient::new(self.clone()))
    }
}

#[async_trait]
impl HttpService for Connector {
    async fn call(&self, request: HttpRequest) -> Result<HttpResponse, HttpError> {
        let (parts, body) = request.into_parts();
        let bytes = body.collect().await?.to_bytes();
        let request =
            self.0.request(parts.method, parts.uri.to_string()).headers(parts.headers).body(bytes);
        let answer = request.send().await.map_err(http_error)?;
        let mut response = http::Response::new(());
        *response.status_mut() = answer.status();
        *response.headers_mut() = answer.headers().clone();
        let bytes = answer.bytes().await.map_err(http_error)?;
        Ok(response
            .map(|()| HttpResponseBody::new(Full::new(bytes).map_err(|never| match never {}))))
    }
}

fn http_error(error: reqwest::Error) -> HttpError {
    let kind = if error.is_timeout() {
        HttpErrorKind::Timeout
    } else if error.is_connect() {
        HttpErrorKind::Connect
    } else {
        HttpErrorKind::Request
    };
    HttpError::new(kind, error)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Signed by Azure's own library for Python.
    #[test]
    fn azure_accepts_a_link_to_a_file_with_any_name() {
        let query = "st=2026-12-24T00%3A00%3A00Z&se=2026-12-31T00%3A00%3A00Z&sp=r\
                     &sv=2023-11-03&sr=b&sig=other";
        let url = Url::parse(&format!("https://ada.example/drop/coc/1/x?{query}")).unwrap();
        let resource = "/blob/ada/drop/coc/1/Größe & 计划 #1.txt";
        let signed = sign_for_azure(url, resource, b"made-up-key");
        let query: Vec<(String, String)> = signed.query_pairs().into_owned().collect();
        let signature = "N7J2L/rOtseltljqN4mjnWk4ZKjd2BrSrpJmBpV96q4=";
        assert_eq!(query.last().unwrap(), &("sig".to_owned(), signature.to_owned()));
        assert_eq!(query.len(), 6);
    }
}
