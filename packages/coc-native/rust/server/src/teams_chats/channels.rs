//! Teams channels, read and written through Microsoft Graph with the Teams
//! messaging sign-in (Admin > Teams), not the chats' one. They have no live
//! events. The TypeScript twins are coc's `messaging/teams-channels-runtime.ts`
//! and coc-native's `src/teams/graph/graph-client.ts`. The tenant and the
//! account are read from the files Node saves, for every request.

use std::collections::HashSet;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use auth::{Account, AuthError, ErrorCode as AuthCode};
use coc_api::v1::{Channel, Team};
use coc_connector::graph_request::{
    graph_channel_messages_url, graph_message_payload, graph_page_url, graph_page_valid,
};
use coc_native_core::github::request::encode_uri_component;
use coc_native_core::providers::token::resolve_path;
use coc_native_core::repo_files::locale_compare;
use futures_util::future::try_join_all;
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use reqwest::{Method, Url};
use serde_json::Value;
use teams::http::HttpRequest;

use super::client::{Failure, Network};
use super::TeamsChats;
use crate::services::Code;
use crate::teams_sign_in::TeamsSignIn;

const GRAPH: &str = "https://graph.microsoft.com/v1.0";
/// How long the joined teams and their channels are reused.
const TEAMS_LIFE: Duration = Duration::from_secs(10 * 60);
/// Posts per page; Graph allows at most 50.
const POSTS_PAGE: u32 = 20;
const REPLIES_PAGE: u32 = 50;
/// Reply pages read for one post before giving up.
const MAX_REPLY_PAGES: usize = 20;
/// Teams whose channels are read at the same time.
const CHANNEL_READS: usize = 4;
const MAX_LIST_PAGES: usize = 100;

/// Where a Graph token comes from.
#[async_trait]
pub trait GraphTokens: Send + Sync {
    /// Never logged.
    async fn token(
        &self,
        sign_in: &TeamsSignIn,
        account: &Account,
        force_refresh: bool,
    ) -> Result<String, AuthError>;
}

/// The sign-in that Node keeps with auth-sdk.
pub struct StoredGraphTokens;

#[async_trait]
impl GraphTokens for StoredGraphTokens {
    async fn token(
        &self,
        sign_in: &TeamsSignIn,
        account: &Account,
        force_refresh: bool,
    ) -> Result<String, AuthError> {
        let token = sign_in.token(account, force_refresh, None).await?;
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis();
        if u128::from(token.expires_at) <= now {
            return Err(AuthError::new(AuthCode::TokenExpired));
        }
        Ok(token.access_token.expose().to_owned())
    }
}

/// Whether channels can be used now.
pub enum Access {
    /// Messages is turned off.
    Off,
    /// No tenant is set.
    NotSetUp,
    SignedOut,
    Ready(Box<Graph>),
}

/// The teams read last, and with which sign-in.
#[derive(Default)]
pub struct KnownTeams(Option<(String, Account, Instant, Vec<Team>)>);

/// One page of a channel's root posts, newest first.
pub struct Posts {
    pub posts: Vec<Value>,
    pub next_link: Option<String>,
}

/// Microsoft Graph as the signed-in user.
pub struct Graph {
    network: Network,
    sign_in: TeamsSignIn,
    /// `None` when the saved account can't be read.
    account: Option<Account>,
}

impl TeamsChats {
    pub fn channels(&self) -> Access {
        let (enabled, data_dir) = {
            let state = self.state();
            (state.enabled, state.data_dir.clone())
        };
        if !enabled {
            return Access::Off;
        }
        let Some((data_dir, network)) = data_dir.zip(self.0.network.clone()) else {
            return Access::NotSetUp;
        };
        let saved = std::fs::read(data_dir.join("teams-messaging.json")).unwrap_or_default();
        let saved: Value = serde_json::from_slice(&saved).unwrap_or_default();
        let text = |name: &str| saved[name].as_str().filter(|value| !value.is_empty());
        let Some(tenant) = text("tenantId") else { return Access::NotSetUp };
        let data_dir = resolve_path(&data_dir);
        let sign_in = TeamsSignIn::messaging(data_dir.as_ref(), tenant, text("clientId"));
        let Ok(sign_in) = sign_in else { return Access::NotSetUp };
        let account = match sign_in.account() {
            Ok(account) => Some(account),
            Err(error) if error.code == AuthCode::LoginRequired => return Access::SignedOut,
            Err(_) => None,
        };
        Access::Ready(Box::new(Graph { network, sign_in, account }))
    }

