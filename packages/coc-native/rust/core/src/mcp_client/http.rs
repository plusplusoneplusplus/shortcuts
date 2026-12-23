//! Streamable HTTP: every message is a POST, answered with JSON or an event
//! stream. A stream that breaks before its answer is resumed when the server
//! gave its events ids. One more stream (a GET) carries what the server sends
//! by itself, for servers that offer it.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use coc_base::CancellationToken;
use reqwest::header::{HeaderMap, ACCEPT, CONTENT_TYPE};
use reqwest::{Client, Method, Response};
use url::Url;

use super::events::EventReader;
use super::fetch;
use super::session::{Delivered, Inbox, McpError};
use crate::transcripts::json::Json;

const MAX_RETRIES: i32 = 2;
const FIRST_DELAY_MS: f64 = 1000.0;
const DELAY_GROWTH: f64 = 1.5;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Request,
    Notification,
    /// The notification that ends the handshake, after which the server's own
    /// stream is opened.
    Initialized,
}

#[derive(Default)]
struct Negotiated {
    session: Option<String>,
    version: Option<String>,
    retry_ms: Option<u64>,
}

pub struct Http {
    client: Client,
    url: Url,
    /// The configured headers, which win over the client's own.
    headers: HeaderMap,
    negotiated: Mutex<Negotiated>,
    inbox: Arc<Inbox>,
    stop: CancellationToken,
}

impl Http {
    pub fn new(
        url: &str,
        headers: &[(String, String)],
        inbox: Arc<Inbox>,
    ) -> Result<Arc<Self>, McpError> {
        Ok(Arc::new(Self {
            client: fetch::client()?,
            url: fetch::parse_url(url)?,
            headers: fetch::header_map(headers)?,
            negotiated: Mutex::default(),
            inbox,
            stop: CancellationToken::new(),
        }))
    }

    pub fn set_protocol_version(&self, version: &str) {
        self.negotiate(|it| it.version = Some(version.to_owned()));
    }

    pub fn close(&self) {
        self.stop.cancel();
        self.inbox.close();
    }

    fn negotiate<T>(&self, change: impl FnOnce(&mut Negotiated) -> T) -> T {
        change(&mut self.negotiated.lock().unwrap_or_else(PoisonError::into_inner))
    }

    fn common_headers(&self) -> HeaderMap {
        let mut headers = HeaderMap::new();
        self.negotiate(|it| {
            if let Some(session) = &it.session {
                headers.insert("mcp-session-id", fetch::header(session));
            }
            if let Some(version) = &it.version {
                headers.insert("mcp-protocol-version", fetch::header(version));
            }
        });
        headers.extend(self.headers.clone());
        headers
    }

    /// Posts a message. Its answer reaches the inbox, from an event stream
    /// possibly after this returned.
    pub async fn send(self: &Arc<Self>, message: String, kind: Kind) -> Result<(), McpError> {
        tokio::select! {
            sent = self.post(message, kind) => sent,
            () = self.stop.cancelled() => Err(McpError::cancelled()),
        }
    }

    async fn post(self: &Arc<Self>, message: String, kind: Kind) -> Result<(), McpError> {
        let mut headers = self.common_headers();
        headers.insert(CONTENT_TYPE, fetch::header("application/json"));
        headers.insert(ACCEPT, fetch::header("application/json, text/event-stream"));
        let body = Some(message.trim_end().to_owned());
        let response = fetch::send(&self.client, Method::POST, &self.url, headers, body).await?;
        let session = response.headers().get("mcp-session-id").and_then(|it| it.to_str().ok());
        if let Some(session) = session.filter(|session| !session.is_empty()) {
            self.negotiate(|it| it.session = Some(session.to_owned()));
        }
        let status = response.status();
        if !status.is_success() {
            let redirect = fetch::unfollowed_redirect(&response);
            let text = match redirect {
                Some(text) => text,
                None => response.text().await.unwrap_or_else(|_| "null".to_owned()),
            };
            return Err(McpError::status(
                status.as_u16(),
                format!("Streamable HTTP error: Error POSTing to endpoint: {text}"),
            ));
        }
        if status.as_u16() == 202 {
            if kind == Kind::Initialized {
                let http = Arc::clone(self);
                self.spawn(async move {
                    if let Ok(Some(stream)) = http.open_stream(None).await {
                        http.follow(stream, true).await;
                    }
                });
            }
            return Ok(());
        }
        if kind != Kind::Request {
            return Ok(());
        }
        match fetch::media_type(&response).as_deref() {
            Some("text/event-stream") => {
                let http = Arc::clone(self);
                self.spawn(async move { http.follow(response, false).await });
                Ok(())
            }
            Some("application/json") => {
                let text = response.text().await.map_err(|_| McpError::new("terminated"))?;
                let answer = Json::parse(&text)
                    .ok_or_else(|| McpError::new("The MCP server answered invalid JSON"))?;
                self.deliver(&answer);
                Ok(())
            }
            other => {
                let got = other.unwrap_or("null");
                Err(McpError::new(format!("Streamable HTTP error: Unexpected content type: {got}")))
            }
        }
    }

