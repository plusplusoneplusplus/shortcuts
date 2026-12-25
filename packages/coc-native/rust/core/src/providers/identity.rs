//! Azure DevOps identity (`ado-identity-resolver.ts`): the identity GUID of a
//! bearer token's user, from `_apis/connectionData`.
//!
//! Microsoft account selectors are not ADO identity GUIDs, and nothing is read
//! from or written to disk. Lookups are best effort: any failure is `None`.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use coc_base::CancellationToken;
use parking_lot::Mutex;
use serde_json::Value;
use tokio::sync::watch;

use super::error::{ProviderError, ProviderResult};

const IDENTITY_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_REMEMBERED_IDENTITIES: usize = 32;

fn aborted_if(cancel: Option<&CancellationToken>) -> ProviderResult<()> {
    match cancel {
        Some(token) if token.is_cancelled() => Err(ProviderError::Aborted),
        _ => Ok(()),
    }
}

/// Resolve the ADO identity from the supplied token and organization. A stalled
/// connection gives up after 10 s.
pub async fn resolve_ado_user_id_from_connection_data(
    org_url: &str,
    bearer_token: &str,
    cancel: Option<&CancellationToken>,
) -> ProviderResult<Option<String>> {
    lookup(org_url, bearer_token, cancel, IDENTITY_TIMEOUT).await
}

async fn lookup(
    org_url: &str,
    bearer_token: &str,
    cancel: Option<&CancellationToken>,
    timeout: Duration,
) -> ProviderResult<Option<String>> {
    aborted_if(cancel)?;
    let url = format!("{}/_apis/connectionData", org_url.strip_suffix('/').unwrap_or(org_url));
    let Ok(client) = reqwest::Client::builder()
        .user_agent(crate::github::request::default_user_agent())
        .timeout(timeout)
        .build()
    else {
        return Ok(None);
    };
    let request = async {
        let response = client
            .get(&url)
            .header("Authorization", format!("Bearer {bearer_token}"))
            .header("Accept", "application/json")
            .send()
            .await
            .ok()?;
        if response.status().as_u16() != 200 {
            return None;
        }
        let body = response.text().await.ok()?;
        let json: Value = serde_json::from_str(&body).ok()?;
        json.get("authenticatedUser")?
            .get("id")?
            .as_str()
            .filter(|id| !id.is_empty())
            .map(str::to_string)
    };
    match cancel {
        Some(token) => tokio::select! {
            () = token.cancelled() => Err(ProviderError::Aborted),
            id = request => Ok(id),
        },
        None => Ok(request.await),
    }
}

type Lookup = Option<ProviderResult<Option<String>>>;

struct Entry {
    serial: u64,
    rx: watch::Receiver<Lookup>,
}

#[derive(Default)]
struct Cache {
    entries: HashMap<String, Entry>,
    /// Insertion order, oldest first.
    order: VecDeque<String>,
}

impl Cache {
    fn remove(&mut self, key: &str) {
        self.entries.remove(key);
        self.order.retain(|k| k != key);
    }
}

/// User ids found per (org, token). A token belongs to one account, so its
/// answer cannot change; a new token (renewal, account switch) asks again.
/// Misses are not remembered. Cheap to clone.
#[derive(Clone, Default)]
pub struct AdoIdentityResolver {
    cache: Arc<Mutex<Cache>>,
    timeout: Option<Duration>,
}

static SERIAL: AtomicU64 = AtomicU64::new(0);

impl AdoIdentityResolver {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn get_or_resolve_ado_user_id(
        &self,
        org_url: &str,
        bearer_token: &str,
        cancel: Option<&CancellationToken>,
    ) -> ProviderResult<Option<String>> {
        let key = format!(
            "{}|{bearer_token}",
            org_url.strip_suffix('/').unwrap_or(org_url).to_lowercase()
        );
        let known = self.cache.lock().entries.get(&key).map(|e| e.rx.clone());
        let mut rx = match known {
            Some(rx) => {
                aborted_if(cancel)?;
                rx
            }
            None => self.start(key, org_url, bearer_token, cancel),
        };
        let outcome = match rx.wait_for(|v| v.is_some()).await {
            Ok(value) => value.clone().unwrap_or(Ok(None)),
            Err(_) => Ok(None),
        };
        outcome
    }

