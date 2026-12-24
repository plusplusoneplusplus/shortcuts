//! The Teams channel methods against a made-up Microsoft Graph: nothing here
//! reaches Teams or a credential store.

mod common;

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use coc_server::teams_chats::channels::GraphTokens;
use coc_server::teams_chats::client::{Network, TokenSource};
use coc_server::teams_chats::{Pace, TeamsChats};
use coc_server::teams_sign_in::TeamsSignIn;
use common::Front;
use serde_json::{json, Value};
use teams::http::{HttpRequest, HttpResponse, HttpTransport};
use teams::mock::MockTeamsServer;

const GRAPH: &str = "https://graph.microsoft.com/v1.0";

/// The Graph's answers by `METHOD path`, and the requests with their tokens.
#[derive(Default)]
struct Graph {
    answers: Mutex<HashMap<String, Value>>,
    got: Mutex<Vec<(String, String, Value)>>,
}

impl Graph {
    fn add(&self, answers: &Value) {
        let answers = answers.as_object().into_iter().flatten();
        self.answers.lock().unwrap().extend(answers.map(|(k, v)| (k.clone(), v.clone())));
    }

    fn got(&self) -> Vec<(String, String, Value)> {
        std::mem::take(&mut self.got.lock().unwrap())
    }
}

#[async_trait]
impl HttpTransport for Graph {
    async fn execute(&self, request: HttpRequest) -> teams::Result<HttpResponse> {
        let path = request.url.as_str().strip_prefix(GRAPH).expect("a Graph address");
        let key = format!("{} {path}", request.method);
        let token = request.headers["authorization"].to_str().unwrap().to_owned();
        let body = request.body.map_or(Value::Null, |body| serde_json::from_slice(&body).unwrap());
        let answers = self.answers.lock().unwrap();
        let answer = answers.get(&key).unwrap_or_else(|| panic!("unexpected request: {key}"));
        // A token that Graph no longer takes.
        let stale = answer["needs"].as_str().is_some_and(|needs| needs != token);
        self.got.lock().unwrap().push((key, token, body));
        Ok(HttpResponse {
            status: if stale { 401 } else { answer["status"].as_u64().unwrap() as u16 },
            headers: Default::default(),
            body: answer["body"].to_string().into_bytes(),
        })
    }
}

struct Tokens;

#[async_trait]
impl GraphTokens for Tokens {
    async fn token(
        &self,
        _: &TeamsSignIn,
        account: &auth::Account,
        new: bool,
    ) -> Result<String, auth::AuthError> {
        Ok(format!("{}{}", if new { "new-" } else { "" }, &account.id[35..]))
    }
}

#[async_trait]
impl TokenSource for Tokens {
    async fn token(&self, _: bool) -> Option<String> {
        panic!("channels don't use the chats' sign-in")
    }
}

struct Setup {
    script: Value,
    graph: Arc<Graph>,
    front: Front,
    dir: tempfile::TempDir,
}

impl Setup {
    async fn new() -> Setup {
        let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/teams-channels.json");
        let script: Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
        let graph = Arc::new(Graph::default());
        graph.add(&script["graph"]);
        let network = Network {
            sign_in: None,
            tokens: Arc::new(Tokens),
            http: graph.clone(),
            live: Arc::new(MockTeamsServer::new("me", "Me")),
            graph: Arc::new(Tokens),
        };
        let chats = TeamsChats::new(Some(network), Pace::default());
        let front = Front::with_teams(&chats).await;
        let setup = Setup { script, graph, front, dir: tempfile::tempdir().unwrap() };
        setup.enable(true).await;
        setup
    }

    /// One that can read channels.
    async fn ready() -> Setup {
        let setup = Self::new().await;
        setup.set_tenant();
        setup.sign_in(setup.script["me"].as_str());
        setup
    }

    async fn enable(&self, enabled: bool) {
        let dir = self.dir.path().to_str().unwrap();
        let body = json!({ "dataDir": dir, "region": null, "enabled": enabled });
        assert_eq!(
            self.front.store("teams_chats/configure", body).await,
            json!({ "result": null })
        );
    }

    fn set_tenant(&self) {
        let config = json!({ "tenantId": self.script["tenant"], "enabled": false });
        std::fs::write(self.dir.path().join("teams-messaging.json"), config.to_string()).unwrap();
    }

