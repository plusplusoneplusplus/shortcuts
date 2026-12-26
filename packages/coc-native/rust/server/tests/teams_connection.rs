//! The Teams channel bridge against a made-up Microsoft Graph and a made-up
//! reader of the channel: nothing here reaches Teams or a credential store.

use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::common::graph::{
    network, page, post, sign_in, Graph, AFTER, BEFORE, CHANNELS, ME, POSTS, SEND, TEAMS, TENANT,
};
use crate::common::microsoft::Microsoft;
use crate::common::{Answers, Front};
use async_trait::async_trait;
use auth::Account;
use coc_native_core::sqlite::Database;
use coc_native_core::store::process_ops::{insert_process_json, register_workspace_json};
use coc_server::chat_database::ChatDatabase;
use coc_server::incoming_images::{DownloadFailure, IncomingImage};
use coc_server::live_config::LiveConfig;
use coc_server::stores::Stores;
use coc_server::teams_answers::requests::RequestConnection;
use coc_server::teams_answers::{SendFailure, Target, TeamsChannel};
use coc_server::teams_chats::client::Network;
use coc_server::teams_connection::graph::Message;
use coc_server::teams_connection::{
    ChannelReader, Known, NewMessage, Pace, Refused, SignInPage, TeamsConnection, Threads,
};
use coc_server::teams_sign_in::TeamsSignIn;
use messaging_connector::ImageDownloadOptions;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

/// Takes the messages of the channel.
#[derive(Default)]
struct Reader(Mutex<Read>);

#[derive(Default)]
struct Read {
    threads: Threads,
    /// Those of these ids are CoC's own.
    own: &'static [&'static str],
    /// Why it can't take a message.
    refuses: Option<&'static str>,
    found: Vec<Message>,
    messages: Vec<Message>,
    images: Vec<Arc<dyn IncomingImage>>,
}

#[async_trait]
impl ChannelReader for Reader {
    async fn threads(&self, _: &Target, found: &[Message]) -> Result<Threads, String> {
        let mut read = self.0.lock().unwrap();
        read.found.extend_from_slice(found);
        Ok(read.threads.clone())
    }

    fn known(&self, _: &Target, messages: &[Message]) -> Vec<Option<Known>> {
        let own = self.0.lock().unwrap().own;
        let known = |id: &str| own.contains(&id).then_some(Known::Own);
        messages.iter().map(|message| known(&message.message_id)).collect()
    }

    async fn received(&self, _: &Target, message: NewMessage) -> Result<(), String> {
        let mut read = self.0.lock().unwrap();
        read.messages.push(message.message);
        read.images.extend(message.images);
        read.refuses.map_or(Ok(()), |why| Err(why.to_owned()))
    }

    fn ended(&self) {}
}

struct Setup {
    graph: Arc<Graph>,
    microsoft: Arc<Microsoft>,
    reader: Arc<Reader>,
    front: Front,
    dir: tempfile::TempDir,
    connection: TeamsConnection,
    chats: ChatDatabase,
}

impl Setup {
    /// Signed in, with a team and a channel, and nothing in it.
    async fn new() -> Setup {
        Self::with_settings("").await
    }

    /// With this `config.yaml`.
    async fn with_settings(config: &str) -> Setup {
        let (graph, microsoft) = (Graph::with_channel(), Microsoft::new());
        let network = Network { sign_in: Some(microsoft.dependencies()), ..network(&graph) };
        let dir = tempfile::tempdir().unwrap();
        let chats = ChatDatabase::default();
        chats.open(dir.path().to_str().unwrap()).unwrap();
        let short = Duration::from_millis(20);
        let pace = Pace { active: short, idle: short, idle_after: short };
        let connection = TeamsConnection::new(chats.clone(), Some(network), pace);
        let reader = Arc::<Reader>::default();
        reader.0.lock().unwrap().threads.observe = true;
        connection.read_by(reader.clone());
        std::fs::write(dir.path().join("config.yaml"), config).unwrap();
        let settings = LiveConfig::default();
        settings.open(dir.path().join("config.yaml").to_str().unwrap(), None).unwrap();
        let stores = Stores {
            chats: Some(chats.clone()),
            settings: Some(settings),
            mcp_sign_ins: Some(Default::default()),
            teams_connection: Some(connection.clone()),
            ..Stores::default()
        };
        let front = Front::start_with("MESSAGING_SERVICE", stores, Answers::new(), None).await;
        let setup = Setup { graph, microsoft, reader, front, dir, connection, chats };
        setup.sign_in(ME);
        setup.connection.configure(setup.dir.path().to_str().unwrap(), "host");
        setup.change(json!({ "tenantId": TENANT, "enabled": true })).await;
        setup
    }

