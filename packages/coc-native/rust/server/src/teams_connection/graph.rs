//! Microsoft Graph for one Teams connection: finding or making its team and
//! channel, reading the channel, sending to it and its images. The TypeScript
//! twins are coc-native's `src/teams/graph/`. Every request has the account
//! the connection was made with; a refused token is renewed once.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use auth::Account;
use coc_connector::credentials::teams_graph_check;
use coc_connector::graph_images::{graph_channel_image_urls, graph_decode_html_entities};
use coc_connector::graph_policy::{graph_html_to_text, graph_http_failure};
use coc_connector::graph_request::{
    graph_channel_messages_url, graph_message_payload, graph_page_url, graph_page_valid,
    graph_retry_after_ms,
};
use coc_native_core::github::request::encode_uri_component;
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use reqwest::{Method, Url};
use serde::Serialize;
use serde_json::{json, Value};
use teams::http::{HttpRequest, HttpResponse};

use super::history::now_ms;
use crate::teams_chats::client::Network;
use crate::teams_sign_in::TeamsSignIn;

const GRAPH: &str = "https://graph.microsoft.com/v1.0";
/// Channels are read with the preview API.
const PREVIEW: &str = "https://graph.microsoft.com/beta";
const MAX_LIST_PAGES: usize = 100;
/// How long a new team may take, asked for every `TEAM_POLL`.
const TEAM_POLLS: usize = 30;
const TEAM_POLL: Duration = Duration::from_secs(2);
const SEND_TIMEOUT: Duration = Duration::from_secs(10);
/// A checked token is reused until this close to its end.
const MARGIN_MS: f64 = 60_000.0;

/// What a token is for, which is what it is checked for.
#[derive(Clone, Copy, PartialEq)]
pub enum Purpose {
    /// Finding or making the team and channel.
    Setup,
    Read,
    Write,
}

/// Why a read failed. The message is safe to show.
#[derive(Clone, Debug)]
pub struct Failure {
    pub message: String,
    /// The HTTP status Graph answered with.
    pub status: Option<u16>,
    pub retry_after_ms: Option<f64>,
}

impl From<&str> for Failure {
    fn from(message: &str) -> Self {
        Self { message: message.to_owned(), status: None, retry_after_ms: None }
    }
}

/// Why a send or a reaction failed, as Node's `TeamsOperationError` says it.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendFailure {
    pub message: String,
    pub code: String,
    /// `not-attempted`, `rejected`, or `unknown`: it may have been delivered.
    pub outcome: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<f64>,
}

impl SendFailure {
    pub fn new(message: &str, code: &str, outcome: &str) -> Self {
        let [message, code, outcome] = [message, code, outcome].map(str::to_owned);
        Self { message, code, outcome, retry_after_ms: None }
    }
}

/// A channel message as Node's handlers take it.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub channel_id: String,
    pub message_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_message_id: Option<String>,
    pub text: String,
    /// Where each image is; `null` for one that can't be read.
    pub images: Vec<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender_aad_id: Option<String>,
    pub bot_authored: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_date_time: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub initialization_replay: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub historical_selection_replay: bool,
}

impl Message {
    /// When it was written, if that can be read.
    pub fn at(&self) -> Option<i64> {
        let time = self.created_date_time.as_deref()?;
        Some(chrono::DateTime::parse_from_rfc3339(time).ok()?.timestamp_millis())
    }
}

/// One page of a channel's posts, or of a post's replies, oldest first.
pub struct Page {
    pub messages: Vec<Message>,
    pub next_link: Option<String>,
}

pub enum ImageFailure {
    Unsupported,
    AccessDenied,
    SizeLimit,
    Download,
}

impl ImageFailure {
    /// Node's `ImageDownloadErrorCode`.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Unsupported => "unsupported",
            Self::AccessDenied => "access-denied",
            Self::SizeLimit => "size-limit",
            Self::Download => "download",
        }
    }
}

pub struct Graph {
    network: Network,
    sign_in: TeamsSignIn,
    pub account: Account,
    /// The checked tokens for reads and for writes, and when they end.
    tokens: [Mutex<Option<(String, f64)>>; 2],
    /// The sign-in gave no token the last time.
    pub refused: AtomicBool,
}

fn protocol() -> Failure {
    "Graph returned an invalid message response".into()
}

fn succeeded(answer: &HttpResponse) -> bool {
    (200..300).contains(&answer.status)
}

