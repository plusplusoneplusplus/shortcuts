//! Threads that move between two servers: real sandboxes, Git and connection,
//! with a stand-in for each one's Node.

#![cfg(unix)]

mod common;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError, Weak};
use std::time::Duration;

use async_trait::async_trait;
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::Database;
use coc_native_core::store::documents::Documents;
use coc_native_core::store::process::delete_process;
use coc_native_core::store::process_ops::{
    edit_pending_messages, get_process_json, insert_process_json, update_process_json,
    PendingMessageEdit,
};
use coc_native_core::store::queue::{get_queue_task_rows, open_tasks_of};
use coc_native_core::thread_moves::parcel::Homes;
use coc_native_core::thread_moves::records::{Move, Phase};
use coc_native_core::thread_moves::sides::holds;
use coc_server::agent_tools::AgentTools;
use coc_server::chat_database::ChatDatabase;
use coc_server::chat_delivery::ChatDelivery;
use coc_server::chat_timers::ChatTimers;
use coc_server::live_config::LiveConfig;
use coc_server::peer_links::PeerLinks;
use coc_server::remote_servers::RemoteServers;
use coc_server::running_work::RunningWork;
use coc_server::sandboxes::Sandboxes;
use coc_server::services::sandbox_thread_asks::{Parts as StartParts, ThreadStarts};
use coc_server::services::thread_moves::{Parts, ThreadMoves};
use coc_server::stores::Stores;
use coc_server::task_queues::TaskQueues;
use coc_server::turns::{Outcome, Runner, Turn};
use common::remote::Remote;
use common::{Answers, Front, NodeAnswer};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;

const REPO: &str = "https://github.com/acme/app";
const PROJECT: &str = "group-p";
const FILES: &str = "SandboxService/ListThreadLocalFiles";
const CREATE: &str = "SandboxService/CreateThreadMove";
const LIST: &str = "SandboxService/ListThreadMoves";
const DELETE: &str = "SandboxService/DeleteThreadMove";
const AT: &str = "2026-01-01T00:00:00.000Z";
const EVERY: Duration = Duration::from_millis(100);

