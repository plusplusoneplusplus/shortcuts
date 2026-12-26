//! What S3, Azure Storage and Google Cloud Storage have in common, on this
//! computer: a bucket by name, whose files take a key, a signed link, or the
//! owner's word that anyone may read them. It looks at who signed, and doesn't
//! check the signature.

use std::collections::{BTreeMap, HashMap};
use std::future::IntoFuture;
use std::sync::{Arc, Mutex, MutexGuard};

use aws_lc_rs::encoding::{AsDer, Pkcs8V1Der};
use aws_lc_rs::rsa::{KeyPair, KeySize};
use axum::body::Body;
use axum::extract::DefaultBodyLimit;
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::response::Response;
use axum::Router;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use bytes::Bytes;
use coc_native_core::cloud_storage::buckets::Service;
use serde_json::{json, Value};

pub const BUCKET: &str = "drop-off";
/// Whose key gets in: the access key id, the storage account or the service
/// account.
pub const IDENTITY: &str = "ada0storage";
pub const SECRET: &str = "AAAATESTKEYAAAAA";

pub struct File {
    pub bytes: Vec<u8>,
    pub content_type: String,
    pub cache_control: String,
}

#[derive(Default)]
pub struct State {
    /// By their address: `/<bucket>/<path>`.
    pub files: BTreeMap<String, File>,
    pub anyone_reads: bool,
    pub anyone_lists: bool,
    /// Answers every request with this method so.
    pub fail: Option<(Method, u16)>,
}

#[derive(Clone)]
pub struct BucketServer {
    pub service: Service,
    pub address: String,
    state: Arc<Mutex<State>>,
}

impl BucketServer {
    pub async fn start(service: Service) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let server = Self { service, address, state: Arc::default() };
        let app = Router::new()
            .fallback(answer)
            .layer(DefaultBodyLimit::disable())
            .with_state(server.clone());
        tokio::spawn(axum::serve(listener, app).into_future());
        server
    }

    pub fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap()
    }

    /// What a person enters to connect the bucket.
    pub fn answers(&self) -> Value {
        match self.service {
            Service::S3 => json!({
                "bucket": BUCKET, "region": "eu-west-1", "accessKeyId": IDENTITY,
                "secretAccessKey": SECRET, "address": self.address,
            }),
            Service::Azure => json!({
                "container": BUCKET, "accountName": IDENTITY, "accountKey": SECRET,
                "address": self.address,
            }),
            Service::Google => json!({ "bucket": BUCKET, "serviceAccountKey": google_key() }),
        }
    }

    /// What someone without a key gets at `url`.
    pub async fn opened(&self, url: &str) -> Option<Vec<u8>> {
        assert!(url.starts_with(&self.address), "{url}");
        let answer = reqwest::get(url).await.unwrap();
        if !answer.status().is_success() {
            return None;
        }
        Some(answer.bytes().await.unwrap().to_vec())
    }

    /// The name of each file, without the folders.
    pub fn names(&self) -> Vec<String> {
        let state = self.state();
        state.files.keys().map(|path| path.rsplit('/').next().unwrap().to_owned()).collect()
    }
}

async fn answer(
    axum::extract::State(server): axum::extract::State<BucketServer>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let path = format!("path={}", uri.path());
    let path = url::form_urlencoded::parse(path.as_bytes()).next().unwrap().1.into_owned();
    let query: HashMap<String, String> =
        url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
            .into_owned()
            .collect();
    let named =
        |name: &str| headers.get(name).and_then(|value| value.to_str().ok()).unwrap_or_default();
    let has_key = match server.service {
        Service::S3 => named("authorization").contains(&format!("Credential={IDENTITY}/")),
        Service::Azure => named("authorization").starts_with(&format!("SharedKey {IDENTITY}:")),
        Service::Google => named("authorization").starts_with("Bearer "),
    };
    // How long a link works, and who signed it.
    let is_reading = method == Method::GET;
    let life = if is_reading { "604800" } else { "" };
    let has = |name: &str, part: &str| query.get(name).is_some_and(|it| it.contains(part));
    let is_signed = match server.service {
        Service::S3 => {
            has("X-Amz-Expires", life)
                && has("X-Amz-Credential", IDENTITY)
                && has("X-Amz-Signature", "")
        }
        Service::Azure => {
            has("sp", if is_reading { "r" } else { "d" }) && has("se", "T") && has("sig", "")
        }
        Service::Google => {
            has("X-Goog-Expires", life)
                && has("X-Goog-Credential", IDENTITY)
                && has("X-Goog-Signature", "")
        }
    };
    let mut state = server.state();
    let is_listing = path == format!("/{BUCKET}");
    let is_open = if is_listing { state.anyone_lists } else { state.anyone_reads };
    let mut answer = Response::new(Body::empty());
    let mut refuse = |status: u16, code: &str| {
        *answer.status_mut() = StatusCode::from_u16(status).unwrap();
        let body = format!("<?xml version=\"1.0\"?><Error><Code>{code}</Code></Error>");
        *answer.body_mut() = Body::from(body);
    };
    let failure = state.fail.clone().filter(|(failing, _)| *failing == method);
    if let Some((_, status)) = failure {
        refuse(status, "MadeUpTrouble");
    } else if !(has_key || is_signed || is_reading && is_open) {
        refuse(403, "AccessDenied");
    } else if !path.starts_with(&format!("/{BUCKET}")) {
        refuse(404, "NoSuchBucket");
    } else if method == Method::PUT {
        let of_azure = if server.service == Service::Azure { "x-ms-blob-" } else { "" };
        let header = |name: &str| named(&format!("{of_azure}{name}")).to_owned();
        let file = File {
            bytes: body.to_vec(),
            content_type: header("content-type"),
            cache_control: header("cache-control"),
        };
        state.files.insert(path, file);
        *answer.status_mut() = StatusCode::CREATED;
        answer.headers_mut().insert(header::ETAG, "\"1\"".parse().unwrap());
    } else if method == Method::DELETE {
        if state.files.remove(&path).is_none() {
            refuse(404, "NoSuchKey");
        } else {
            *answer.status_mut() = StatusCode::NO_CONTENT;
        }
    } else if is_listing {
        *answer.body_mut() = Body::from("<ListBucketResult/>");
    } else if let Some(file) = state.files.get(&path) {
        *answer.body_mut() = Body::from(file.bytes.clone());
    } else {
        refuse(404, "NoSuchKey");
    }
    answer
}

/// The key file of a service account that doesn't exist.
fn google_key() -> String {
    let key = KeyPair::generate(KeySize::Rsa2048).unwrap();
    let key = AsDer::<Pkcs8V1Der>::as_der(&key).unwrap();
    let key = STANDARD.encode(key.as_ref());
    let lines: Vec<&str> =
        key.as_bytes().chunks(64).map(|line| std::str::from_utf8(line).unwrap()).collect();
    let pem =
        format!("-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n", lines.join("\n"));
    let file = json!({
        "type": "service_account", "project_id": "made-up", "private_key_id": "a1".repeat(20),
        "private_key": pem, "client_email": format!("{IDENTITY}@made-up.example"),
    });
    serde_json::to_string_pretty(&file).unwrap()
}