fn header<'a>(answer: &'a HttpResponse, name: &str) -> Option<&'a str> {
    answer.headers.get(name)?.to_str().ok()
}

fn http_failure(answer: &HttpResponse, message: String) -> Failure {
    let retry_after = header(answer, "retry-after");
    let retry_after_ms =
        retry_after.and_then(|after| graph_retry_after_ms(after.into(), now_ms() as f64));
    Failure { message, status: Some(answer.status), retry_after_ms }
}

fn id_of(value: &Value) -> Option<&str> {
    value["id"].as_str().filter(|id| !id.trim().is_empty())
}

impl Graph {
    pub fn new(network: Network, sign_in: TeamsSignIn, account: Account) -> Self {
        let refused = AtomicBool::new(false);
        Self { network, sign_in, account, tokens: Default::default(), refused }
    }

    /// A token of the connection's account that allows `purpose`.
    pub async fn token(&self, purpose: Purpose, refresh: bool) -> Result<String, Failure> {
        let known = match purpose {
            Purpose::Setup => None,
            Purpose::Read => Some(&self.tokens[0]),
            Purpose::Write => Some(&self.tokens[1]),
        };
        let now = now_ms() as f64;
        if let Some(slot) = known.filter(|_| !refresh) {
            let slot = slot.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some((token, _)) = slot.as_ref().filter(|(_, ends)| *ends > now + MARGIN_MS) {
                return Ok(token.clone());
            }
        }
        let token = self.network.graph.token(&self.sign_in, &self.account, refresh).await;
        self.refused.store(token.is_err(), Ordering::Relaxed);
        let Some(slot) = known else {
            return token.map_err(|error| (&*error.to_string()).into());
        };
        let token = token.map_err(|error| {
            Failure::from(&*format!(
                "Graph credential unavailable ({:?}); authenticate the selected messaging account and reconnect",
                error.code
            ))
        })?;
        let checked = teams_graph_check(
            token.clone(),
            now,
            self.account.tenant.clone(),
            self.account.id.clone(),
            if purpose == Purpose::Read { "read" } else { "write" }.into(),
        );
        if let Some(failure) = checked.failure {
            return Err((&*failure).into());
        }
        *slot.lock().unwrap_or_else(PoisonError::into_inner) =
            Some((token.clone(), checked.expires_at_ms));
        Ok(token)
    }