fn git(cwd: &Path, args: &[&str]) -> String {
    let names = ["-c", "user.name=T", "-c", "user.email=t@example.com"];
    let output = Command::new("git").current_dir(cwd).args(names).args(args).output().unwrap();
    assert!(output.status.success(), "{args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

/// Node's side of the engine, with its sign-ins in `data`.
fn host(data: String) -> NodeAnswer {
    NodeAnswer::reply(move |body| {
        let body: Value = serde_json::from_str(body).unwrap();
        let request: Value = serde_json::from_str(body["request"].as_str().unwrap()).unwrap();
        let answer = match request["op"].as_str().unwrap() {
            "settings" => json!({ "ok": { "maxSandboxes": 10 } }),
            "now" => json!({ "ok": AT }),
            "isBusy" | "isAutoBusy" => json!({ "ok": false }),
            "credentialScope" => json!({ "ok": {
                "dataDir": data, "context": null,
                "tokenStore": {
                    "namespace": "test", "file": format!("{data}/tokens.json"),
                    "coordinationDirectory": data, "osStore": false,
                },
            } }),
            _ => json!({}),
        };
        json!({ "result": answer.to_string() }).to_string()
    })
}

/// What an AI process kept ready for the chat has only in memory.
const KEPT: &str = "{\"type\":\"kept\"}\n";

/// Ends the AI process kept ready for a chat, which then writes [`KEPT`].
fn sessions(homes: &Homes) -> NodeAnswer {
    let log = homes.copilot.join("s1/events.jsonl");
    NodeAnswer::reply(move |body| {
        let body: Value = serde_json::from_str(body).unwrap();
        assert_eq!((&body["chatId"], &body["action"]), (&json!("queue_1"), &json!("close")));
        let known = std::fs::read_to_string(&log).unwrap();
        if !known.ends_with(KEPT) {
            std::fs::write(&log, known + KEPT).unwrap();
        }
        json!({ "result": { "failed": null } }).to_string()
    })
}

/// Node's side of the queues: it makes each change and sends it on.
#[derive(Default)]
struct Queues {
    front: OnceLock<Weak<Front>>,
    /// By repo, the queue's number, and how many changes it has had.
    sent: tokio::sync::Mutex<HashMap<String, (u64, u64)>>,
}

impl Queues {
    async fn send(&self, repo: &str, op: &str, args: Value) {
        let mut sent = self.sent.lock().await;
        let next = sent.len() as u64 + 1;
        let (queue, seq) = sent.entry(repo.to_owned()).or_insert((next, 0));
        *seq += 1;
        let op = json!({
            "queue": *queue, "seq": *seq, "repoId": repo, "rootPath": "/repo", "op": op,
            "args": args.to_string(), "made": Value::Null, "now": 1_767_225_600_000_i64,
        });
        let Some(front) = self.front.get().and_then(Weak::upgrade) else { return };
        let applied = front.store("queue/apply", json!({ "ops": [op] })).await;
        assert_eq!(applied, json!({ "result": null }), "{op}");
    }

    async fn open(&self, repo: &str) -> u64 {
        if !self.sent.lock().await.contains_key(repo) {
            self.send(repo, "open", json!([100])).await;
            self.send(repo, "startProcessing", json!([0, 1, 1])).await;
        }
        self.sent.lock().await[repo].0
    }

    async fn answer(&self, query: &str, body: Value) -> Value {
        if query == "queue-context" {
            let queue = self.open(body["repoId"].as_str().unwrap()).await;
            return json!({ "queue": queue, "global": {}, "commands": [], "botControl": false });
        }
        let known = self.sent.lock().await.clone();
        let (repo, (_, seq)) =
            known.into_iter().find(|(_, (queue, _))| *queue == body["queue"]).unwrap();
        if query == "queue-change" {
            let args = serde_json::from_str(body["args"].as_str().unwrap()).unwrap();
            self.send(&repo, body["op"].as_str().unwrap(), args).await;
            return json!({ "results": [null] });
        }
        let starts = body["seen"] == seq && body["item"].is_string();
        if starts {
            self.send(&repo, "markStarted", json!([body["item"]])).await;
        }
        json!({ "started": starts })
    }

    fn answers(self: &Arc<Self>, query: &'static str) -> (&'static str, NodeAnswer) {
        let queues = Arc::clone(self);
        let answer = NodeAnswer::reply(move |body| {
            let body = serde_json::from_str(body).unwrap();
            let answer = queues.answer(query, body);
            let answer =
                tokio::task::block_in_place(|| tokio::runtime::Handle::current().block_on(answer));
            json!({ "result": answer }).to_string()
        });
        (query, answer)
    }
}

/// The AI: it works on "Work" until it is stopped, and is done with anything
/// else at once.
struct Ai {
    database: Database,
    told: Arc<Mutex<Vec<String>>>,
}

#[async_trait]
impl Runner for Ai {
    fn takes(&self, _turn: &Turn) -> bool {
        true
    }

    async fn run(&self, turn: Turn, cancel: CancellationToken) -> Outcome {
        let payload: Value = serde_json::from_str(&turn.payload).unwrap();
        let prompt = payload["prompt"].as_str().unwrap().to_owned();
        if let Some(message) = payload["deferredMessage"]["id"].as_str() {
            let gone = PendingMessageEdit::Remove(message);
            edit_pending_messages(&self.database, &turn.process_id, gone).unwrap();
        }
        let status = |status: &str| {
            let change = json!({ "status": status }).to_string();
            update_process_json(&self.database, &turn.process_id, &change, &["status".into()])
                .unwrap();
        };
        status("running");
        self.told.lock().unwrap().push(prompt.clone());
        if prompt == "Work" {
            cancel.cancelled().await;
            return Outcome::Cancelled;
        }
        status("completed");
        Outcome::Done(None)
    }
}

/// The tests change this process's environment.
static ALONE: Mutex<()> = Mutex::new(());

/// The one repo, which GitHub's address leads to.
struct World {
    dir: tempfile::TempDir,
    _alone: MutexGuard<'static, ()>,
}

impl World {
    fn new() -> Self {
        let _alone = ALONE.lock().unwrap_or_else(PoisonError::into_inner);
        let dir = tempfile::tempdir().unwrap();
        let at = dir.path();
        git(at, &["init", "-q", "-b", "main", "remote"]);
        let remote = at.join("remote");
        std::fs::write(remote.join(".gitignore"), ".env\nbig\n").unwrap();
        std::fs::write(remote.join("a.txt"), "one\n").unwrap();
        git(&remote, &["add", "-A"]);
        git(&remote, &["commit", "-q", "-m", "first"]);
        let config = at.join("gitconfig");
        let instead = format!("[url \"{}\"]\n\tinsteadOf = {REPO}\n", remote.display());
        std::fs::write(&config, instead + "[user]\n\tname = T\n\temail = t@example.com\n").unwrap();
        std::env::set_var("GIT_CONFIG_GLOBAL", &config);
        Self { dir, _alone }
    }
}

struct Server {
    front: Arc<Front>,
    queues: Arc<Queues>,
    told: Arc<Mutex<Vec<String>>>,
    data: PathBuf,
    database: Database,
    moves: ThreadMoves,
    settings: LiveConfig,
    homes: Homes,
}

impl Server {
    /// The server `name`, which hosts sandboxes for others.
    async fn start(world: &World, name: &'static str) -> Self {
        Self::start_in(world.dir.path(), name).await
    }

    async fn start_in(dir: &Path, name: &'static str) -> Self {
        let data = dir.join(name);
        std::fs::create_dir_all(data.join("repos").join(PROJECT)).unwrap();
        let providers = json!({ "providers": { "github": { "token": "fake-token" } } });
        std::fs::write(data.join("providers.json"), providers.to_string()).unwrap();
        let group = json!({
            "name": "P", "members": [], "remoteRepos": [{ "url": REPO }], "instructions": "Be kind",
        });
        let folder = data.join("repos").join(PROJECT).join("group.json");
        std::fs::write(folder, group.to_string()).unwrap();

        let chats = ChatDatabase::default();
        chats.open(data.to_str().unwrap()).unwrap();
        let database = chats.get().unwrap();
        let links = PeerLinks::default();
        links.open_at(name, Some(data.join("peers.db")), Some(Duration::from_millis(200))).unwrap();
        let sandboxes = Sandboxes::new(chats.clone());
        let servers = RemoteServers::new(chats.clone(), Default::default());
        let queues = TaskQueues::new(chats.clone());
        let delivery = ChatDelivery::new(chats.clone(), queues.clone());
        let running_work = RunningWork::new(chats.clone(), queues.clone());
        let timers = ChatTimers::new(chats.clone(), Some(delivery.clone()));
        let settings = LiveConfig::default();
        let starts = ThreadStarts::new(StartParts {
            chats: chats.clone(),
            sandboxes: sandboxes.clone(),
            queues: queues.clone(),
            transforms: None,
            servers: servers.clone(),
            links: links.clone(),
        });
        let of = |folder: &str| data.join("ai").join(folder);
        let homes = Homes { claude: of("claude"), codex: of("codex"), copilot: of("copilot") };
        let moves = ThreadMoves::new(Parts {
            chats: chats.clone(),
            sandboxes: sandboxes.clone(),
            starts: starts.clone(),
            timers: timers.clone(),
            delivery: delivery.clone(),
            running_work: running_work.clone(),
            servers: servers.clone(),
            links: links.clone(),
            settings: settings.clone(),
            homes: homes.clone(),
            every: EVERY,
        });
        let parts = (Default::default(), None, Default::default(), Default::default());
        let tools = AgentTools::new(chats.clone(), parts.0, parts.1, parts.2, parts.3)
            .with_thread_moves(Some(moves.clone()));
        let stores = Stores {
            agent_tools: Some(tools),
            chats: Some(chats),
            queue: Some(queues.clone()),
            chat_delivery: Some(delivery),
            running_work: Some(running_work.clone()),
            sandboxes: Some(sandboxes),
            remote_servers: Some(servers),
            peer_channel: Some(links),
            thread_starts: Some(starts),
            chat_timers: Some(timers),
            thread_moves: Some(moves.clone()),
            ..Stores::default()
        };
        let known = json!({ "label": name, "reachable": true, "origin": name, "reports": true });
        let known = json!({ "threads": true, "machine": "Box", "host": known.to_string() });
        let node = Arc::<Queues>::default();
        let answers = Answers::from([
            node.answers("queue-context"),
            node.answers("queue-change"),
            node.answers("queue-start"),
            ("queue-stop-work", json!({}).into()),
            ("chat-timers-on", json!(false).into()),
            ("sandbox-context", json!({ "host": true, "enabled": true }).into()),
            ("project-chat", sessions(&homes)),
            ("sandbox-host", host(data.to_string_lossy().into_owned())),
            ("sandbox-thread-host", known.into()),
            ("sandbox-thread-extras", json!({ "extras": "{}" }).into()),
        ]);
        let front = Front::start_with("SANDBOX_SERVICE", stores, answers, None).await;
        let front = Arc::new(front);
        let _ = node.front.set(Arc::downgrade(&front));
        let told = Arc::<Mutex<Vec<String>>>::default();
        let ai = Ai { database: database.clone(), told: Arc::clone(&told) };
        queues.start(front.node.clone(), vec![Arc::new(ai)]);
        tokio::spawn(running_work.watch(front.node.clone()));
        let server = Self { front, queues: node, told, data, database, moves, settings, homes };
        server.switch(true);
        // Node opens the engine.
        server.engine("recover", json!({})).await;
        server
    }

    /// What the project chat's `move_thread` answers.
    async fn move_thread(&self, args: Value) -> Value {
        let tool = json!({
            "name": "move_thread", "description": "", "inputSchema": {},
            "context": { "projectId": PROJECT, "processId": "project-chat" },
        });
        let turn = json!({ "id": "r", "turn": "t", "tools": [tool] });
        let agent = self.front.store("agent_tools/register", turn).await["result"].clone();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let sent = client
            .post(format!("{}/call", agent["endpoint"].as_str().unwrap()))
            .bearer_auth(agent["token"].as_str().unwrap())
            .body(json!({ "name": "move_thread", "arguments": args }).to_string());
        let answer = sent.send().await.unwrap().text().await.unwrap();
        let answer: Value = serde_json::from_str(&answer).unwrap();
        serde_json::from_str(answer["content"][0]["text"].as_str().unwrap()).expect("JSON")
    }

    fn switch(&self, on: bool) {
        let config = json!({ "features": { "moveThreads": on } }).to_string();
        let file = self.data.join("config.yaml");
        self.settings.open(file.to_str().unwrap(), Js::parse(&config)).unwrap();
    }

    async fn engine(&self, op: &str, args: Value) -> Value {
        let call = json!({ "dataDir": self.data, "op": op, "args": args.to_string() });
        self.front.store("sandboxes/call", call).await
    }

    fn documents(&self, collection: &'static str) -> Documents {
        Documents::new(self.database.clone(), collection).unwrap()
    }

    fn records(&self) -> Vec<Value> {
        let rows = self.documents("sandboxes").list("_server").unwrap();
        rows.iter().map(|(_, row)| serde_json::from_str(row).unwrap()).collect()
    }

    fn record(&self, id: &str) -> Value {
        self.records().into_iter().find(|record| record["id"] == id).unwrap()
    }

    /// A thread that ran here in a sandbox of its own, with work in it.
    async fn thread(&self) -> String {
        let request = json!({ "title": "Fix it", "requestId": "rc1", "repos": [{ "url": REPO }] });
        let args = json!({ "request": request, "options": { "local": true } });
        let made = self.engine("acquire", args).await;
        until("the sandbox", || self.records().iter().any(|record| record["status"] == "ready"))
            .await;
        let id = self.records()[0]["id"].as_str().unwrap_or_else(|| panic!("{made}")).to_owned();
        let app = self.app(&id);
        std::fs::write(app.join("b.txt"), "committed\n").unwrap();
        git(&app, &["add", "-A"]);
        git(&app, &["commit", "-q", "-m", "second"]);
        std::fs::write(app.join("a.txt"), "changed\n").unwrap();
        std::fs::write(app.join(".env"), "KEY=1").unwrap();
        std::fs::write(app.join("big"), "stays").unwrap();
        self.chat(&id, "completed");
        let session = self.homes.copilot.join("s1");
        std::fs::create_dir_all(&session).unwrap();
        std::fs::write(session.join("events.jsonl"), "{}\n").unwrap();
        std::fs::write(session.join("workspace.yaml"), format!("id: s1\ncwd: {}\n", app.display()))
            .unwrap();
        let link = json!({
            "id": "rc1", "projectId": PROJECT, "serverId": "local", "title": "Fix it",
            "sandboxId": id, "workspaceId": format!("sandbox-{id}"), "state": "started",
            "processId": "queue_1", "createdAt": AT, "updatedAt": AT,
        });
        self.documents("remote-project-chats").put(PROJECT, "rc1", &link.to_string(), 0).unwrap();
        id
    }

    fn chat(&self, sandbox: &str, status: &str) {
        delete_process(&self.database, "queue_1").unwrap();
        let chat = json!({
            "id": "queue_1", "type": "chat", "status": status, "promptPreview": "Fix it",
            "startTime": AT, "workingDirectory": self.app(sandbox), "sdkSessionId": "s1",
            "metadata": {
                "type": "chat", "workspaceId": format!("sandbox-{sandbox}"), "mode": "autopilot",
                "provider": "copilot",
            },
        });
        let turn = json!({
            "role": "assistant", "content": "Done", "turnIndex": 0, "timestamp": AT, "timeline": [],
        });
        insert_process_json(&self.database, &chat.to_string(), &json!([turn]).to_string()).unwrap();
    }

    /// The AI gets to work in the chat, with `waiting` for its next turn.
    async fn work(&self, sandbox: &str, waiting: &[&str]) {
        let repo = format!("sandbox-{sandbox}");
        self.queues.open(&repo).await;
        self.say(&repo, "t", "Work", None).await;
        until("the AI works", || self.told.lock().unwrap().contains(&"Work".to_owned())).await;
        for text in waiting {
            let message = json!({ "id": text, "content": text, "createdAt": AT });
            let waits = PendingMessageEdit::Append(&message.to_string());
            edit_pending_messages(&self.database, "queue_1", waits).unwrap();
            self.say(&repo, &format!("pending-queue_1-{text}"), text, Some(message)).await;
        }
    }

    async fn say(&self, repo: &str, id: &str, text: &str, message: Option<Value>) {
        let mut payload = json!({ "kind": "chat", "processId": "queue_1", "prompt": text });
        if let Some(message) = message {
            payload["deferredMessage"] = message;
        }
        let task = json!({
            "id": id, "processId": "queue_1", "type": "chat", "priority": "normal",
            "repoId": repo, "payload": payload, "config": {},
        });
        self.queues.send(repo, "enqueue", json!([task])).await;
    }

    fn told(&self) -> Vec<String> {
        self.told.lock().unwrap().clone()
    }

    fn app(&self, sandbox: &str) -> PathBuf {
        Path::new(self.record(sandbox)["rootPath"].as_str().unwrap()).join("app")
    }

    fn link(&self) -> Value {
        let link = self.documents("remote-project-chats").get(PROJECT, "rc1").unwrap().unwrap();
        serde_json::from_str(&link).unwrap()
    }

    /// Knows the server `other` and is linked to it; its id here.
    async fn knows(&self, other: &Server, name: &'static str) -> String {
        let remote = Remote::start(name).await;
        self.front.store("remote_servers/open", json!({})).await;
        let address = format!("http://127.0.0.1:{}", remote.port);
        let input = json!({ "input": { "kind": "url", "label": "Far box", "url": address } });
        let added = self.front.store("remote_servers/create", input).await;
        let id = added["result"]["value"]["id"].as_str().unwrap().to_owned();
        self.front.store("remote_servers/health", json!({ "id": id })).await;
        self.links_to(&[(name, &other.front.url())]).await;
        id
    }

    async fn links_to(&self, peers: &[(&str, &str)]) {
        let peers = peers.iter().map(|(name, url)| json!({ "identity": name, "url": url }));
        let peers = json!({ "peers": peers.collect::<Vec<_>>() });
        self.front.store("peer_channel/set-peers", peers).await;
    }

    async fn moved(&self, id: &str) -> Move {
        let mut last = None;
        for _ in 0..600 {
            let known = self.moves.list(PROJECT).await.unwrap();
            let known = known.into_iter().find(|known| known.id == id).unwrap();
            if known.phase.finished() {
                return known;
            }
            last = Some(known);
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("never finished: {last:?}");
    }

    fn has_chat(&self) -> Option<Value> {
        let chat = get_process_json(&self.database, "queue_1").unwrap()?;
        serde_json::from_str(&chat).unwrap()
    }
}

/// A way to `to` that loses each ask of a move twice: before it gets there, and
/// then its answer. What came through, by ask.
async fn bad_line(to: &Arc<Mutex<String>>) -> (String, Arc<Mutex<HashMap<String, usize>>>) {
    let to = Arc::clone(to);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(HashMap::new()));
    let asks = Arc::clone(&seen);
    tokio::spawn(async move {
        loop {
            let (client, _) = listener.accept().await.unwrap();
            let address = to.lock().unwrap().strip_prefix("http://").unwrap().to_owned();
            // Killed, or not up again yet.
            let Ok(server) = TcpStream::connect(address).await else { continue };
            let asks = Arc::clone(&asks);
            tokio::spawn(async move {
                let (mut from_client, mut to_client) = client.into_split();
                let (mut from_server, mut to_server) = server.into_split();
                let answers = Arc::new(tokio::sync::Mutex::new(true));
                let answering = Arc::clone(&answers);
                let back = tokio::spawn(async move {
                    let mut bytes = vec![0; 65536];
                    while let Ok(count @ 1..) = from_server.read(&mut bytes).await {
                        if !*answering.lock().await
                            || to_client.write_all(&bytes[..count]).await.is_err()
                        {
                            return;
                        }
                    }
                });
                let mut bytes = vec![0; 65536];
                while let Ok(count @ 1..) = from_client.read(&mut bytes).await {
                    let text = String::from_utf8_lossy(&bytes[..count]).replace('\\', "");
                    let ask =
                        text.split("\"do\":\"").nth(1).and_then(|rest| rest.split('"').next());
                    let times = ask.map(|ask| {
                        let mut asks = asks.lock().unwrap();
                        let times = asks.entry(ask.to_owned()).or_insert(0);
                        *times += 1;
                        *times
                    });
                    match times {
                        Some(1) => return back.abort(),
                        Some(2) => *answers.lock().await = false,
                        _ => {}
                    }
                    if to_server.write_all(&bytes[..count]).await.is_err() {
                        return;
                    }
                }
            });
        }
    });
    (url, seen)
}

async fn until(what: &str, mut seen: impl FnMut() -> bool) {
    for _ in 0..600 {
        if seen() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("never: {what}");
}

fn read(folder: &Path, file: &str) -> String {
    std::fs::read_to_string(folder.join(file)).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_thread_goes_to_another_server_and_comes_back() {
    let world = World::new();
    let (here, there) = (Server::start(&world, "here").await, Server::start(&world, "there").await);
    let far = here.knows(&there, "there").await;
    let first = here.thread().await;
    let branch = here.record(&first)["branch"].clone();

    here.switch(false);
    let off = here.moves.begin(PROJECT, "rc1", &far, vec![]).await.unwrap_err();
    assert_eq!(off, "Moving threads is turned off on this server");
    here.switch(true);

    let begun = here.moves.begin(PROJECT, "rc1", &far, vec!["app/big".into()]).await.unwrap();
    let done = here.moved(&begun.id).await;
    assert_eq!((done.phase, &done.gave_up), (Phase::Moved, &None), "{done:?}");
    let second = done.to.sandbox.clone();
    let link = here.link();
    assert_eq!((&link["serverId"], &link["sandboxId"]), (&json!(far), &json!(second)));
    assert_eq!(link["workspaceId"], format!("sandbox-{second}"));

    let (app, record) = (there.app(&second), there.record(&second));
    assert_eq!((&record["branch"], &record["origin"]["server"]), (&branch, &json!("here")));
    assert!(record["origin"]["instructions"].as_str().unwrap().contains("Be kind"), "{record}");
    assert_eq!(
        (read(&app, "a.txt"), read(&app, "b.txt")),
        ("changed\n".into(), "committed\n".into())
    );
    assert_eq!(read(&app, ".env"), "KEY=1");
    assert!(!app.join("big").exists());
    let chat = there.has_chat().unwrap();
    assert_eq!(chat["metadata"]["workspaceId"], format!("sandbox-{second}"));
    assert_eq!(chat["conversationTurns"][0]["content"], "Done");
    // With what only the AI's process knew, which has ended.
    let log = there.homes.copilot.join("s1/events.jsonl");
    assert!(std::fs::read_to_string(log).unwrap().ends_with(KEPT));

    // The old one is put away with all it held, and runs nothing.
    let old = here.record(&first);
    assert_eq!((&old["status"], &old["moved"]), (&json!("parked"), &json!(true)));
    assert!(holds(&here.database, &format!("sandbox-{first}")).unwrap());
    assert!(!holds(&there.database, &format!("sandbox-{second}")).unwrap());
    for server in [&here, &there] {
        let left = std::fs::read_dir(server.data.join("thread-moves/parcels")).unwrap().count();
        assert_eq!(left, 0);
    }

    // And back, with what was done there: the project chat's tool leaves out
    // by itself what is too big.
    std::fs::write(app.join("a.txt"), "changed there\n").unwrap();
    std::fs::write(app.join("big"), vec![b'x'; 6 * 1024 * 1024]).unwrap();
    let missing = json!({ "error": "thread_id and server_id are required" });
    assert_eq!(here.move_thread(json!({ "thread_id": "rc1" })).await, missing);
    let ask = |source: Value| {
        let turn = json!({
            "role": "user", "content": "Move it", "timestamp": AT, "turnIndex": 0,
            "timeline": [], "turnSource": source,
        });
        let chat = json!({
            "id": "project-chat", "type": "chat", "status": "running", "promptPreview": "",
            "startTime": AT, "metadata": { "type": "chat", "workspaceId": PROJECT },
        });
        delete_process(&here.database, "project-chat").unwrap();
        let turns = json!([turn]).to_string();
        insert_process_json(&here.database, &chat.to_string(), &turns).unwrap();
    };
    let back = json!({ "thread_id": "rc1", "server_id": "local", "leave_out": ["app/x"] });
    ask(json!({ "source": "chat", "chatId": "queue_1" }));
    let not_theirs = here.move_thread(back.clone()).await;
    assert!(not_theirs["error"].as_str().unwrap().contains("only when the user asks"));
    ask(Value::Null);
    let unknown = json!({ "error": "Git ignores no file app/x there" });
    assert_eq!(here.move_thread(back).await, unknown);
    let nowhere = json!({ "thread_id": "queue_2", "server_id": "local" });
    let unknown = json!({ "error": "This project has no thread queue_2 in a sandbox" });
    assert_eq!(here.move_thread(nowhere).await, unknown);
    // By its chat's id, as the project chat's own list names it.
    let back = json!({ "thread_id": "queue_1", "server_id": "local" });
    let mut begun = here.move_thread(back.clone()).await;
    assert!(begun["note"].take().as_str().unwrap().contains("cancel"), "{begun}");
    let moving = json!({
        "moving": true, "ignored_files_moved": ["app/.env"],
        "ignored_files_left_behind": ["app/big"], "note": null,
    });
    assert_eq!(begun, moving);
    assert!(here.move_thread(back).await["error"].is_string(), "it moves already");
    let begun =
        here.moves.list(PROJECT).await.unwrap().into_iter().find(|known| known.to.server.is_none());
    let done = here.moved(&begun.unwrap().id).await;
    assert_eq!((done.phase, &done.gave_up), (Phase::Moved, &None), "{done:?}");
    let third = done.to.sandbox;
    let app = here.app(&third);
    assert_eq!(
        (read(&app, "a.txt"), read(&app, ".env")),
        ("changed there\n".into(), "KEY=1".into())
    );
    let record = here.record(&third);
    assert_eq!(record["branch"], branch);
    // Without it, the project's page takes the sandbox for deleted.
    let origin = &record["origin"];
    assert_eq!((&origin["server"], &origin["project"]), (&json!("here"), &json!(PROJECT)));
    assert_eq!(here.link()["serverId"], "local");
    let chat = here.has_chat().unwrap();
    assert_eq!(chat["metadata"]["workspaceId"], format!("sandbox-{third}"));
    assert!(!holds(&here.database, &format!("sandbox-{third}")).unwrap());
    // The file that is too big to put away keeps its folder.
    let old = there.record(&second);
    assert_eq!((&old["status"], &old["moved"]), (&json!("ready"), &json!(true)));
    assert_eq!(std::fs::metadata(there.app(&second).join("big")).unwrap().len(), 6 * 1024 * 1024);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_connection_that_breaks_at_each_step_only_makes_the_move_slower() {
    let world = World::new();
    let (here, there) = (Server::start(&world, "here").await, Server::start(&world, "there").await);
    let far = here.knows(&there, "there").await;
    let first = here.thread().await;
    let (line, seen) = bad_line(&Arc::new(Mutex::new(there.front.url()))).await;
    here.links_to(&[("there", &line)]).await;

    let begun = here.moves.begin(PROJECT, "rc1", &far, vec![]).await.unwrap();
    let done = here.moved(&begun.id).await;
    assert_eq!((done.phase, &done.gave_up), (Phase::Moved, &None), "{done:?}");
    assert_eq!(there.records().len(), 1);
    assert_eq!(there.has_chat().unwrap()["conversationTurns"].as_array().unwrap().len(), 1);
    assert_eq!(read(&there.app(&done.to.sandbox), "a.txt"), "changed\n");
    assert_eq!(here.record(&first)["status"], "parked");

    let begun = here.moves.begin(PROJECT, "rc1", "local", vec![]).await.unwrap();
    let done = here.moved(&begun.id).await;
    assert_eq!((done.phase, &done.gave_up), (Phase::Moved, &None), "{done:?}");
    assert_eq!(read(&here.app(&done.to.sandbox), "a.txt"), "changed\n");
    let seen = seen.lock().unwrap().clone();
    for ask in [
        "make", "ready", "known", "arrived", "unpack", "continue", "look", "hold", "record",
        "pack", "close",
    ] {
        assert!(seen.get(ask).is_some_and(|times| *times > 2), "{ask}: {seen:?}");
    }
}

/// A server on threads of its own, so that all it does can be stopped at once.
struct Process {
    runtime: Option<tokio::runtime::Runtime>,
    server: Option<Server>,
}

impl Process {
    async fn start(dir: PathBuf, name: &'static str) -> Self {
        let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        let server = runtime.spawn(async move { Server::start_in(&dir, name).await });
        Self { server: Some(server.await.unwrap()), runtime: Some(runtime) }
    }

    fn server(&self) -> &Server {
        self.server.as_ref().unwrap()
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        self.runtime.take().unwrap().shutdown_background();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_killed_at_any_step_goes_on_with_the_move() {
    let world = World::new();
    let dir = || world.dir.path().to_owned();
    let mut here = Process::start(dir(), "here").await;
    let mut there = Process::start(dir(), "there").await;
    let far = here.server().knows(there.server(), "there").await;
    let first = here.server().thread().await;
    here.server().work(&first, &["And then"]).await;
    let address = Arc::new(Mutex::new(there.server().front.url()));
    let (line, seen) = bad_line(&address).await;
    here.server().links_to(&[("there", &line)]).await;

    let begun = here.server().moves.begin(PROJECT, "rc1", &far, vec![]).await.unwrap();
    // The third time an ask gets through, and is answered.
    for (ask, kills_target) in [
        ("known", true),
        ("unpack", true),
        ("unpack", false),
        ("continue", true),
        ("continue", false),
    ] {
        let before =
            if kills_target { 0 } else { seen.lock().unwrap().get(ask).copied().unwrap_or(0) };
        for _ in 0..20_000 {
            let times = seen.lock().unwrap().get(ask).copied().unwrap_or(0);
            let known = here.server().moves.list(PROJECT).await.unwrap_or_default();
            if times > before.max(2) || known.iter().any(|known| known.phase.finished()) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        if kills_target {
            drop(there);
            there = Process::start(dir(), "there").await;
            *address.lock().unwrap() = there.server().front.url();
        } else {
            drop(here);
            here = Process::start(dir(), "here").await;
            here.server().front.store("remote_servers/open", json!({})).await;
        }
        here.server().links_to(&[("there", &line)]).await;
    }
    let (here, there) = (here.server(), there.server());
    let done = here.moved(&begun.id).await;
    assert_eq!((done.phase, &done.gave_up), (Phase::Moved, &None), "{done:?}");
    assert_eq!(there.records().len(), 1);
    assert_eq!(there.has_chat().unwrap()["conversationTurns"].as_array().unwrap().len(), 1);
    assert_eq!(read(&there.app(&done.to.sandbox), "a.txt"), "changed\n");
    assert_eq!(here.record(&first)["status"], "parked");
    assert!(holds(&here.database, &format!("sandbox-{first}")).unwrap());
    // Each message has its one task, whichever run of the server it was made in.
    let tasks = there.database.clone();
    until("the tasks", || get_queue_task_rows(&tasks, None, &[], true).unwrap().len() == 2).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_move_that_is_refused_or_cancelled_leaves_the_thread_as_it_was() {
    let world = World::new();
    let (here, there) = (Server::start(&world, "here").await, Server::start(&world, "there").await);
    let far = here.knows(&there, "there").await;
    let first = here.thread().await;
    let as_it_was = |here: &Server| {
        assert_eq!(
            (&here.link()["serverId"], &here.link()["sandboxId"]),
            (&json!("local"), &json!(first))
        );
        assert_eq!(here.record(&first)["status"], "ready");
        assert!(!holds(&here.database, &format!("sandbox-{first}")).unwrap());
        assert_eq!(read(&here.app(&first), "a.txt"), "changed\n");
        assert_eq!(git(&here.app(&first), &["status", "--porcelain"]), "M a.txt");
    };

    there.switch(false);
    let begun = here.moves.begin(PROJECT, "rc1", &far, vec![]).await.unwrap();
    let done = here.moved(&begun.id).await;
    let why = done.gave_up.as_deref();
    assert_eq!((done.phase, why), (Phase::Cancelled, Some("Moving threads is turned off there")));
    assert!(there.records().is_empty());
    as_it_was(&here);
    // The user sees why, until they put it away.
    let project = json!({ "projectId": PROJECT });
    let failed = json!({
        "id": begun.id, "sandboxId": first, "serverId": far, "state": "THREAD_MOVE_STATE_FAILED",
        "error": "Moving threads is turned off there",
    });
    assert_eq!(
        here.front.rpc(LIST, project.clone()).await,
        json!({ "moves": [failed], "enabled": true })
    );
    let this = json!({ "projectId": PROJECT, "id": begun.id });
    assert_eq!(here.front.rpc(DELETE, this).await, json!({}));
    assert_eq!(here.front.rpc(LIST, project.clone()).await, json!({ "enabled": true }));
    there.switch(true);

    // A file that is too big can only stay.
    let app = here.app(&first);
    std::fs::write(app.join("big"), vec![b'x'; 6 * 1024 * 1024]).unwrap();
    let thread = json!({ "projectId": PROJECT, "threadId": "rc1" });
    let files = json!({ "files": [
        { "path": "app/.env", "sizeBytes": "5" },
        { "path": "app/big", "sizeBytes": "6291456", "tooBig": true },
    ] });
    assert_eq!(here.front.rpc(FILES, thread.clone()).await, files);
    let too_big = here.moves.begin(PROJECT, "rc1", &far, vec![]).await.unwrap_err();
    assert_eq!(too_big, "The local files are too big to move. Leave some out");
    std::fs::write(app.join("big"), "stays").unwrap();

    // A chat that is being compacted is waited for, until the user gives up.
    let compacting = json!({ "metadata": {
        "type": "chat", "workspaceId": format!("sandbox-{first}"), "mode": "autopilot",
        "provider": "copilot", "compaction": { "state": "running" },
    } });
    update_process_json(&here.database, "queue_1", &compacting.to_string(), &["metadata".into()])
        .unwrap();
    let create = json!({ "projectId": PROJECT, "threadId": "rc1", "serverId": far });
    let begun = here.front.rpc(CREATE, create).await["move"].clone();
    assert_eq!(begun["state"], "THREAD_MOVE_STATE_PREPARING");
    let id = begun["id"].as_str().unwrap();
    let mut seen = None;
    for _ in 0..600 {
        seen = here.moves.list(PROJECT).await.unwrap().into_iter().find(|known| {
            known.id == id && known.phase == Phase::Pausing && known.failing.is_some()
        });
        if seen.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(seen.unwrap().failing.unwrap().error, "A chat there is being compacted");
    assert!(!holds(&here.database, &format!("sandbox-{first}")).unwrap());
    assert!(here.moves.cancel(PROJECT, id).await.unwrap());
    let done = here.moved(id).await;
    assert_eq!((done.phase, done.gave_up), (Phase::Cancelled, None));
    assert_eq!(there.record(&done.to.sandbox)["status"], "removed");
    assert!(there.has_chat().is_none());
    as_it_was(&here);
}

const MOVED: &str = "Continue where you left off. This thread moved to another computer during your last turn, so it stopped partway.";

#[tokio::test(flavor = "multi_thread")]
async fn a_reply_that_is_cut_off_goes_on_there_before_what_waits() {
    let world = World::new();
    let (here, there) = (Server::start(&world, "here").await, Server::start(&world, "there").await);
    let far = here.knows(&there, "there").await;
    let first = here.thread().await;
    here.work(&first, &["And then", "And last"]).await;
    let (line, _) = bad_line(&Arc::new(Mutex::new(there.front.url()))).await;
    here.links_to(&[("there", &line)]).await;

    let begun = here.moves.begin(PROJECT, "rc1", &far, vec![]).await.unwrap();
    // One more message, once all is packed.
    until("the parcel", || {
        let parcels = here.data.join("thread-moves/parcels").join(&begun.id);
        let files = std::fs::read_dir(parcels).into_iter().flatten().flatten();
        files.map(|file| file.path()).any(|path| path.extension().is_some_and(|it| it == "parcel"))
    })
    .await;
    let message = json!({ "id": "late", "content": "Too late?", "createdAt": AT });
    let waits = PendingMessageEdit::Append(&message.to_string());
    edit_pending_messages(&here.database, "queue_1", waits).unwrap();

    let done = here.moved(&begun.id).await;
    assert_eq!((done.phase, &done.gave_up), (Phase::Moved, &None), "{done:?}");
    until("all of it", || there.told().len() == 4).await;
    let told = there.told();
    assert!(told[0].starts_with(MOVED), "{told:?}");
    assert_eq!(told[1..], ["And then", "And last", "Too late?"]);
    assert_eq!(here.told(), ["Work"]);
    let chat = there.has_chat().unwrap();
    assert!(chat["pendingMessages"].as_array().is_none_or(Vec::is_empty), "{chat}");
    assert!(open_tasks_of(&here.database, "queue_1").unwrap().is_empty());
    let from = &there.record(&done.to.sandbox)["movedFrom"];
    assert_eq!(from["rootPath"], here.record(&first)["rootPath"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reply_that_is_cut_off_goes_on_here_when_the_move_is_given_up() {
    let world = World::new();
    let (here, there) = (Server::start(&world, "here").await, Server::start(&world, "there").await);
    let far = here.knows(&there, "there").await;
    let first = here.thread().await;
    here.work(&first, &["And then"]).await;
    let begun = here.moves.begin(PROJECT, "rc1", &far, vec![]).await.unwrap();
    until("the other server's sandbox", || !there.records().is_empty()).await;
    until("the hold", || holds(&here.database, &format!("sandbox-{first}")).unwrap()).await;
    // Unreachable from now on.
    here.links_to(&[("there", "http://127.0.0.1:1")]).await;
    assert!(here.moves.cancel(PROJECT, &begun.id).await.unwrap());

    until("all of it", || here.told().len() == 3).await;
    let told = here.told();
    assert!(told[1..].contains(&"And then".to_owned()), "{told:?}");
    let given_up = "the move was given up and you are still on the same one";
    assert!(told[1..].iter().any(|text| text.contains(given_up)), "{told:?}");
    assert!(there.told().is_empty() && there.has_chat().is_none());
}