    fn start(
        &self,
        key: String,
        org_url: &str,
        bearer_token: &str,
        cancel: Option<&CancellationToken>,
    ) -> watch::Receiver<Lookup> {
        let (tx, rx) = watch::channel(None);
        let serial = SERIAL.fetch_add(1, Ordering::Relaxed);
        {
            let mut cache = self.cache.lock();
            cache.entries.insert(key.clone(), Entry { serial, rx: rx.clone() });
            cache.order.push_back(key.clone());
            if cache.entries.len() > MAX_REMEMBERED_IDENTITIES {
                if let Some(oldest) = cache.order.pop_front() {
                    cache.entries.remove(&oldest);
                }
            }
        }
        let cache = self.cache.clone();
        let (org_url, token, cancel) =
            (org_url.to_string(), bearer_token.to_string(), cancel.cloned());
        let timeout = self.timeout.unwrap_or(IDENTITY_TIMEOUT);
        tokio::spawn(async move {
            let result = lookup(&org_url, &token, cancel.as_ref(), timeout).await;
            if !matches!(result, Ok(Some(_))) {
                let mut cache = cache.lock();
                if cache.entries.get(&key).is_some_and(|e| e.serial == serial) {
                    cache.remove(&key);
                }
            }
            tx.send_replace(Some(result));
        });
        rx
    }