    /// The user's teams with their channels, sorted by name.
    pub async fn teams(&self, graph: &Graph, refresh: bool) -> Result<Vec<Team>, Failure> {
        // Held while reading, so requests at the same time read once.
        let mut known = self.0.teams.lock().await;
        let (namespace, account) = (&graph.sign_in.options.namespace, graph.account()?);
        if let Some((of, by, at, teams)) = &known.0 {
            if !refresh && of == namespace && by == account && at.elapsed() < TEAMS_LIFE {
                return Ok(teams.clone());
            }
        }
        known.0 = None;
        let teams = graph.read_teams().await?;
        known.0 = Some((namespace.clone(), account.clone(), Instant::now(), teams.clone()));
        Ok(teams)
    }
}

pub fn sign_in_again() -> Failure {
    Failure::new(Code::Unauthenticated, "Sign in to Teams in Admin > Teams to use channels")
}

/// Graph's answer is not what it documents.
fn unexpected() -> Failure {
    Failure::new(Code::Internal, "Teams returned an unexpected response")
}

/// What an HTTP status other than success means for the user.
fn refused(status: u16) -> Failure {
    let (code, message) = match status {
        401 => {
            (Code::Unauthenticated, "Teams sign-in was rejected; sign in again in Admin > Teams")
        }
        403 => (Code::PermissionDenied, "Teams refused access to this team or channel"),
        404 => (Code::NotFound, "Team, channel or post not found"),
        429 => (Code::ResourceExhausted, "Teams is rate limiting requests; try again shortly"),
        300..=399 => (Code::Unavailable, "Teams request failed"),
        500.. => {
            return Failure::new(
                Code::Unavailable,
                &format!("Teams is unavailable (HTTP {status})"),
            )
        }
        _ => {
            return Failure::new(
                Code::InvalidArgument,
                &format!("Teams rejected the request (HTTP {status})"),
            )
        }
    };
    Failure::new(code, message)
}

fn by_name(a: &str, b: &str) -> std::cmp::Ordering {
    locale_compare(&a.to_lowercase(), &b.to_lowercase())
}

fn text(value: &Value, name: &str) -> String {
    value[name].as_str().unwrap_or_default().to_owned()
}

impl Graph {
    fn account(&self) -> Result<&Account, Failure> {
        self.account.as_ref().ok_or_else(sign_in_again)
    }

    /// Whether `user`, a Graph user id, is the signed-in user.
    pub fn is_me(&self, user: &str) -> bool {
        self.account.as_ref().is_some_and(|me| me.id.eq_ignore_ascii_case(user))
    }

    pub async fn posts(
        &self,
        team: &str,
        channel: &str,
        next_link: Option<String>,
    ) -> Result<Posts, Failure> {
        let mut page = self.messages(team, channel, None, next_link, POSTS_PAGE).await?;
        page.posts.retain(|post| post["replyToId"].as_str().is_none_or(str::is_empty));
        Ok(page)
    }

    /// The replies to a post, up to 1,000, in Graph's order.
    pub async fn replies(
        &self,
        team: &str,
        channel: &str,
        post: &str,
    ) -> Result<Vec<Value>, Failure> {
        let mut replies = Vec::new();
        let mut next = None;
        for _ in 0..MAX_REPLY_PAGES {
            let page = self.messages(team, channel, Some(post), next, REPLIES_PAGE).await?;
            replies.extend(page.posts);
            next = page.next_link;
            if next.is_none() {
                break;
            }
        }
        Ok(replies)
    }

    /// Posts plain text, or replies to a post; answers the new message's id.
    pub async fn send(
        &self,
        team: &str,
        channel: &str,
        message: &str,
        reply_to: Option<&str>,
    ) -> Result<String, Failure> {
        let url = graph_channel_messages_url(
            GRAPH.into(),
            team.into(),
            channel.into(),
            reply_to.map(str::to_owned),
        );
        let url = Url::parse(&url).map_err(|_| unexpected())?;
        let body = graph_message_payload(message.into(), "text".into(), None);
        let sent = self.request(Method::POST, url, Some(body.into_bytes())).await?;
        let id = sent["id"].as_str().filter(|id| !id.trim().is_empty());
        id.map(str::to_owned).ok_or_else(unexpected)
    }

