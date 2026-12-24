//! A made-up Microsoft Graph for the Teams channel bridge: nothing here reaches
//! Teams or a credential store.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use auth::{Account, AuthError, ErrorCode};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use coc_server::teams_chats::channels::GraphTokens;
use coc_server::teams_chats::client::{Network, TokenSource};
use coc_server::teams_sign_in::TeamsSignIn;
use serde_json::{json, Value};
use teams::http::{HttpRequest, HttpResponse, HttpTransport};
use teams::mock::MockTeamsServer;

pub const TENANT: &str = "11111111-1111-4111-8111-111111111111";
pub const ME: &str = "22222222-2222-4222-8222-222222222222";
pub const TEAMS: &str = "GET /v1.0/me/joinedTeams";
pub const CHANNELS: &str = "/v1.0/teams/t1/channels";
pub const POSTS: &str = "GET /beta/teams/t1/channels/c1/messages?$top=50";
pub const SEND: &str = "POST /v1.0/teams/t1/channels/c1/messages";

/// A status, a body and headers.
type Answer = (u16, Value, Vec<(&'static str, String)>);

/// Graph's answers by `METHOD path`, and what was asked.
#[derive(Default)]
pub struct Graph {
    answers: Mutex<HashMap<String, Answer>>,
    got: Mutex<Vec<(String, Value)>>,
}

impl Graph {
    /// A team with a channel, and nothing in it.
    pub fn with_channel() -> Arc<Self> {
        let graph = Arc::new(Self::default());
        graph.answer(TEAMS, 200, page(json!([{ "id": "t1", "displayName": "COC" }])));
        let channels = page(json!([{ "id": "c1", "displayName": "coc-host" }]));
        graph.answer(&format!("GET {CHANNELS}"), 200, channels);
        graph.answer(POSTS, 200, page(json!([])));
        graph
    }

    pub fn answer(&self, request: &str, status: u16, body: Value) {
        self.answers.lock().unwrap().insert(request.into(), (status, body, Vec::new()));
    }

    pub fn header(&self, request: &str, name: &'static str, value: &str) {
        let mut answers = self.answers.lock().unwrap();
        answers.get_mut(request).unwrap().2.push((name, value.into()));
    }

    pub fn got(&self, request: &str) -> Vec<Value> {
        let got = self.got.lock().unwrap();
        got.iter().filter(|(of, _)| of == request).map(|(_, body)| body.clone()).collect()
    }
}

#[async_trait]
impl HttpTransport for Graph {
    async fn execute(&self, request: HttpRequest) -> teams::Result<HttpResponse> {
        let path = request.url.as_str().strip_prefix("https://graph.microsoft.com").unwrap();
        let key = format!("{} {path}", request.method);
        let body = request.body.map_or(Value::Null, |body| serde_json::from_slice(&body).unwrap());
        self.got.lock().unwrap().push((key.clone(), body));
        let found = self.answers.lock().unwrap().get(&key).cloned();
        let (status, body, headers) = found.unwrap_or_else(|| panic!("unexpected: {key}"));
        // Text is an image's bytes.
        let body = body.as_str().map_or_else(|| body.to_string(), str::to_owned).into_bytes();
        let headers =
            headers.iter().map(|(name, value)| (name.parse().unwrap(), value.parse().unwrap()));
        Ok(HttpResponse { status, headers: headers.collect(), body })
    }
}

struct Tokens;

#[async_trait]
impl GraphTokens for Tokens {
    async fn token(
        &self,
        _: &TeamsSignIn,
        account: &Account,
        _: bool,
    ) -> Result<String, AuthError> {
        if account.id != ME {
            return Err(AuthError::new(ErrorCode::InteractionRequired));
        }
        let claims = json!({
            "aud": "https://graph.microsoft.com", "tid": TENANT, "oid": ME, "exp": 99_999_999_999u64,
            "scp": "ChannelMessage.Read.All ChannelMessage.Send",
        });
        Ok(format!("h.{}.s", URL_SAFE_NO_PAD.encode(claims.to_string())))
    }
}

#[async_trait]
impl TokenSource for Tokens {
    async fn token(&self, _: bool) -> Option<String> {
        None
    }
}

pub fn network(graph: &Arc<Graph>) -> Network {
    Network {
        sign_in: None,
        tokens: Arc::new(Tokens),
        http: graph.clone(),
        live: Arc::new(MockTeamsServer::new("me", "Me")),
        graph: Arc::new(Tokens),
    }
}

/// Signs `user` in for the bridge in this data directory.
pub fn sign_in(data_dir: &Path, user: &str) {
    let sign_in = TeamsSignIn::messaging(data_dir, TENANT, None).unwrap();
    let folder = sign_in.options.coordination_dir;
    std::fs::create_dir_all(&folder).unwrap();
    let account = json!({
        "fingerprint": folder.file_name().unwrap().to_str(),
        "account": { "id": user, "tenant": TENANT },
    });
    std::fs::write(folder.join("account.json"), account.to_string()).unwrap();
}

pub fn post(id: &str, at: &str, html: &str) -> Value {
    json!({
        "id": id, "createdDateTime": at, "body": { "content": html },
        "from": { "user": { "id": "u1", "displayName": "Ada" } },
    })
}

pub fn page(posts: Value) -> Value {
    json!({ "value": posts })
}

pub const BEFORE: &str = "2020-01-01T00:00:00Z";
pub const AFTER: &str = "2999-01-01T00:00:00Z";