    fn sign_in(&self, user: &str) {
        sign_in(self.dir.path(), user);
    }

    async fn change(&self, patch: Value) {
        self.connection.change(patch).await.unwrap();
    }

    /// Asks the service on the public port as a client does.
    async fn ask(&self, method: &str, body: Value) -> Value {
        self.front.rpc(&format!("MessagingService/{method}"), body).await
    }

    async fn connect(&self) {
        self.connection.connect(true).await.unwrap();
    }

    fn shown(&self) -> Value {
        self.connection.shown()
    }

    async fn send(&self, html: &str, root: Option<&str>) -> Result<String, SendFailure> {
        self.connection.send(&ours(), html, root).await
    }

    fn read(&self) -> std::sync::MutexGuard<'_, Read> {
        self.reader.0.lock().unwrap()
    }

    fn saved(&self) -> Value {
        let saved = std::fs::read(self.dir.path().join("teams-messaging.json")).unwrap();
        serde_json::from_slice(&saved).unwrap()
    }

    /// Waits until `ready` answers something.
    async fn until<T>(&self, what: &str, mut ready: impl FnMut(&Read) -> Option<T>) -> T {
        for _ in 0..500 {
            if let Some(found) = ready(&self.read()) {
                return found;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("never happened: {what}");
    }

    /// Waits for a few more polls.
    async fn polls(&self) {
        let seen = self.graph.got(POSTS).len();
        let polled = |_: &Read| (self.graph.got(POSTS).len() > seen + 2).then_some(());
        self.until("three more polls", polled).await;
    }
}

fn ours() -> Target {
    Target { team: "t1".into(), channel: "c1".into() }
}

#[tokio::test]
async fn connects_and_hands_on_what_is_new() {
    let setup = Setup::new().await;
    let old = post("1", BEFORE, "old");
    setup.graph.answer(POSTS, 200, page(json!([old])));
    setup.connect().await;
    let shown = setup.shown();
    assert_eq!(
        (&shown["status"], &shown["authStatus"]),
        (&json!("connected"), &json!("authenticated"))
    );
    assert_eq!((&shown["teamId"], &shown["channelId"]), (&json!("t1"), &json!("c1")));
    assert!(setup.connection.is_own_account(ME));
    assert_eq!(setup.saved()["channelId"], "c1");
    setup.polls().await;

    let image =
        "https://graph.microsoft.com/v1.0/teams/t1/channels/c1/messages/2/hostedContents/a/$value";
    let new = post("2", AFTER, &format!("<p>a &amp; b</p><img src=\"{image}\">"));
    // A page is newest first.
    setup.graph.answer(POSTS, 200, page(json!([new, old])));
    let message = setup.until("the message", |read| read.messages.first().cloned()).await;
    assert_eq!((&*message.message_id, &*message.text), ("2", "a & b"));
    assert_eq!((message.sender_name.as_deref(), message.bot_authored), (Some("Ada"), false));
    assert_eq!(message.images, [Some(image.to_owned())]);

    let of = image.strip_prefix("https://graph.microsoft.com").unwrap();
    setup.graph.answer(&format!("GET {of}"), 200, json!("PNG"));
    setup.graph.header(&format!("GET {of}"), "content-type", "Image/PNG; charset=x");
    let loads = setup.read().images[0].clone();
    let load = |max_bytes| {
        let (timeout, cancellation) = (Duration::from_secs(9), CancellationToken::new());
        loads.download(ImageDownloadOptions { max_bytes, timeout, cancellation })
    };
    let loaded = load(3).await.unwrap();
    assert_eq!((&*loaded.mime_type, &*loaded.bytes), ("image/png", &b"PNG"[..]));
    assert_eq!(load(2).await.unwrap_err(), DownloadFailure::SizeLimit);

    setup.polls().await;
    assert_eq!(setup.read().messages.len(), 1);
    // An image ends with the connection it came from.
    setup.connect().await;
    assert_eq!(load(3).await.unwrap_err(), DownloadFailure::Cancelled);
}

#[tokio::test]
async fn sends_and_knows_its_own_messages() {
    let setup = Setup::new().await;
    assert_eq!(setup.send("<b>hi</b>", None).await, Err(SendFailure::NotSent));

    setup.connect().await;
    setup.graph.answer(SEND, 201, json!({ "id": "9" }));
    assert_eq!(setup.send("<b>hi</b>", None).await, Ok("9".into()));
    let body = json!({ "body": { "content": "<b>hi</b>", "contentType": "html" } });
    assert_eq!(setup.graph.got(SEND), [body]);
    let newest = post("10", AFTER, "next");
    setup.graph.answer(POSTS, 200, page(json!([newest, post("9", AFTER, "hi")])));
    setup.until("the next message", |read| read.messages.first().cloned()).await;
    assert_eq!(setup.read().messages.len(), 1);

    let reply = "POST /v1.0/teams/t1/channels/c1/messages/10/replies";
    setup.graph.answer(reply, 401, Value::Null);
    let refused = setup.send("x", Some("10")).await;
    assert!(matches!(refused, Err(SendFailure::Refused { .. })), "{refused:?}");
    // Once more with a new token.
    assert_eq!(setup.graph.got(reply).len(), 2);
    let unset = setup.connection.react("10").await.unwrap_err();
    assert!(unset.contains("needs an IC3 region"), "{unset}");

    setup.connect().await;
    let attempts = setup.connection.attempt_history().await.unwrap();
    let results: Vec<&Value> =
        attempts.as_array().unwrap().iter().map(|attempt| &attempt["result"]).collect();
    assert_eq!(results, [&Value::Null, &json!("superseded")]);
    assert_eq!(attempts[1]["stage"], "connected");
    assert_eq!(attempts[1]["totals"]["reply-accepted"], 1);
    assert_eq!(attempts[1]["totals"]["inbound-observed"], 1);
}

#[tokio::test]
async fn answers_go_to_the_channel_they_are_for() {
    let setup = Setup::new().await;
    let channel: &dyn TeamsChannel = &setup.connection;
    let ours = ours();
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

    setup.change(json!({ "enabled": false })).await;
    assert_eq!(channel.target(), None);
}

#[tokio::test]
async fn reads_the_threads_the_reader_has() {
    let setup = Setup::new().await;
    let replies =
        |root: &str| format!("GET /beta/teams/t1/channels/c1/messages/{root}/replies?$top=50");
    let threads = Threads { read_replies: true, observe: false, roots: vec!["bound".into()] };
    (setup.read().threads, setup.read().own) = (threads, &["r3"]);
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
    setup.connect().await;
    let message = setup.until("the reply", |read| read.messages.first().cloned()).await;
    assert_eq!(message.reply_to_message_id.as_deref(), Some("bound"));
    assert_eq!(message.message_id, "r2");
    let read = setup.read();
    let found: Vec<(&str, bool)> =
        read.found.iter().map(|post| (&*post.message_id, post.initialization_replay)).collect();
    assert_eq!(found, [("root", false), ("old", true)]);
}

#[tokio::test]
async fn a_failed_poll_is_shown_and_tried_again() {
    let setup = Setup::new().await;
    setup.read().refuses = Some("busy");
    setup.connect().await;
    setup.polls().await;
    setup.graph.answer(POSTS, 200, page(json!([post("2", AFTER, "hi")])));
    setup.until("the message again", |read| (read.messages.len() > 1).then_some(())).await;
    assert_eq!(setup.shown()["error"], "busy");
    setup.read().refuses = None;
    setup.polls().await;
    setup.polls().await;
    assert_eq!(setup.shown()["error"], Value::Null);

    setup.graph.answer(POSTS, 403, Value::Null);
    setup.polls().await;
    let shown = setup.shown();
    assert!(shown["error"].as_str().unwrap().starts_with("Graph channel read denied (HTTP 403)"));
    assert_eq!(shown["status"], "connected");
    setup.connection.close();
    let shown = setup.shown();
    assert_eq!((&shown["status"], &shown["connectionId"]), (&json!("disconnected"), &Value::Null));
}

#[tokio::test]
async fn says_why_it_does_not_connect() {
    let setup = Setup::new().await;
    let failed = || async {
        let Err(Refused::Failed(message)) = setup.connection.connect(true).await else {
            panic!("it did connect");
        };
        let shown = setup.shown();
        assert_eq!(shown["error"], message);
        (message, shown["authStatus"].clone())
    };
    // An account that gives no token.
    setup.sign_in("33333333-3333-4333-8333-333333333333");
    let reason = "Authentication failed: InteractionRequired.".to_owned();
    assert_eq!(failed().await, (reason, json!("authenticated")));
    setup.sign_in(ME);
    let twice = json!([{ "id": "a", "displayName": "Coc" }, { "id": "b", "displayName": "coc" }]);
    setup.graph.answer(TEAMS, 200, page(twice));
    let reason = "Multiple Teams targets match the configured name".to_owned();
    assert_eq!(failed().await.0, reason);
    setup.change(json!({ "enabled": false })).await;
    assert_eq!(failed().await.0, "Teams integration is disabled");
    let sign_in = TeamsSignIn::messaging(setup.dir.path(), TENANT, None).unwrap();
    std::fs::remove_dir_all(sign_in.options.coordination_dir).unwrap();
    setup.change(json!({ "enabled": true })).await;
    let reason = "Authentication failed: LoginRequired.".to_owned();
    assert_eq!(failed().await, (reason, json!("required")));
    let invalid = setup.connection.change(json!({ "tenantId": "x" })).await;
    assert_eq!(invalid, Err(Refused::Invalid("tenantId must be a GUID".into())));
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
    setup.connect().await;
    assert_eq!(setup.shown()["status"], "connected");
    assert_eq!(setup.graph.got(made)[0]["displayName"], "Coc");
    assert_eq!(setup.graph.got(&channel)[0]["displayName"], "CoC-host");
}

fn refusal(code: &str, message: &str) -> Value {
    json!({ "code": code, "message": message })
}

#[tokio::test]
async fn admin_reads_and_changes_the_settings() {
    let setup = Setup::new().await;
    let teams = "MESSAGING_PROVIDER_TEAMS";
    let got = setup.ask("GetMessagingConnection", json!({ "provider": teams })).await;
    let status = &got["status"];
    assert_eq!((&status["enabled"], &status["oauthAvailable"]), (&json!(true), &json!(true)));
    assert_eq!(status["teamsBridgeObservabilityEnabled"], false);

    let update = |config: Value| {
        setup.ask("UpdateMessagingConnection", json!({ "provider": teams, "config": config }))
    };
    let changed = update(json!({ "ic3Region": "emea", "botName": 5, "other": 1 })).await;
    assert_eq!(changed["status"]["ic3Region"], "emea", "{changed}");
    assert_eq!(
        (&setup.saved()["ic3Region"], &setup.saved()["botName"]),
        (&json!("emea"), &json!("CoC"))
    );
    let nothing = "Provide config fields or reconnect";
    assert_eq!(update(json!({})).await, refusal("invalid_argument", nothing));
    let none = "Provide a Teams configuration field";
    assert_eq!(update(json!({ "botName": 5 })).await, refusal("invalid_argument", none));
    let guid = "tenantId must be a GUID";
    assert_eq!(update(json!({ "tenantId": "x" })).await, refusal("invalid_argument", guid));
    let reconnect = |config: Value| {
        let body = json!({ "provider": teams, "config": config, "reconnect": true });
        setup.ask("UpdateMessagingConnection", body)
    };
    assert_eq!(reconnect(json!({})).await["status"]["status"], "connected");
    let off = refusal("internal", "Teams integration is disabled");
    assert_eq!(reconnect(json!({ "enabled": false })).await, off);
}

#[tokio::test]
async fn admin_reads_the_attempts_to_connect() {
    let teams = "MESSAGING_PROVIDER_TEAMS";
    let off = Setup::new().await;
    let refused = off.ask("ListMessagingConnectionAttempts", json!({ "provider": teams })).await;
    assert_eq!(refused, refusal("not_found", "Teams connection history is unavailable"));

    let setup = Setup::with_settings("features:\n  teamsBridgeObservability: true\n").await;
    let list = |body: Value| setup.ask("ListMessagingConnectionAttempts", body);
    setup.connect().await;
    setup.connect().await;
    let whatsapp = list(json!({ "provider": "MESSAGING_PROVIDER_WHATSAPP" })).await;
    assert_eq!(whatsapp, refusal("invalid_argument", "only Teams has this"));
    let page = list(json!({ "provider": teams, "limit": 1 })).await;
    assert_eq!((&page["total"], &page["nextOffset"]), (&json!(2), &json!(1)));
    assert_eq!(page["attempts"].as_array().unwrap().len(), 1);
    let last = list(json!({ "provider": teams, "offset": 1 })).await;
    assert_eq!(last["nextOffset"], -1);
    let ended = &last["attempts"][0];
    assert_eq!((&ended["result"], &ended["phases"]), (&json!("superseded"), &Value::Null));
    let many = list(json!({ "provider": teams, "limit": 101 })).await;
    assert_eq!(many, refusal("invalid_argument", "Invalid Teams history pagination"));

    let get = |id: &str| {
        let body = json!({ "provider": teams, "id": id });
        setup.ask("GetMessagingConnectionAttempt", body)
    };
    let attempt = get(ended["id"].as_str().unwrap()).await["attempt"].take();
    assert_eq!((&attempt["id"], &attempt["pollDegraded"]), (&ended["id"], &json!(false)));
    let stages = attempt["phases"].as_array().unwrap();
    assert_eq!(stages.last().unwrap()["stage"], "connected");
    assert!(attempt["totals"].is_object());
    assert_eq!(get("x").await, refusal("invalid_argument", "Invalid Teams attempt ID"));
    assert_eq!(get(ME).await, refusal("not_found", "Teams attempt not found"));
}

#[tokio::test]
async fn admin_binds_the_channel_to_a_chat() {
    let setup = Setup::new().await;
    let root = setup.dir.path().to_str().unwrap().to_owned();
    let saved = setup.chats.transaction(move |database| {
        let repo = json!({ "id": "repo", "name": "repo", "rootPath": root });
        register_workspace_json(database, &repo.to_string())?;
        for (id, mode, status, title) in [
            ("a", "ask", "completed", Some("A chat")),
            ("b", "autopilot", "completed", None),
            ("c", "ask", "failed", None),
            ("d", "ask", "completed", None),
        ] {
            let chat = json!({
                "id": id, "type": "chat", "status": status, "title": title,
                "promptPreview": id, "fullPrompt": id, "startTime": BEFORE,
                "metadata": { "type": "chat", "workspaceId": "repo", "mode": mode },
            });
            insert_process_json(database, &chat.to_string(), "[]")?;
        }
        Ok(())
    });
    saved.await.unwrap();

    let list = |repo: &str| setup.ask("ListChannelBindingChats", json!({ "repoId": repo }));
    let mut listed = list("repo").await;
    assert_eq!(listed["nextOffset"], -1);
    let mut chats: Vec<Value> = std::mem::take(listed["chats"].as_array_mut().unwrap());
    chats.sort_by_key(|chat| chat["chatId"].to_string());
    let chat = |id: &str, title: &str| json!({ "repoId": "repo", "chatId": id, "title": title });
    assert_eq!(chats, [chat("a", "A chat"), chat("d", "d")]);
    let missing = refusal("invalid_argument", "Select an available workspace");
    assert_eq!(list("other").await, missing);
    assert_eq!(list("").await, refusal("invalid_argument", "Invalid chat pagination"));

    let get = || setup.ask("GetChannelBinding", json!({}));
    let set = |id: &str, expected: Value| {
        let mut body = json!({ "binding": { "repoId": "repo", "chatId": id } });
        body.as_object_mut().unwrap().extend(expected.as_object().unwrap().clone());
        setup.ask("UpdateChannelBinding", body)
    };
    let apart = "Connect Teams before configuring the channel binding";
    assert_eq!(get().await, refusal("failed_precondition", apart));
    assert_eq!(set("a", json!({})).await, refusal("failed_precondition", apart));
    setup.connect().await;
    assert_eq!(get().await, json!({}));
    let bound = set("a", json!({ "expectUnbound": true })).await;
    assert_eq!(bound["binding"], json!({ "repoId": "repo", "chatId": "a" }));
    assert_eq!(get().await, json!({ "binding": chat("a", "A chat") }));

    let changed = "The channel binding changed. Reload the page before saving.";
    let stale = json!({ "expected": { "repoId": "repo", "chatId": "d" } });
    for expected in [json!({ "expectUnbound": true }), stale] {
        assert_eq!(set("d", expected).await, refusal("failed_precondition", changed));
    }
    let unable =
        "Unable to bind this channel. Select an available Ask chat in the chosen workspace.";
    assert_eq!(set("b", json!({})).await, refusal("invalid_argument", unable));
    let ours = json!({ "expected": { "repoId": "repo", "chatId": "a" } });
    assert_eq!(set("d", ours).await["binding"]["chatId"], "d");

    let gone = |database: &Database| database.exec("UPDATE processes SET status = 'failed'");
    setup.chats.transaction(gone).await.unwrap();
    assert_eq!(get().await, json!({ "binding": chat("d", "d"), "unavailable": true }));
}

impl Setup {
    /// Nobody is signed in.
    fn sign_out(&self) {
        std::fs::remove_dir_all(self.dir.path().join("teams-auth")).unwrap();
    }

    fn stored(&self) -> usize {
        self.microsoft.store.0.lock().unwrap().len()
    }

    async fn begin_sign_in(&self) -> SignInPage {
        self.connection.begin_sign_in().await.unwrap()
    }

    /// How the sign-in `id` ended.
    async fn done(&self, id: &str) -> Option<String> {
        self.connection.sign_in_done(id).await
    }
}

#[tokio::test]
async fn signs_in_with_the_browser() {
    let setup = Setup::new().await;
    setup.sign_out();
    assert_eq!(setup.shown()["authStatus"], "required");
    let SignInPage { id, address } = setup.begin_sign_in().await;
    assert!(address.starts_with("https://login.microsoftonline.com/"), "{address}");
    setup.microsoft.sign_in(&address, ME).await;
    assert_eq!(setup.done(&id).await, None);
    assert_eq!(setup.stored(), 1);
    let sign_in = TeamsSignIn::messaging(setup.dir.path(), TENANT, None).unwrap();
    assert_eq!(sign_in.account().unwrap(), Account { id: ME.into(), tenant: TENANT.into() });
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let folder = std::fs::metadata(&sign_in.options.coordination_dir).unwrap();
        assert_eq!(folder.permissions().mode() & 0o777, 0o700);
    }
    assert_eq!(setup.shown()["authStatus"], "authenticated");
    setup.connect().await;

    // Another account can't take its place.
    let SignInPage { id, address } = setup.begin_sign_in().await;
    let other = "33333333-3333-4333-8333-333333333333";
    setup.microsoft.sign_in(&address, other).await;
    assert_eq!(setup.done(&id).await.unwrap(), "AccountMismatch");
    assert_eq!((sign_in.account().unwrap().id, setup.stored()), (ME.into(), 1));
}