    async fn messages(
        &self,
        team: &str,
        channel: &str,
        post: Option<&str>,
        next_link: Option<String>,
        top: u32,
    ) -> Result<Posts, Failure> {
        let url = graph_page_url(
            GRAPH.into(),
            team.into(),
            channel.into(),
            post.map(str::to_owned),
            next_link,
            top,
            post.is_none(),
        );
        let url = url.and_then(|url| Url::parse(&url).ok()).ok_or_else(unexpected)?;
        let mut page = self.request(Method::GET, url, None).await?;
        if !graph_page_valid(page.to_string()) {
            return Err(unexpected());
        }
        let next_link = page["@odata.nextLink"].as_str().map(str::to_owned);
        let Value::Array(posts) = page["value"].take() else { return Err(unexpected()) };
        Ok(Posts { posts, next_link })
    }

    async fn read_teams(&self) -> Result<Vec<Team>, Failure> {
        let joined = self.list("me/joinedTeams").await?;
        let mut teams = Vec::with_capacity(joined.len());
        for some in joined.chunks(CHANNEL_READS) {
            teams.extend(try_join_all(some.iter().map(|team| self.read_team(team))).await?);
        }
        teams.sort_by(|a, b| by_name(&a.name, &b.name));
        Ok(teams)
    }

    async fn read_team(&self, team: &Value) -> Result<Team, Failure> {
        let id = text(team, "id");
        let channels = self.list(&format!("teams/{}/channels", encode_uri_component(&id))).await?;
        let mut channels: Vec<Channel> = channels
            .iter()
            .map(|channel| Channel {
                id: text(channel, "id"),
                team_id: id.clone(),
                name: text(channel, "displayName"),
                description: text(channel, "description"),
                archived: channel["isArchived"] == true,
                restricted: !matches!(&*text(channel, "membershipType"), "" | "standard"),
                ..Channel::default()
            })
            .collect();
        channels.sort_by(|a, b| by_name(&a.name, &b.name));
        let (name, description) = (text(team, "displayName"), text(team, "description"));
        Ok(Team { id, name, description, channels })
    }

    /// Every page of a collection; a next link may not leave it.
    async fn list(&self, collection: &str) -> Result<Vec<Value>, Failure> {
        let first = Url::parse(&format!("{GRAPH}/{collection}")).map_err(|_| unexpected())?;
        let mut values = Vec::new();
        let mut visited = HashSet::new();
        let mut next = Some(first.clone());
        while let Some(url) = next {
            let same = url.origin() == first.origin()
                && url.path() == first.path()
                && url.username().is_empty()
                && url.password().is_none()
                && url.fragment().is_none_or(str::is_empty);
            if !same || visited.len() >= MAX_LIST_PAGES || !visited.insert(url.to_string()) {
                return Err(unexpected());
            }
            let mut page = self.request(Method::GET, url, None).await?;
            next = match page.get("@odata.nextLink") {
                None => None,
                Some(link) => {
                    let link = link.as_str().and_then(|link| Url::parse(link).ok());
                    Some(link.ok_or_else(unexpected)?)
                }
            };
            let Value::Array(some) = page["value"].take() else { return Err(unexpected()) };
            values.extend(some);
        }
        Ok(values)
    }

    /// One request, sent again only with a new token after a 401.
    async fn request(
        &self,
        method: Method,
        url: Url,
        body: Option<Vec<u8>>,
    ) -> Result<Value, Failure> {
        let account = self.account()?;
        let mut refresh = false;
        loop {
            let token = self.network.graph.token(&self.sign_in, account, refresh).await;
            let bearer =
                token.ok().and_then(|token| HeaderValue::from_str(&format!("Bearer {token}")).ok());
            let mut bearer = bearer.ok_or_else(sign_in_again)?;
            bearer.set_sensitive(true);
            let mut headers = HeaderMap::from_iter([(AUTHORIZATION, bearer)]);
            if body.is_some() {
                headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
            }
            let request = HttpRequest {
                method: method.clone(),
                url: url.clone(),
                headers,
                body: body.clone(),
            };
            let answer = self.network.http.execute(request).await;
            let answer =
                answer.map_err(|_| Failure::new(Code::Unavailable, "Teams request failed"))?;
            match answer.status {
                401 if !refresh => refresh = true,
                200..=299 => {
                    let value = serde_json::from_slice(&answer.body).map_err(|_| unexpected())?;
                    return if matches!(value, Value::Object(_)) {
                        Ok(value)
                    } else {
                        Err(unexpected())
                    };
                }
                status => return Err(refused(status)),
            }
        }
    }
}