    fn spawn(&self, task: impl std::future::Future<Output = ()> + Send + 'static) {
        let stop = self.stop.clone();
        tokio::spawn(async move {
            tokio::select! {
                () = task => {}
                () = stop.cancelled() => {}
            }
        });
    }

    /// Whether `message` (or one of a batch) answered a request.
    fn deliver(self: &Arc<Self>, message: &Json) -> bool {
        if let Some(batch) = message.as_array() {
            let answers = batch.iter().filter(|one| self.deliver(one)).count();
            return answers > 0;
        }
        match self.inbox.deliver(message) {
            Delivered::Nothing => false,
            Delivered::Response => true,
            Delivered::Reply(line) => {
                let http = Arc::clone(self);
                self.spawn(async move {
                    let _ = Box::pin(http.post(line, Kind::Notification)).await;
                });
                false
            }
        }
    }

    /// The server's event stream, from after `last` on; `None` when it has
    /// none.
    async fn open_stream(&self, last: Option<&str>) -> Result<Option<Response>, McpError> {
        let mut headers = self.common_headers();
        headers.insert(ACCEPT, fetch::header("text/event-stream"));
        if let Some(last) = last {
            headers.insert("last-event-id", fetch::header(last));
        }
        let response = fetch::send(&self.client, Method::GET, &self.url, headers, None).await?;
        match response.status() {
            status if status.is_success() => Ok(Some(response)),
            status if status.as_u16() == 405 => Ok(None),
            status => Err(McpError::status(status.as_u16(), "Failed to open SSE stream")),
        }
    }

    /// Delivers a stream's messages, and those of the streams that resume it.
    async fn follow(self: &Arc<Self>, mut stream: Response, mut resumable: bool) {
        let mut last: Option<String> = None;
        loop {
            let mut reader = EventReader::default();
            let mut answered = false;
            while let Ok(Some(chunk)) = stream.chunk().await {
                for event in reader.push(&chunk) {
                    if let Some(id) = event.id.filter(|id| !id.is_empty()) {
                        last = Some(id);
                        resumable = true;
                    }
                    if event.name.as_deref().is_none_or(|name| name == "message") {
                        let message = Json::parse(&event.data);
                        answered |= message.is_some_and(|message| self.deliver(&message));
                    }
                }
                if let Some(retry) = reader.retry_ms {
                    self.negotiate(|it| it.retry_ms = Some(retry));
                }
            }
            if answered || !resumable {
                return;
            }
            let mut resumed = None;
            for attempt in 0..MAX_RETRIES {
                let backoff = (FIRST_DELAY_MS * DELAY_GROWTH.powi(attempt)) as u64;
                let delay = self.negotiate(|it| it.retry_ms).unwrap_or(backoff);
                tokio::time::sleep(Duration::from_millis(delay)).await;
                match self.open_stream(last.as_deref()).await {
                    Ok(Some(stream)) => {
                        resumed = Some(stream);
                        break;
                    }
                    Ok(None) => return,
                    Err(_) => {}
                }
            }
            match resumed {
                Some(next) => stream = next,
                None => return,
            }
        }
    }
}