#[tokio::test]
async fn a_sign_in_ends_when_it_is_cancelled_or_replaced() {
    let setup = Setup::new().await;
    setup.sign_out();
    let first = setup.begin_sign_in().await.id;
    let second = setup.begin_sign_in().await.id;
    assert_eq!(setup.done(&first).await.unwrap(), "Cancelled");
    // One that is over does not end the next.
    setup.connection.cancel_sign_in(&first);
    let (ended, ()) = tokio::join!(setup.done(&second), async {
        setup.connection.cancel_sign_in(&second);
    });
    assert_eq!(ended.unwrap(), "Cancelled");
    // It belongs to the connection.
    let third = setup.begin_sign_in().await.id;
    setup.connection.close();
    assert_eq!(setup.done(&third).await.unwrap(), "Cancelled");
    assert_eq!((setup.stored(), &setup.shown()["authStatus"]), (0, &json!("required")));

    setup.change(json!({ "tenantId": "" })).await;
    let refused = setup.connection.begin_sign_in().await.err();
    assert!(matches!(refused, Some(Refused::Invalid(_))));
}

#[tokio::test]
async fn admin_starts_a_sign_in() {
    let setup = Setup::new().await;
    let teams = json!({ "provider": "MESSAGING_PROVIDER_TEAMS" });
    let started = setup.ask("StartMessagingSignIn", teams.clone()).await["signIn"].take();
    let address = started["authorizationUrl"].as_str().unwrap();
    assert!(address.starts_with("https://login.microsoftonline.com/"), "{address}");
    assert!(started["requestId"].is_string());
    let again = setup.ask("StartMessagingSignIn", teams.clone()).await;
    let busy = "Microsoft Teams authorization is already in progress";
    assert_eq!(again, refusal("internal", busy));

    let setup = Setup::new().await;
    setup.change(json!({ "tenantId": "" })).await;
    assert_eq!(setup.ask("StartMessagingSignIn", teams).await["code"], "invalid_argument");
    let other = json!({ "provider": "MESSAGING_PROVIDER_WHATSAPP" });
    assert_eq!(setup.ask("StartMessagingSignIn", other).await["code"], "invalid_argument");
}
