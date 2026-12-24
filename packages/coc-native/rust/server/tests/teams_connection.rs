//! The Teams channel bridge against a made-up Microsoft Graph and a fake Node
//! server: nothing here reaches Teams or a credential store.

mod common;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use auth::{Account, AuthError, ErrorCode};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use coc_server::chat_database::ChatDatabase;
use coc_server::stores::Stores;
use coc_server::teams_answers::{SendFailure, Target, TeamsChannel};
use coc_server::teams_chats::channels::GraphTokens;
use coc_server::teams_chats::client::{Network, TokenSource};
use coc_server::teams_connection::{Pace, TeamsConnection};
use coc_server::teams_sign_in::TeamsSignIn;
use common::{Answers, Front, NodeAnswer};
use serde_json::{json, Value};
use teams::http::{HttpRequest, HttpResponse, HttpTransport};
use teams::mock::MockTeamsServer;

const TENANT: &str = "11111111-1111-4111-8111-111111111111";
const ME: &str = "22222222-2222-4222-8222-222222222222";
const TEAMS: &str = "GET /v1.0/me/joinedTeams";
const CHANNELS: &str = "/v1.0/teams/t1/channels";
const POSTS: &str = "GET /beta/teams/t1/channels/c1/messages?$top=50";
const SEND: &str = "POST /v1.0/teams/t1/channels/c1/messages";