    async fn send_once(
        &self,
        token: String,
        method: &Method,
        url: &Url,
        body: &Option<Vec<u8>>,
    ) -> Result<HttpResponse, Failure> {
        let mut bearer = HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|_| Failure::from("Invalid Graph credential"))?;
        bearer.set_sensitive(true);
        let mut headers = HeaderMap::from_iter([(AUTHORIZATION, bearer)]);
        if body.is_some() {
            headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        }
        let (method, url, body) = (method.clone(), url.clone(), body.clone());
        let answer = self.network.http.execute(HttpRequest { method, url, headers, body }).await;
        answer.map_err(|_| {
            "Graph channel read unavailable; check server connectivity and reconnect".into()
        })
    }

    async fn request(
        &self,
        purpose: Purpose,
        method: Method,
        url: Url,
        body: Option<Value>,
    ) -> Result<HttpResponse, Failure> {
        let body = body.map(|body| body.to_string().into_bytes());
        let token = self.token(purpose, false).await?;
        let answer = self.send_once(token, &method, &url, &body).await?;
        if answer.status != 401 {
            return Ok(answer);
        }
        let token = self.token(purpose, true).await?;
        self.send_once(token, &method, &url, &body).await
    }

    // Finding or making the team and channel.

    async fn get(&self, url: Url) -> Result<Value, Failure> {
        let answer = self.request(Purpose::Setup, Method::GET, url, None).await?;
        if !succeeded(&answer) {
            let message = format!("Graph API GET {}", answer.status);
            return Err(http_failure(&answer, message));
        }
        serde_json::from_slice(&answer.body).map_err(|_| protocol())
    }

    /// Every page of a collection of named things; a next link may not leave it.
    async fn list(&self, collection: &str) -> Result<Vec<(String, String)>, Failure> {
        let first = Url::parse(&format!("{GRAPH}/{collection}")).map_err(|_| protocol())?;
        let mut found = Vec::new();
        let mut visited = HashSet::new();
        let mut next = Some(first.clone());
        while let Some(url) = next {
            let same = url.origin() == first.origin()
                && url.path() == first.path()
                && url.username().is_empty()
                && url.password().is_none()
                && url.fragment().is_none_or(str::is_empty);
            if !same || visited.len() >= MAX_LIST_PAGES || !visited.insert(url.to_string()) {
                return Err(protocol());
            }
            let page = self.get(url).await?;
            next = match page.get("@odata.nextLink") {
                None => None,
                Some(link) => {
                    let link = link.as_str().and_then(|link| Url::parse(link).ok());
                    Some(link.ok_or_else(protocol)?)
                }
            };
            for item in page["value"].as_array().ok_or_else(protocol)? {
                let named = id_of(item).zip(item["displayName"].as_str()).ok_or_else(protocol)?;
                found.push((named.0.to_owned(), named.1.to_owned()));
            }
        }
        Ok(found)
    }

    /// The ids of the team and channel with these names, made if there are
    /// none. Of several with one name, the saved one.
    pub async fn resolve(
        &self,
        team_name: &str,
        channel_name: &str,
        saved: (Option<&str>, Option<&str>),
    ) -> Result<(String, String), Failure> {
        fn select(
            items: Vec<(String, String)>,
            name: &str,
            saved: Option<&str>,
        ) -> Result<Option<String>, Failure> {
            let same = |other: &str| other.to_lowercase() == name.to_lowercase();
            let mut ids: Vec<String> =
                items.into_iter().filter(|(_, other)| same(other)).map(|(id, _)| id).collect();
            if let Some(at) = ids.iter().position(|id| Some(&**id) == saved) {
                return Ok(Some(ids.swap_remove(at)));
            }
            match ids.len() {
                0 | 1 => Ok(ids.pop()),
                _ => Err("Multiple Teams targets match the configured name".into()),
            }
        }
        let known = select(self.list("me/joinedTeams").await?, team_name, saved.0)?;
        let saved_channel = saved.1.filter(|_| known.as_deref() == saved.0);
        let team = match known {
            Some(team) => team,
            None => self.create_team(team_name).await?,
        };
        let channels = format!("teams/{}/channels", encode_uri_component(&team));
        let channel = match select(self.list(&channels).await?, channel_name, saved_channel)? {
            Some(channel) => channel,
            None => self.create_channel(&channels, channel_name).await?,
        };
        Ok((team, channel))
    }

    async fn create_channel(&self, channels: &str, name: &str) -> Result<String, Failure> {
        let url = Url::parse(&format!("{GRAPH}/{channels}")).map_err(|_| protocol())?;
        let description = format!("CoC bridge channel — {name}");
        let body = json!({ "displayName": name, "description": description });
        let answer = self.request(Purpose::Setup, Method::POST, url, Some(body)).await?;
        if !succeeded(&answer) {
            let message = format!("Graph API POST {}", answer.status);
            return Err(http_failure(&answer, message));
        }
        let made: Value = serde_json::from_slice(&answer.body).map_err(|_| protocol())?;
        id_of(&made).map(str::to_owned).ok_or_else(protocol)
    }

    async fn create_team(&self, name: &str) -> Result<String, Failure> {
        let url = Url::parse(&format!("{GRAPH}/teams")).expect("an address");
        let body = json!({
            "template@odata.bind": format!("{GRAPH}/teamsTemplates('standard')"),
            "displayName": name,
            "description": format!("CoC Teams bridge — {name}"),
        });
        let answer = self.request(Purpose::Setup, Method::POST, url, Some(body)).await?;
        if answer.status == 202 {
            let made = header(&answer, "content-location").unwrap_or_default();
            let id = made
                .split_once("teams('")
                .and_then(|(_, rest)| rest.split_once("')"))
                .map(|(id, _)| id.to_owned())
                .filter(|id| !id.is_empty() && !id.contains('\''));
            let operation = header(&answer, "location").unwrap_or(made);
            let target = self.wait_for_team(operation).await?;
            return id
                .or(target)
                .ok_or_else(|| "Team creation accepted but could not determine team ID".into());
        }
        if !succeeded(&answer) {
            let message = format!("Graph API create team {}", answer.status);
            return Err(http_failure(&answer, message));
        }
        let made: Value = serde_json::from_slice(&answer.body).map_err(|_| protocol())?;
        id_of(&made).map(str::to_owned).ok_or_else(protocol)
    }

    /// Waits until Graph made the team; answers its id if Graph names it.
    async fn wait_for_team(&self, operation: &str) -> Result<Option<String>, Failure> {
        let base = Url::parse(&format!("{GRAPH}/")).expect("an address");
        let url = base.join(operation).map_err(|_| protocol())?;
        let clean = !operation.is_empty()
            && url.origin() == base.origin()
            && url.username().is_empty()
            && url.password().is_none()
            && url.fragment().is_none_or(str::is_empty)
            && is_team_operation(url.path());
        if !clean {
            return Err(protocol());
        }
        for _ in 0..TEAM_POLLS {
            tokio::time::sleep(TEAM_POLL).await;
            let operation = self.get(url.clone()).await?;
            match operation["status"].as_str() {
                Some("succeeded") => {
                    return Ok(operation["targetResourceId"].as_str().map(str::to_owned));
                }
                Some("failed") => return Err("Team creation failed".into()),
                _ => {}
            }
        }
        Err("Team provisioning timed out; reconnect to resolve the existing team".into())
    }

    // Reading the channel.

    /// A page of `root`'s replies, or of the channel's posts.
    pub async fn page(
        &self,
        (team, channel): (&str, &str),
        root: Option<&str>,
        next_link: Option<String>,
        top: u32,
    ) -> Result<Page, Failure> {
        let root_id = root.map(str::to_owned);
        let url = graph_page_url(
            PREVIEW.into(),
            team.into(),
            channel.into(),
            root_id.clone(),
            next_link,
            top,
            false,
        );
        let url = url.and_then(|url| Url::parse(&url).ok()).ok_or_else(protocol)?;
        let answer = self.request(Purpose::Read, Method::GET, url, None).await?;
        if !succeeded(&answer) {
            let message = match answer.status {
                401 => "Graph channel read authentication rejected (HTTP 401); sign in on the server host with the selected messaging account and reconnect".into(),
                403 => "Graph channel read denied (HTTP 403); verify delegated ChannelMessage.Read.All consent and channel membership for the selected messaging account, then reconnect".into(),
                status => format!("Graph API GET {status}"),
            };
            return Err(http_failure(&answer, message));
        }
        let text = String::from_utf8(answer.body).map_err(|_| protocol())?;
        if !graph_page_valid(text.clone()) {
            return Err(protocol());
        }
        let page: Value = serde_json::from_str(&text).map_err(|_| protocol())?;
        let messages = page["value"].as_array().into_iter().flatten();
        let mut messages: Vec<Message> =
            messages.map(|message| read_message(message, team, channel, &root_id)).collect();
        messages.sort_by_key(|message| message.at().unwrap_or(0));
        let next_link = page["@odata.nextLink"].as_str().map(str::to_owned);
        Ok(Page { messages, next_link })
    }

    /// An image of a message read here: its type and bytes.
    pub async fn image(
        &self,
        url: &str,
        max_bytes: usize,
    ) -> Result<(String, Vec<u8>), ImageFailure> {
        let url = Url::parse(url).map_err(|_| ImageFailure::Unsupported)?;
        if url.origin() != Url::parse(GRAPH).expect("an address").origin() {
            return Err(ImageFailure::Unsupported);
        }
        let answer = self.request(Purpose::Read, Method::GET, url, None).await;
        let answer = answer.map_err(|_| ImageFailure::Download)?;
        match answer.status {
            200 if answer.body.len() > max_bytes => Err(ImageFailure::SizeLimit),
            200 => {
                let kind = header(&answer, "content-type").unwrap_or_default();
                let kind = kind.split(';').next().unwrap_or_default().trim().to_lowercase();
                Ok((kind, answer.body))
            }
            403 => Err(ImageFailure::AccessDenied),
            _ => Err(ImageFailure::Download),
        }
    }

    // Sending.

    /// Posts HTML to the channel, or as a reply; answers the message's id.
    pub async fn send(
        &self,
        (team, channel): (&str, &str),
        html: &str,
        reply_to: Option<&str>,
    ) -> Result<String, SendFailure> {
        let attempted = Mutex::new("not-attempted");
        let set = |outcome| *attempted.lock().unwrap_or_else(PoisonError::into_inner) = outcome;
        let sent = self.send_message((team, channel), html, reply_to, set);
        tokio::time::timeout(SEND_TIMEOUT, sent).await.unwrap_or_else(|_| {
            let outcome = *attempted.lock().unwrap_or_else(PoisonError::into_inner);
            Err(SendFailure::new("Graph operation cancelled or timed out", "timeout", outcome))
        })
    }

    async fn send_message(
        &self,
        (team, channel): (&str, &str),
        html: &str,
        reply_to: Option<&str>,
        outcome: impl Fn(&'static str),
    ) -> Result<String, SendFailure> {
        let refused = |failure: Failure| {
            SendFailure::new(&failure.message, "authentication", "not-attempted")
        };
        let unreadable = || SendFailure::new(&protocol().message, "protocol", "unknown");
        let url = graph_channel_messages_url(
            GRAPH.into(),
            team.into(),
            channel.into(),
            reply_to.map(str::to_owned),
        );
        let url = Url::parse(&url).map_err(|_| {
            SendFailure::new("Invalid Teams channel", "invalid-target", "not-attempted")
        })?;
        let body = Some(graph_message_payload(html.into(), "html".into(), None).into_bytes());
        let mut refresh = false;
        let answer = loop {
            let token = self.token(Purpose::Write, refresh).await.map_err(refused)?;
            outcome("unknown");
            let answer = self.send_once(token, &Method::POST, &url, &body).await.map_err(|_| {
                let message = "Graph request failed without a definitive response";
                SendFailure::new(message, "network", "unknown")
            })?;
            if answer.status != 401 || refresh {
                break answer;
            }
            outcome("rejected");
            refresh = true;
        };
        if !succeeded(&answer) {
            let failure = graph_http_failure(answer.status.into());
            let message = format!("Graph request failed (HTTP {})", answer.status);
            let retry_after_ms = http_failure(&answer, String::new()).retry_after_ms;
            let (code, outcome) = (failure.code, failure.outcome);
            return Err(SendFailure { message, code, outcome, retry_after_ms });
        }
        let sent: Value = serde_json::from_slice(&answer.body).map_err(|_| unreadable())?;
        id_of(&sent).map(str::to_owned).ok_or_else(unreadable)
    }
}