    /// What Node saves when the user signs in, or removes when they sign out.
    fn sign_in(&self, user: Option<&str>) {
        let tenant = self.script["tenant"].as_str().unwrap();
        let folder =
            TeamsSignIn::messaging(self.dir.path(), tenant, None).unwrap().options.coordination_dir;
        let file = folder.join("account.json");
        let Some(user) = user else { return std::fs::remove_file(file).unwrap() };
        std::fs::create_dir_all(&folder).unwrap();
        let account = json!({
            "fingerprint": folder.file_name().unwrap().to_str(),
            "account": { "id": user, "tenant": tenant },
        });
        std::fs::write(file, account.to_string()).unwrap();
    }

    async fn rpc(&self, method: &str, request: Value) -> Value {
        self.front.rpc(&format!("MessagingService/{method}"), request).await
    }

    async fn call_from_node(&self, method: &str, request: &Value) -> Value {
        let body = json!({ "method": method, "request": request.to_string() });
        let got = self.front.store("teams_chats/call", body).await["result"].take();
        got.as_str().map(|text| serde_json::from_str(text).unwrap()).unwrap_or(got)
    }
}

/// Node's answers are checked and recorded by coc's
/// `test/server/teams-channels-parity.test.ts`. Each request goes to the
/// public port or to Node's channel.
#[tokio::test(flavor = "multi_thread")]
async fn answers_about_channels_as_node_does() {
    let setup = Setup::new().await;
    for (index, step) in setup.script["steps"].as_array().unwrap().iter().enumerate() {
        if let Some(enabled) = step["enabled"].as_bool() {
            setup.enable(enabled).await;
        }
        if step["tenant"] == true {
            setup.set_tenant();
        }
        if let Some(signed_in) = step["signedIn"].as_bool() {
            setup.sign_in(setup.script["me"].as_str().filter(|_| signed_in));
        }
        setup.graph.add(&step["graph"]);
        let method = step["call"].as_str().unwrap();
        let answer = match index % 2 {
            0 => setup.rpc(method, step["request"].clone()).await,
            _ => setup.call_from_node(method, &step["request"]).await,
        };
        assert_eq!(answer, step["response"], "step {index} {step}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_token_is_renewed_once() {
    let setup = Setup::ready().await;
    let path = "/teams/t/channels/c/messages";
    let key = format!("POST {path}");
    setup
        .graph
        .add(&json!({ &key: { "status": 201, "body": { "id": "m1" }, "needs": "Bearer new-1" } }));
    let request = json!({ "teamId": "t", "channelId": "c", "text": "hi" });
    assert_eq!(
        setup.rpc("SendChannelMessage", request.clone()).await,
        json!({ "messageId": "m1" })
    );
    let body = json!({ "body": { "content": "hi", "contentType": "text" } });
    let sent = |token: &str| (key.clone(), format!("Bearer {token}"), body.clone());
    assert_eq!(setup.graph.got(), [sent("1"), sent("new-1")]);

    setup.graph.add(&json!({ &key: { "status": 201, "needs": "none" } }));
    assert_eq!(setup.rpc("SendChannelMessage", request).await["code"], "unauthenticated");
    assert_eq!(setup.graph.got().len(), 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn teams_are_kept_for_one_account_only() {
    let setup = Setup::ready().await;
    let first = setup.rpc("ListTeams", json!({})).await;
    assert_eq!(first["teams"].as_array().unwrap().len(), 3);
    assert!(!setup.graph.got().is_empty());
    assert_eq!(setup.rpc("ListTeams", json!({})).await, first);
    assert!(setup.graph.got().is_empty());

    setup.sign_in(Some("00000000-0000-0000-0000-000000000002"));
    assert_eq!(setup.rpc("ListTeams", json!({})).await, first);
    assert!(setup.graph.got().iter().all(|(_, token, _)| token == "Bearer 2"));

    // A damaged account file is an error, never another account.
    let tenant = setup.script["tenant"].as_str().unwrap();
    let options = TeamsSignIn::messaging(setup.dir.path(), tenant, None).unwrap().options;
    std::fs::write(options.coordination_dir.join("account.json"), "{").unwrap();
    assert_eq!(setup.rpc("ListTeams", json!({})).await["code"], "unauthenticated");
}