/// A status, a body and headers.
type Answer = (u16, Value, Vec<(&'static str, String)>);

/// Graph's answers by `METHOD path`, and what was asked.
#[derive(Default)]
struct Graph {
    answers: Mutex<HashMap<String, Answer>>,
    got: Mutex<Vec<(String, Value)>>,
}

impl Graph {
    fn answer(&self, request: &str, status: u16, body: Value) {
        self.answers.lock().unwrap().insert(request.into(), (status, body, Vec::new()));
    }

    fn header(&self, request: &str, name: &'static str, value: &str) {
        let mut answers = self.answers.lock().unwrap();
        answers.get_mut(request).unwrap().2.push((name, value.into()));
    }

    fn got(&self, request: &str) -> Vec<Value> {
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

/// What Node has and does.
#[derive(Default)]
struct Node {
    threads: Value,
    known: Value,
    /// Why it can't take a message.
    refuses: Option<String>,
    found: Vec<Value>,
    messages: Vec<Value>,
}

struct Setup {
    graph: Arc<Graph>,
    node: Arc<Mutex<Node>>,
    front: Front,
    dir: tempfile::TempDir,
    connection: TeamsConnection,
}

fn post(id: &str, at: &str, html: &str) -> Value {
    json!({
        "id": id, "createdDateTime": at, "body": { "content": html },
        "from": { "user": { "id": "u1", "displayName": "Ada" } },
    })
}

fn page(posts: Value) -> Value {
    json!({ "value": posts })
}

const BEFORE: &str = "2020-01-01T00:00:00Z";
const AFTER: &str = "2999-01-01T00:00:00Z";

impl Setup {
    /// Signed in, with a team and a channel, and nothing in it.
    async fn new() -> Setup {
        let graph = Arc::new(Graph::default());
        graph.answer(TEAMS, 200, page(json!([{ "id": "t1", "displayName": "COC" }])));
        let channels = page(json!([{ "id": "c1", "displayName": "coc-host" }]));
        graph.answer(&format!("GET {CHANNELS}"), 200, channels);
        graph.answer(POSTS, 200, page(json!([])));
        let node = Arc::new(Mutex::new(Node {
            threads: json!({ "readReplies": false, "observe": true, "roots": [] }),
            ..Node::default()
        }));
        let network = Network {
            tokens: Arc::new(Tokens),
            http: graph.clone(),
            live: Arc::new(MockTeamsServer::new("me", "Me")),
            graph: Arc::new(Tokens),
        };
        let dir = tempfile::tempdir().unwrap();
        let chats = ChatDatabase::default();
        chats.open(dir.path().to_str().unwrap()).unwrap();
        let short = Duration::from_millis(20);
        let pace = Pace { active: short, idle: short, idle_after: short };
        let connection = TeamsConnection::new(chats.clone(), Some(network), pace);
        let stores = Stores {
            chats: Some(chats),
            teams_connection: Some(connection.clone()),
            ..Stores::default()
        };
        let answer = |reply: fn(&mut Node, Value) -> Value| {
            let node = node.clone();
            NodeAnswer::reply(move |body| {
                let body = serde_json::from_str(body).unwrap();
                json!({ "result": reply(&mut node.lock().unwrap(), body) }).to_string()
            })
        };
        let answers = Answers::from([
            (
                "teams-channel-threads",
                answer(|node, mut body| {
                    let found = body["found"].as_array_mut().unwrap();
                    node.found.append(found);
                    node.threads.clone()
                }),
            ),
            ("teams-channel-known", answer(|node, _| node.known.clone())),
            (
                "teams-channel-message",
                answer(|node, body| {
                    node.messages.push(body);
                    json!({ "error": node.refuses })
                }),
            ),
        ]);
        let front = Front::start_with("MESSAGING_SERVICE", stores, answers, None).await;
        let setup = Setup { graph, node, front, dir, connection };
        setup.sign_in(ME);
        setup.call("configure", json!({ "dataDir": setup.dir.path(), "hostname": "host" })).await;
        setup.call("update", json!({ "tenantId": TENANT, "enabled": true })).await;
        setup
    }

    fn sign_in(&self, user: &str) {
        let sign_in = TeamsSignIn::messaging(self.dir.path(), TENANT, None).unwrap();
        let folder = sign_in.options.coordination_dir;
        std::fs::create_dir_all(&folder).unwrap();
        let account = json!({
            "fingerprint": folder.file_name().unwrap().to_str(),
            "account": { "id": user, "tenant": TENANT },
        });
        std::fs::write(folder.join("account.json"), account.to_string()).unwrap();
    }

    async fn call(&self, op: &str, body: Value) -> Value {
        let mut answer = self.front.store(&format!("teams_connection/{op}"), body).await;
        assert!(answer["result"].is_object(), "{op}: {answer}");
        answer["result"].take()
    }

    async fn connect(&self) -> Value {
        self.call("connect", json!({ "observe": true })).await
    }

    async fn shown(&self) -> Value {
        self.call("status", Value::Null).await["status"]["shown"].take()
    }

    fn saved(&self) -> Value {
        let saved = std::fs::read(self.dir.path().join("teams-messaging.json")).unwrap();
        serde_json::from_slice(&saved).unwrap()
    }

    /// Waits until `ready` answers something.
    async fn until<T>(&self, what: &str, mut ready: impl FnMut(&Node) -> Option<T>) -> T {
        for _ in 0..500 {
            if let Some(found) = ready(&self.node.lock().unwrap()) {
                return found;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("never happened: {what}");
    }

    /// Waits for a few more polls.
    async fn polls(&self) {
        let seen = self.graph.got(POSTS).len();
        let polled = |_: &Node| (self.graph.got(POSTS).len() > seen + 2).then_some(());
        self.until("three more polls", polled).await;
    }
}

#[tokio::test]
async fn connects_and_hands_on_what_is_new() {
    let setup = Setup::new().await;
    let old = post("1", BEFORE, "old");
    setup.graph.answer(POSTS, 200, page(json!([old])));
    let connected = setup.connect().await;
    assert_eq!(connected["value"], Value::Null, "{connected}");
    let shown = &connected["status"]["shown"];
    assert_eq!(
        (&shown["status"], &shown["authStatus"]),
        (&json!("connected"), &json!("authenticated"))
    );
    assert_eq!((&shown["teamId"], &shown["channelId"]), (&json!("t1"), &json!("c1")));
    assert_eq!(connected["status"]["accountId"], ME);
    assert_eq!(setup.saved()["channelId"], "c1");
    setup.polls().await;

    let image =
        "https://graph.microsoft.com/v1.0/teams/t1/channels/c1/messages/2/hostedContents/a/$value";
    let new = post("2", AFTER, &format!("<p>a &amp; b</p><img src=\"{image}\">"));
    // A page is newest first.
    setup.graph.answer(POSTS, 200, page(json!([new, old])));
    let got = setup.until("the message", |node| node.messages.first().cloned()).await;
    let message = &got["message"];
    assert_eq!((&message["messageId"], &message["text"]), (&json!("2"), &json!("a & b")));
    assert_eq!((&message["senderName"], &message["botAuthored"]), (&json!("Ada"), &json!(false)));
    assert_eq!(message["images"], json!([image]));
    assert_eq!(got["connection"], connected["status"]["connection"]);
    assert_eq!(got["status"]["shown"]["status"], "connected");

    let of = image.strip_prefix("https://graph.microsoft.com").unwrap();
    setup.graph.answer(&format!("GET {of}"), 200, json!("PNG"));
    setup.graph.header(&format!("GET {of}"), "content-type", "Image/PNG; charset=x");
    let load = |url: &str, max: u32| json!({ "url": url, "maxBytes": max, "connection": got["connection"] });
    let loaded = setup.call("image", load(image, 3)).await;
    assert_eq!(loaded["value"], json!({ "mimeType": "image/png", "data": "UE5H" }));
    assert_eq!(setup.call("image", load(image, 2)).await["value"], json!({ "code": "size-limit" }));
    let elsewhere = setup.call("image", load("https://example.com/a.png", 9)).await;
    assert_eq!(elsewhere["value"], json!({ "code": "unsupported" }));

    setup.polls().await;
    assert_eq!(setup.node.lock().unwrap().messages.len(), 1);
    let told = setup.front.node_got();
    let told = told.iter().rfind(|(path, _)| path.ends_with("/event/teams-connection-status"));
    let last: Value = serde_json::from_str(&told.unwrap().1).unwrap();
    assert!(last["status"].as_str().unwrap().contains("\"connected\""));
}

#[tokio::test]
async fn sends_and_knows_its_own_messages() {
    let setup = Setup::new().await;
    let send = |connection: &Value| json!({ "html": "<b>hi</b>", "connection": connection, "observe": true });
    let not_sent = setup.call("send", send(&Value::Null)).await;
    assert_eq!(not_sent["error"]["kind"], "not-sent");

    let first = setup.connect().await["status"]["connection"].clone();
    setup.graph.answer(SEND, 201, json!({ "id": "9" }));
    let sent = setup.call("send", send(&first)).await;
    assert_eq!(sent["value"], json!({ "messageId": "9", "teamId": "t1", "channelId": "c1" }));
    let body = json!({ "body": { "content": "<b>hi</b>", "contentType": "html" } });
    assert_eq!(setup.graph.got(SEND), [body]);
    let newest = post("10", AFTER, "next");
    setup.graph.answer(POSTS, 200, page(json!([newest, post("9", AFTER, "hi")])));
    setup.until("the next message", |node| node.messages.first().cloned()).await;
    assert_eq!(setup.node.lock().unwrap().messages.len(), 1);

    let reply = "POST /v1.0/teams/t1/channels/c1/messages/10/replies";
    setup.graph.answer(reply, 429, Value::Null);
    setup.graph.header(reply, "retry-after", "3");
    let refused = setup.call("send", json!({ "html": "x", "replyTo": "10" })).await;
    let error = json!({
        "kind": "send", "message": "Graph request failed (HTTP 429)", "code": "rate-limited",
        "outcome": "rejected", "retryAfterMs": 3000.0,
    });
    assert_eq!(refused["error"], error);
    setup.graph.answer(reply, 401, Value::Null);
    let refused = setup.call("send", json!({ "html": "x", "replyTo": "10" })).await;
    assert_eq!(refused["error"]["code"], "authentication");
    // Once more with a new token.
    assert_eq!(setup.graph.got(reply).len(), 3);
    let like = json!({ "channelId": "c1", "messageId": "10" });
    let unset = setup.call("react", like).await["error"].take();
    assert_eq!(
        (&unset["code"], &unset["outcome"]),
        (&json!("configuration"), &json!("not-attempted"))
    );

    let again = setup.connect().await;
    assert_ne!(again["status"]["connection"], first);
    let late = setup.call("send", send(&first)).await;
    assert_eq!(late["error"]["kind"], "not-sent");

    let attempts = setup.call("attempts", Value::Null).await["value"].take();
    let results: Vec<&Value> =
        attempts.as_array().unwrap().iter().map(|attempt| &attempt["result"]).collect();
    assert_eq!(results, [&Value::Null, &json!("superseded")]);
    assert_eq!(attempts[1]["stage"], "connected");
    assert_eq!(attempts[1]["totals"]["reply-accepted"], 1);
    assert_eq!(attempts[1]["totals"]["inbound-observed"], 1);
}

/// The answers use the connection without Node.
#[tokio::test]
async fn answers_go_to_the_channel_they_are_for() {
    let setup = Setup::new().await;
    let channel: &dyn TeamsChannel = &setup.connection;
    let ours = Target { team: "t1".into(), channel: "c1".into() };
    assert_eq!(channel.target(), None);
    assert_eq!(channel.send(&ours, "a", None).await, Err(SendFailure::NotSent));
    setup.connect().await;
    assert_eq!(channel.target().as_ref(), Some(&ours));
    let other = Target { channel: "c2".into(), ..ours.clone() };
    assert_eq!(channel.send(&other, "a", None).await, Err(SendFailure::NotSent));

    let reply = "POST /v1.0/teams/t1/channels/c1/messages/10/replies";
    setup.graph.answer(reply, 201, json!({ "id": "11" }));
    assert_eq!(channel.send(&ours, "a", Some("10")).await, Ok("11".into()));
    setup.graph.answer(reply, 429, Value::Null);
    setup.graph.header(reply, "retry-after", "3");
    let refused = SendFailure::Refused {
        message: "Graph request failed (HTTP 429)".into(),
        retry_after_ms: Some(3000.0),
    };
    assert_eq!(channel.send(&ours, "a", Some("10")).await, Err(refused));
    // Accepted, but nobody knows as what.
    setup.graph.answer(reply, 201, json!({}));
    let unknown = channel.send(&ours, "a", Some("10")).await;
    assert!(matches!(unknown, Err(SendFailure::Unknown(_))), "{unknown:?}");

    setup.call("update", json!({ "enabled": false })).await;
    assert_eq!(channel.target(), None);
}

#[tokio::test]
async fn reads_the_threads_node_has() {
    let setup = Setup::new().await;
    let replies =
        |root: &str| format!("GET /beta/teams/t1/channels/c1/messages/{root}/replies?$top=50");
    setup.node.lock().unwrap().threads =
        json!({ "readReplies": true, "observe": false, "roots": ["bound"] });
    setup.node.lock().unwrap().known = json!([null, null, "own"]);
    let older = "https://graph.microsoft.com/beta/teams/t1/channels/c1/messages?$skiptoken=2";
    let mut first = page(json!([post("root", BEFORE, "a post")]));
    first["@odata.nextLink"] = older.into();
    setup.graph.answer(POSTS, 200, first);
    let older = format!("GET {}", older.strip_prefix("https://graph.microsoft.com").unwrap());
    setup.graph.answer(&older, 200, page(json!([post("old", BEFORE, "an old post")])));
    for root in ["root", "old", "bound"] {
        setup.graph.answer(&replies(root), 200, page(json!([])));
    }
    let told = page(json!([post("r3", AFTER, "sent"), post("r2", AFTER, "a question")]));
    setup.graph.answer(&replies("bound"), 200, told);
    setup.node.lock().unwrap().known = json!([null, null, "own", null]);
    setup.connect().await;
    let got = setup.until("the reply", |node| node.messages.first().cloned()).await;
    let message = &got["message"];
    assert_eq!(
        (&message["replyToMessageId"], &message["messageId"]),
        (&json!("bound"), &json!("r2"))
    );
    let found = setup.node.lock().unwrap().found.clone();
    let found: Vec<(&Value, &Value)> =
        found.iter().map(|post| (&post["messageId"], &post["initializationReplay"])).collect();
    assert_eq!(found, [(&json!("root"), &Value::Null), (&json!("old"), &json!(true))]);
}

#[tokio::test]
async fn a_failed_poll_is_shown_and_tried_again() {
    let setup = Setup::new().await;
    setup.node.lock().unwrap().refuses = Some("busy".into());
    setup.connect().await;
    setup.polls().await;
    setup.graph.answer(POSTS, 200, page(json!([post("2", AFTER, "hi")])));
    setup.until("the message again", |node| (node.messages.len() > 1).then_some(())).await;
    assert_eq!(setup.shown().await["error"], "busy");
    setup.node.lock().unwrap().refuses = None;
    setup.polls().await;
    setup.polls().await;
    assert_eq!(setup.shown().await["error"], Value::Null);

    setup.graph.answer(POSTS, 403, Value::Null);
    setup.polls().await;
    let shown = setup.shown().await;
    assert!(shown["error"].as_str().unwrap().starts_with("Graph channel read denied (HTTP 403)"));
    assert_eq!(shown["status"], "connected");
    setup.call("disconnect", json!({})).await;
    let shown = setup.shown().await;
    assert_eq!((&shown["status"], &shown["connectionId"]), (&json!("disconnected"), &Value::Null));
}

#[tokio::test]
async fn says_why_it_does_not_connect() {
    let setup = Setup::new().await;
    let failed = |answer: Value| {
        let shown = answer["status"]["shown"].clone();
        assert_eq!(answer["error"]["message"], shown["error"]);
        (shown["error"].as_str().unwrap().to_owned(), shown["authStatus"].clone())
    };
    // An account that gives no token.
    setup.sign_in("33333333-3333-4333-8333-333333333333");
    let reason = "Authentication failed: InteractionRequired.".to_owned();
    assert_eq!(failed(setup.connect().await), (reason, json!("authenticated")));
    setup.sign_in(ME);
    let twice = json!([{ "id": "a", "displayName": "Coc" }, { "id": "b", "displayName": "coc" }]);
    setup.graph.answer(TEAMS, 200, page(twice));
    let reason = "Multiple Teams targets match the configured name".to_owned();
    assert_eq!(failed(setup.connect().await).0, reason);
    setup.call("update", json!({ "enabled": false })).await;
    assert_eq!(failed(setup.connect().await).0, "Teams integration is disabled");
    let sign_in = TeamsSignIn::messaging(setup.dir.path(), TENANT, None).unwrap();
    std::fs::remove_dir_all(sign_in.options.coordination_dir).unwrap();
    setup.call("update", json!({ "enabled": true })).await;
    let reason = "Authentication failed: LoginRequired.".to_owned();
    assert_eq!(failed(setup.connect().await), (reason, json!("required")));
    let invalid = setup.call("update", json!({ "tenantId": "x" })).await["error"].take();
    assert_eq!(invalid, json!({ "kind": "invalid", "message": "tenantId must be a GUID" }));
}

#[tokio::test(start_paused = true)]
async fn makes_a_team_and_channel_that_do_not_exist() {
    let setup = Setup::new().await;
    setup.graph.answer(TEAMS, 200, page(json!([])));
    let made = "POST /v1.0/teams";
    setup.graph.answer(made, 202, Value::Null);
    setup.graph.header(made, "content-location", "/teams('t1')");
    setup.graph.header(made, "location", "/v1.0/teams('t1')/operations('o')");
    let operation = "GET /v1.0/teams('t1')/operations('o')";
    setup.graph.answer(operation, 200, json!({ "status": "succeeded" }));
    setup.graph.answer(&format!("GET {CHANNELS}"), 200, page(json!([])));
    let channel = format!("POST {CHANNELS}");
    setup.graph.answer(&channel, 201, json!({ "id": "c1" }));
    let connected = setup.connect().await;
    assert_eq!(connected["status"]["shown"]["status"], "connected", "{connected}");
    assert_eq!(setup.graph.got(made)[0]["displayName"], "Coc");
    assert_eq!(setup.graph.got(&channel)[0]["displayName"], "CoC-host");
}