    /// Forget remembered user ids.
    pub fn reset(&self) {
        let mut cache = self.cache.lock();
        cache.entries.clear();
        cache.order.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::AtomicBool;

    const ID: &str = "00000000-0000-0000-0000-000000000001";
    const BEARER: &str = "test-bearer-token";

    /// Answers every request with `respond(request_text)`; `None` stalls it.
    struct Server {
        org: String,
        requests: Arc<Mutex<Vec<String>>>,
        stop: Arc<AtomicBool>,
        port: u16,
    }

    impl Server {
        fn start(respond: impl Fn(&str) -> Option<(u16, String)> + Send + 'static) -> Server {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let requests = Arc::new(Mutex::new(Vec::new()));
            let stop = Arc::new(AtomicBool::new(false));
            let (seen, halt) = (requests.clone(), stop.clone());
            std::thread::spawn(move || {
                let mut held = Vec::new();
                for stream in listener.incoming() {
                    if halt.load(Ordering::SeqCst) {
                        break;
                    }
                    let Ok(mut stream) = stream else { continue };
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let text = String::from_utf8_lossy(&buf[..n]).to_string();
                    seen.lock().push(text.clone());
                    match respond(&text) {
                        Some((status, body)) => {
                            let _ = write!(stream, "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                        }
                        None => held.push(stream),
                    }
                }
            });
            Server { org: format!("http://127.0.0.1:{port}/example-org"), requests, stop, port }
        }

        fn ok(id: &'static str) -> Server {
            Server::start(move |_| {
                Some((200, format!(r#"{{"authenticatedUser":{{"id":"{id}"}}}}"#)))
            })
        }

        fn hits(&self) -> usize {
            self.requests.lock().len()
        }
    }

    impl Drop for Server {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::SeqCst);
            let _ = std::net::TcpStream::connect(("127.0.0.1", self.port));
        }
    }

    #[tokio::test]
    async fn uses_the_bearer_token_and_strips_the_trailing_slash() {
        let server = Server::ok(ID);
        let got =
            resolve_ado_user_id_from_connection_data(&format!("{}/", server.org), BEARER, None)
                .await;
        assert_eq!(got, Ok(Some(ID.to_string())));
        let request = server.requests.lock()[0].to_lowercase();
        assert!(request.starts_with("get /example-org/_apis/connectiondata "));
        assert!(request.contains(&format!("authorization: bearer {BEARER}")));
        assert!(request.contains("accept: application/json"));
    }

    #[tokio::test]
    async fn invalid_responses_are_null() {
        for body in [
            "{}",
            r#"{"authenticatedUser":{}}"#,
            r#"{"authenticatedUser":{"id":42}}"#,
            r#"{"authenticatedUser":{"id":""}}"#,
            "not JSON",
        ] {
            let body = body.to_string();
            let server = Server::start(move |_| Some((200, body.clone())));
            let got = AdoIdentityResolver::new()
                .get_or_resolve_ado_user_id(&server.org, BEARER, None)
                .await;
            assert_eq!(got, Ok(None));
        }
    }

    #[tokio::test]
    async fn failed_http_status_is_null() {
        let server =
            Server::start(|_| Some((401, format!(r#"{{"authenticatedUser":{{"id":"{ID}"}}}}"#))));
        assert_eq!(
            AdoIdentityResolver::new().get_or_resolve_ado_user_id(&server.org, BEARER, None).await,
            Ok(None)
        );
    }

    #[tokio::test]
    async fn request_failure_is_null() {
        let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let got = AdoIdentityResolver::new()
            .get_or_resolve_ado_user_id(&format!("http://127.0.0.1:{port}/o"), BEARER, None)
            .await;
        assert_eq!(got, Ok(None));
    }

    #[tokio::test]
    async fn cancellation_is_preserved_without_a_request() {
        let server = Server::ok(ID);
        let token = CancellationToken::new();
        token.cancel();
        let got = AdoIdentityResolver::new()
            .get_or_resolve_ado_user_id(&server.org, BEARER, Some(&token))
            .await;
        assert_eq!(got, Err(ProviderError::Aborted));
        assert_eq!(server.hits(), 0);
    }

    #[tokio::test]
    async fn remembers_per_org_and_token_but_not_a_miss() {
        let server = Server::start(|req| {
            let body = if req.contains("no-user") {
                "{}".to_string()
            } else {
                format!(r#"{{"authenticatedUser":{{"id":"{ID}"}}}}"#)
            };
            Some((200, body))
        });
        let resolver = AdoIdentityResolver::new();
        let slashed = format!("{}/", server.org.to_uppercase().replace("HTTP", "http"));
        let (a, b) = tokio::join!(
            resolver.get_or_resolve_ado_user_id(&server.org, BEARER, None),
            resolver.get_or_resolve_ado_user_id(&slashed, BEARER, None),
        );
        assert_eq!((a, b), (Ok(Some(ID.into())), Ok(Some(ID.into()))));
        assert_eq!(
            resolver.get_or_resolve_ado_user_id(&server.org, BEARER, None).await,
            Ok(Some(ID.into()))
        );
        assert_eq!(server.hits(), 1);
        // A renewed token asks again.
        resolver.get_or_resolve_ado_user_id(&server.org, "renewed-token", None).await.unwrap();
        assert_eq!(server.hits(), 2);
        assert_eq!(
            resolver.get_or_resolve_ado_user_id(&server.org, "no-user", None).await,
            Ok(None)
        );
        resolver.get_or_resolve_ado_user_id(&server.org, "no-user", None).await.unwrap();
        assert_eq!(server.hits(), 4);
        resolver.reset();
        resolver.get_or_resolve_ado_user_id(&server.org, BEARER, None).await.unwrap();
        assert_eq!(server.hits(), 5);
    }

    #[tokio::test]
    async fn gives_up_on_a_stalled_request() {
        let server = Server::start(|_| None);
        let resolver =
            AdoIdentityResolver { timeout: Some(Duration::from_millis(200)), ..Default::default() };
        assert_eq!(resolver.get_or_resolve_ado_user_id(&server.org, BEARER, None).await, Ok(None));
    }
}