/// `/v1.0/teams('<id>')/operations('<id>')`, or with `/<id>`.
fn is_team_operation(path: &str) -> bool {
    fn id<'a>(path: &'a str, name: &str) -> Option<&'a str> {
        let rest = path.strip_prefix(name)?;
        let (id, rest) = match rest.strip_prefix("('") {
            Some(quoted) => quoted.split_once("')")?,
            None => {
                let rest = rest.strip_prefix('/')?;
                rest.split_at(rest.find('/').unwrap_or(rest.len()))
            }
        };
        (!id.is_empty() && !id.contains('\'')).then_some(rest)
    }
    let rest = path.strip_prefix("/v1.0").and_then(|path| id(path, "/teams"));
    rest.and_then(|rest| id(rest, "/operations")) == Some("")
}

fn read_message(message: &Value, team: &str, channel: &str, root: &Option<String>) -> Message {
    let text = |value: &Value| value.as_str().map(str::to_owned);
    let message_id = text(&message["id"]).unwrap_or_default();
    let deleted = message["deletedDateTime"].as_str().is_some_and(|at| !at.is_empty());
    let html = text(&message["body"]["content"]).filter(|_| !deleted).unwrap_or_default();
    let images = if deleted {
        Vec::new()
    } else {
        graph_channel_image_urls(
            html.clone(),
            team.into(),
            channel.into(),
            message_id.clone(),
            root.clone(),
            message.get("attachments").map(Value::to_string),
        )
    };
    let user = &message["from"]["user"];
    Message {
        channel_id: channel.into(),
        message_id,
        reply_to_message_id: root.clone(),
        text: graph_decode_html_entities(graph_html_to_text(html)).trim().to_owned(),
        images,
        sender_name: text(&user["displayName"]),
        sender_aad_id: text(&user["id"]),
        bot_authored: !message["from"]["application"].is_null(),
        created_date_time: text(&message["createdDateTime"]),
        initialization_replay: false,
        historical_selection_replay: false,
    }
}

#[cfg(test)]
mod tests {
    use super::is_team_operation;

    #[test]
    fn only_a_teams_operation_is_asked_about() {
        for path in ["/v1.0/teams('t')/operations('o')", "/v1.0/teams/t/operations/o"] {
            assert!(is_team_operation(path), "{path}");
        }
        for path in [
            "/v1.0/teams('t')",
            "/v1.0/teams('')/operations('o')",
            "/v1.0/teams/t/operations/o/more",
            "/beta/teams/t/operations/o",
            "/v1.0/users/t/operations/o",
        ] {
            assert!(!is_team_operation(path), "{path}");
        }
    }
}
