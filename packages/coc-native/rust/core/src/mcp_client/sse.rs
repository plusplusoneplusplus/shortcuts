//! The older HTTP+SSE transport: one event stream carries everything the
//! server says, and first the address messages are posted to.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use coc_base::CancellationToken;
use reqwest::header::{HeaderMap, ACCEPT, CONTENT_TYPE};
use reqwest::{Client, Method, Response};
use tokio::sync::oneshot;
use url::Url;

use super::events::EventReader;
use super::fetch;
use super::session::{Delivered, Inbox, McpError};
use crate::transcripts::json::Json;

/// How long to wait before opening a stream that ended again.
const RECONNECT_MS: u64 = 3000;

type Ready = oneshot::Sender<Result<(), McpError>>;

pub struct Sse {
    client: Client,
    url: Url,
    headers: HeaderMap,
    endpoint: Mutex<Option<Url>>,
    version: Mutex<Option<String>>,
    inbox: Arc<Inbox>,
    stop: CancellationToken,
}

fn set<T>(slot: &Mutex<Option<T>>, value: T) {
    *slot.lock().unwrap_or_else(PoisonError::into_inner) = Some(value);
}

fn get<T: Clone>(slot: &Mutex<Option<T>>) -> Option<T> {
    slot.lock().unwrap_or_else(PoisonError::into_inner).clone()
}

impl Sse {
    /// Opens the stream and waits for the address. Dropping the future ends it.
    pub async fn start(
        url: &str,
        headers: &[(String, String)],
        inbox: Arc<Inbox>,
    ) -> Result<Arc<Self>, McpError> {
        let sse = Arc::new(Self {
            client: fetch::client()?,
            url: fetch::parse_url(url)?,
            headers: fetch::header_map(headers)?,
            endpoint: Mutex::default(),
            version: Mutex::default(),
            inbox,
            stop: CancellationToken::new(),
        });
        let guard = sse.stop.clone().drop_guard();
        let (ready, started) = oneshot::channel();
        let (reading, stop) = (Arc::clone(&sse), sse.stop.clone());
        tokio::spawn(async move {
            tokio::select! {
                () = reading.read(ready) => {}
                () = stop.cancelled() => {}
            }
        });
        started.await.unwrap_or_else(|_| Err(McpError::new("SSE error: the stream ended")))?;
        guard.disarm();
        Ok(sse)
    }

    pub fn set_protocol_version(&self, version: &str) {
        set(&self.version, version.to_owned());
    }

    pub fn close(&self) {
        self.stop.cancel();
        self.inbox.close();
    }

    fn common_headers(&self) -> HeaderMap {
        let mut headers = HeaderMap::new();
        if let Some(version) = get(&self.version) {
            headers.insert("mcp-protocol-version", fetch::header(&version));
        }
        headers.extend(self.headers.clone());
        headers
    }

    async fn open(&self, last: Option<&str>) -> Result<Response, McpError> {
        let mut headers = self.common_headers();
        headers.insert(ACCEPT, fetch::header("text/event-stream"));
        if let Some(last) = last {
            headers.insert("last-event-id", fetch::header(last));
        }
        let response = fetch::send(&self.client, Method::GET, &self.url, headers, None)
            .await
            .map_err(|error| McpError::new(format!("SSE error: TypeError: {}", error.text())))?;
        let status = response.status().as_u16();
        if status != 200 {
            let text = fetch::unfollowed_redirect(&response)
                .unwrap_or_else(|| format!("Non-200 status code ({status})"));
            return Err(McpError::status(status, format!("SSE error: {text}")));
        }
        if fetch::media_type(&response).as_deref() != Some("text/event-stream") {
            let text = r#"SSE error: Invalid content type, expected "text/event-stream""#;
            return Err(McpError::new(text));
        }
        Ok(response)
    }

    async fn read(self: &Arc<Self>, ready: Ready) {
        let mut ready = Some(ready);
        let mut last: Option<String> = None;
        let mut retry = RECONNECT_MS;
        loop {
            match self.open(last.as_deref()).await {
                Ok(mut stream) => {
                    let mut reader = EventReader::default();
                    while let Ok(Some(chunk)) = stream.chunk().await {
                        for event in reader.push(&chunk) {
                            last = event.id.clone().or(last);
                            match event.name.as_deref() {
                                Some("endpoint") => {
                                    let found = self.found(&event.data);
                                    let failed = found.is_err();
                                    let _ = ready.take().map(|ready| ready.send(found));
                                    if failed {
                                        self.inbox.close();
                                        return;
                                    }
                                }
                                None | Some("message") => self.deliver(&event.data),
                                Some(_) => {}
                            }
                        }
                    }
                    retry = reader.retry_ms.unwrap_or(retry);
                }
                Err(error) => {
                    // The first stream has no second try.
                    if let Some(ready) = ready.take() {
                        let _ = ready.send(Err(error));
                        return;
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(retry)).await;
        }
    }

    fn found(&self, address: &str) -> Result<(), McpError> {
        let endpoint = self.url.join(address).map_err(|_| McpError::new("Invalid URL"))?;
        if endpoint.origin() != self.url.origin() {
            return Err(McpError::new(format!(
                "Endpoint origin does not match connection origin: {}",
                endpoint.origin().ascii_serialization()
            )));
        }
        set(&self.endpoint, endpoint);
        Ok(())
    }

    fn deliver(self: &Arc<Self>, data: &str) {
        let Some(message) = Json::parse(data) else { return };
        if let Delivered::Reply(line) = self.inbox.deliver(&message) {
            let sse = Arc::clone(self);
            tokio::spawn(async move { sse.send(line).await });
        }
    }

    pub async fn send(&self, message: String) -> Result<(), McpError> {
        tokio::select! {
            sent = self.post(message) => sent,
            () = self.stop.cancelled() => Err(McpError::cancelled()),
        }
    }

    async fn post(&self, message: String) -> Result<(), McpError> {
        let endpoint = get(&self.endpoint).ok_or_else(|| McpError::new("Not connected"))?;
        let mut headers = self.common_headers();
        headers.insert(CONTENT_TYPE, fetch::header("application/json"));
        let body = Some(message.trim_end().to_owned());
        let response = fetch::send(&self.client, Method::POST, &endpoint, headers, body).await?;
        let status = response.status();
        if status.is_success() {
            return Ok(());
        }
        let text = match fetch::unfollowed_redirect(&response) {
            Some(text) => text,
            None => response.text().await.unwrap_or_else(|_| "null".to_owned()),
        };
        let status = status.as_u16();
        Err(McpError::new(format!("Error POSTing to endpoint (HTTP {status}): {text}")))
    }
}
