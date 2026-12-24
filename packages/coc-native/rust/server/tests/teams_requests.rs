//! What somebody writes in the Teams channel, against what Node made of it.
//! coc's `teams-requests-parity.test.ts` ran every step of
//! `fixtures/teams-requests.json` on Node's handler and wrote down what came
//! of it. The commands themselves are made up: they have their own script.
//! Nothing here reaches Teams.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError};

use async_trait::async_trait;
use coc_native_core::connector::commands::ParsedCommand;
use coc_native_core::messaging::incoming_images::Image;
use coc_native_core::messaging::teams_receipts::TeamsReceipts;
use coc_native_core::messaging::teams_state::ChannelIdentity;
use coc_native_core::ralph::json::Js;
use coc_server::incoming_images::{DownloadFailure, IncomingImage};
use coc_server::messaging_commands::Request;
use coc_server::question_relay::{AskingChats, Origin, Place, QuestionRelay};
use coc_server::teams_answers::bindings::ChannelBindings;
use coc_server::teams_answers::requests::{Message, Parts, RequestConnection, TeamsRequests};
use coc_server::teams_answers::{RequestChats, SendFailure, Target, TeamsAnswers, TeamsChannel};
use coc_server::whatsapp_answers::requests::{ChatRequest, CommandReplies, NotAdded, RequestQueue};
use coc_server::whatsapp_answers::Chats;
use futures_util::future::join_all;
use messaging_connector::ImageDownloadOptions;
use regex::{Captures, Regex};

const PNG: &[u8] = &[
    0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, b'I', b'H', b'D', b'R', 0, 0, 0,
    1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89,
];

static ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}").unwrap());
static TIME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\d{4}-\d\d-\d\dT[\d:.]+Z").unwrap());

/// The made-up Teams, chats and queue.
#[derive(Default)]
struct World {
    now: BTreeMap<String, Js>,
    count: u32,
    did: Vec<Js>,
    reacted: Vec<Js>,
    /// The ids of requests, in their order.
    ids: Vec<String>,
}

fn list(value: &Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items.clone(),
        _ => Vec::new(),
    }
}

fn some(value: &Js) -> Option<String> {
    match value {
        Js::Str(text) if !text.is_empty() => Some(text.clone()),
        _ => None,
    }
}

fn string(value: &Js) -> String {
    some(value).unwrap_or_default()
}

fn or_null(text: Option<&str>) -> Js {
    text.map_or(Js::Null, Js::str)
}

impl World {
    fn set(&mut self, change: &Js) {
        for (key, value) in change.js_entries() {
            self.now.insert(key.clone(), value.clone());
        }
    }

    fn get(&self, key: &str) -> Js {
        self.now.get(key).cloned().unwrap_or_default()
    }

    /// The next of the outcomes planned for sends or requests.
    fn next(&mut self, key: &str) -> String {
        let mut planned = list(&self.get(key));
        let next = if planned.is_empty() { Js::Null } else { planned.remove(0) };
        self.now.insert(key.into(), Js::Arr(planned));
        string(&next)
    }

    fn known(&self, text: &str) -> String {
        let name = |found: &Captures| {
            let at = self.ids.iter().position(|known| *known == found[0]);
            at.map_or("?".into(), |at| format!("T{}", at + 1))
        };
        TIME.replace_all(&ID.replace_all(text, name), "now").into_owned()
    }
}

#[derive(Clone)]
struct Shared {
    world: Arc<Mutex<World>>,
    data_dir: String,
}

impl Shared {
    fn world(&self) -> MutexGuard<'_, World> {
        self.world.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn did(&self, did: &[Js]) {
        self.world().did.push(Js::Arr(did.to_vec()));
    }
}

#[async_trait]
impl TeamsChannel for Shared {
    fn target(&self) -> Option<Target> {
        Some(Target { team: "team".into(), channel: string(&self.world().get("channel")) })
    }

    async fn send(
        &self,
        _: &Target,
        html: &str,
        root: Option<&str>,
    ) -> Result<String, SendFailure> {
        self.did(&[Js::str("send"), Js::str(html), or_null(root)]);
        let mut world = self.world();
        if world.next("sends") == "refused" {
            return Err(SendFailure::Refused { message: "refused".into(), retry_after_ms: None });
        }
        world.count += 1;
        Ok(format!("S{}", world.count))
    }
}

#[async_trait]
impl RequestConnection for Shared {
    fn identity(&self) -> Option<ChannelIdentity> {
        let world = self.world();
        Some(ChannelIdentity {
            account_key: string(&world.get("account")),
            team_id: "team".into(),
            channel_id: string(&world.get("channel")),
        })
    }

    fn is_own_account(&self, sender_id: &str) -> bool {
        sender_id == "me"
    }

    async fn react(&self, message_id: &str) -> Result<(), String> {
        let mut world = self.world();
        world.reacted.push(Js::str(message_id));
        let is_broken = string(&world.get("reactions")) == "broken";
        if is_broken {
            Err("no".into())
        } else {
            Ok(())
        }
    }

    fn event(&self, kind: &'static str) {
        self.did(&[Js::str("event"), Js::str(kind)]);
    }
}

#[async_trait]
impl Chats for Shared {
    fn task(&self, id: &str) -> Option<Js> {
        self.world().get("tasks").get(id).cloned()
    }

    async fn chat(&self, id: &str) -> Result<Option<Js>, String> {
        Ok(self.world().get("chats").get(id).cloned())
    }

    async fn workspaces(&self) -> Result<Vec<Js>, String> {
        let mut workspaces = list(&self.world().get("workspaces"));
        for workspace in &mut workspaces {
            if let Some(root) = some(&workspace.prop("rootPath")) {
                workspace.set("rootPath", Js::Str(root.replace("$DIR", &self.data_dir)));
            }
        }
        Ok(workspaces)
    }
}

impl RequestChats for Shared {
    fn request_tasks(&self, request_id: &str) -> Vec<Js> {
        self.task(request_id).into_iter().collect()
    }
}

#[async_trait]
impl AskingChats for Shared {
    async fn open_questions(&self, chat_id: &str) -> Result<Vec<String>, String> {
        let open = list(&self.chat(chat_id).await?.unwrap_or_default().prop("pendingAskUser"));
        Ok(open.iter().map(|question| string(&question.prop("questionId"))).collect())
    }

    async fn submit(&self, _: &str, _: &str, answers: Vec<Js>) -> Result<bool, String> {
        self.did(&[Js::str("answers"), Js::Arr(answers)]);
        Ok(true)
    }
}

#[async_trait]
impl RequestQueue for Shared {
    async fn controls_chats(&self) -> Result<bool, String> {
        Ok(false)
    }

    async fn project_chat(&self, _: &str) -> Result<Option<String>, String> {
        panic!("the channel has a chat")
    }

    async fn add(&self, request: &ChatRequest) -> Result<(), NotAdded> {
        assert!(request.follow_up);
        let ChatRequest { id, workspace_id, chat_id, text, mode, .. } = request;
        let images = request.images.iter().find(|(key, _)| *key == "images");
        let images = images.map_or(0, |(_, images)| list(images).len());
        self.world().ids.push(id.clone());
        let name = self.world().known(id);
        self.did(&[
            Js::str("add"),
            Js::str(workspace_id),
            Js::str(chat_id),
            Js::Str(name),
            Js::str(text),
            or_null(mode.as_deref()),
            Js::Num(images as f64),
        ]);
        let mut world = self.world();
        let failure = world.next("adds");
        if !matches!(&*failure, "refused" | "unknown") {
            let task = Js::obj(vec![
                ("id", Js::str(id)),
                ("repoId", Js::str(workspace_id)),
                ("processId", Js::str(chat_id)),
                ("status", Js::str("queued")),
            ]);
            let mut tasks = match world.get("tasks") {
                tasks @ Js::Obj(_) => tasks,
                _ => Js::Obj(Vec::new()),
            };
            tasks.set(id, task);
            world.now.insert("tasks".into(), tasks);
        }
        match &*failure {
            "" => Ok(()),
            "unknown" => Err(NotAdded::Unknown),
            _ => Err(NotAdded::Refused(failure)),
        }
    }
}

struct MadeUp;

#[async_trait]
impl CommandReplies for MadeUp {
    async fn reply(
        &self,
        command: &ParsedCommand,
        request: &Request<'_>,
    ) -> Result<String, String> {
        match &*command.kind {
            "help" => Ok(request.style.help()),
            "quota" => Err("no quota".into()),
            "compact" => {
                let target = request.compact_target.clone().unwrap();
                let Origin { platform, place } = request.origin.clone().unwrap();
                let Place { chat_key, thread_id } = place;
                let (workspace, chat) = (target.workspace_id.unwrap(), target.chat_id);
                let words = [
                    "compact",
                    &workspace,
                    &chat,
                    &command.args,
                    &platform,
                    &chat_key,
                    &thread_id.unwrap(),
                ];
                Ok(words.join(" "))
            }
            kind => Ok(format!("{kind}\n").repeat(600)),
        }
    }
}

/// An image of this kind: `ok`, one that ends the connection or the binding,
/// or a failure.
struct Picture {
    kind: String,
    world: Shared,
    router: TeamsRequests,
}

#[async_trait]
impl IncomingImage for Picture {
    async fn download(&self, _: ImageDownloadOptions) -> Result<Image, DownloadFailure> {
        self.world.did(&[Js::str("download"), Js::str(&self.kind)]);
        let failure = match &*self.kind {
            "ok" => None,
            "reset" => {
                self.router.reset();
                None
            }
            "unbind" => {
                self.world.world().now.remove("chats");
                None
            }
            "download" => Some(DownloadFailure::Download),
            "timeout" => Some(DownloadFailure::Timeout),
            "unsupported" => Some(DownloadFailure::Unsupported),
            "size-limit" => Some(DownloadFailure::SizeLimit),
            "access-denied" => Some(DownloadFailure::AccessDenied),
            "cancelled" => Some(DownloadFailure::Cancelled),
            other => panic!("no image `{other}`"),
        };
        let image = Image { mime_type: "image/png".into(), bytes: PNG.into() };
        failure.map_or(Ok(image), Err)
    }
}

struct Bridge {
    world: Shared,
    questions: QuestionRelay,
    answers: TeamsAnswers,
    router: TeamsRequests,
}

impl Bridge {
    fn open(world: &Shared) -> Self {
        let shared = Arc::new(world.clone());
        let enabled = world.clone();
        let answers = TeamsAnswers::new(
            TeamsReceipts::new(&world.data_dir),
            shared.clone(),
            shared.clone(),
            Box::new(move || enabled.world().get("enabled").truthy()),
        );
        let questions = QuestionRelay::new(vec![Arc::new(answers.clone())], shared.clone());
        let reacts = world.clone();
        let router = TeamsRequests::new(Parts {
            data_dir: world.data_dir.clone(),
            answers: answers.clone(),
            questions: questions.clone(),
            commands: Arc::new(MadeUp),
            queue: shared.clone(),
            connection: shared.clone(),
            bindings: Arc::new(ChannelBindings::new(&world.data_dir, shared)),
            reacts: Box::new(move || reacts.world().get("reactions").truthy()),
        });
        Self { world: world.clone(), questions, answers, router }
    }

    fn message(&self, value: &Js) -> Message {
        let picture = |kind: &Js| {
            let (world, router) = (self.world.clone(), self.router.clone());
            Arc::new(Picture { kind: string(kind), world, router }) as Arc<dyn IncomingImage>
        };
        let time = |text: String| chrono::DateTime::parse_from_rfc3339(&text).unwrap();
        Message {
            channel: string(&self.world.world().get("channel")),
            id: string(&value.prop("id")),
            thread: some(&value.prop("to")),
            text: string(&value.prop("text")),
            sender_id: match value.prop("from") {
                Js::Undef => Some("me".into()),
                from => some(&from),
            },
            sender_name: some(&value.prop("name")),
            by_bot: value.prop("bot").truthy(),
            at: some(&value.prop("at")).map(|at| time(at).timestamp_millis() as f64),
            is_replay: value.prop("replay").truthy(),
            is_selection_replay: value.prop("selection").truthy(),
            images: list(&value.prop("images")).iter().map(picture).collect(),
        }
    }

    async fn run(&mut self, step: &Js) -> Js {
        let (name, value) = step.js_entries()[0].clone();
        match &*name {
            "world" => self.world.world().set(&value),
            "restart" => {
                *self = Self::open(&self.world);
                self.answers.restore().await.unwrap();
            }
            "reset" => self.router.reset(),
            "ask" => {
                let origin = value.prop("origin");
                let place = Place {
                    chat_key: string(&origin.prop("chatKey")),
                    thread_id: some(&origin.prop("threadId")),
                };
                let request = coc_server::question_relay::Request {
                    chat_id: string(&value.prop("chat")),
                    request_id: string(&value.prop("request")),
                    origin: some(&origin.prop("connector"))
                        .map(|platform| Origin { platform, place }),
                };
                let asked = self.questions.ask(request, list(&value.prop("questions")), None);
                return Js::Bool(asked.is_some());
            }
            "message" => {
                let messages = match &value {
                    Js::Arr(messages) => messages.clone(),
                    one => vec![one.clone()],
                };
                let messages: Vec<_> = messages.iter().map(|one| self.message(one)).collect();
                let handled = messages.iter().map(|message| self.router.handle(message));
                let told = |handled: Result<(), String>| {
                    Js::str(if handled.is_ok() { "ok" } else { "failed" })
                };
                return Js::Arr(join_all(handled).await.into_iter().map(told).collect());
            }
            other => panic!("no step `{other}`"),
        }
        Js::Null
    }
}

/// Every saved record by its path, and how many folders of images there are.
fn records(world: &World, data_dir: &Path) -> BTreeMap<String, Js> {
    fn read(at: &Path, name: &str, visit: &mut dyn FnMut(&Path, String)) {
        for entry in fs::read_dir(at).unwrap() {
            let path = entry.unwrap().path();
            let name = format!("{name}{}", path.file_name().unwrap().to_str().unwrap());
            if path.is_dir() {
                read(&path, &format!("{name}/"), visit);
            }
            visit(&path, name);
        }
    }
    let (mut found, mut images) = (BTreeMap::new(), 0);
    read(data_dir, "", &mut |path, name| {
        if name.rsplit('/').nth(1) == Some("attachments") {
            images += 1;
        }
        if name.ends_with(".json") {
            found.insert(name, Js::Str(world.known(&fs::read_to_string(path).unwrap())));
        }
    });
    found.insert("images".into(), Js::Num(f64::from(images)));
    found
}

fn world_in(data_dir: &Path) -> Shared {
    Shared { world: Arc::default(), data_dir: data_dir.to_str().unwrap().into() }
}

/// Lets what a step started get its turns: one thread runs everything.
async fn settle() {
    for _ in 0..100 {
        tokio::task::yield_now().await;
    }
}

#[tokio::test]
async fn messages_go_where_node_sent_them() {
    let script = include_str!("fixtures/teams-requests.json");
    let steps = list(&Js::parse(script).unwrap().prop("steps"));
    assert!(steps.len() > 200);
    let directory = tempfile::tempdir().unwrap();
    let world = world_in(directory.path());
    let mut bridge = Bridge::open(&world);
    let mut before = BTreeMap::new();
    for entry in steps {
        let step = entry.prop("step");
        let answer = bridge.run(&step).await;
        settle().await;
        let mut world = world.world();
        let now = records(&world, directory.path());
        let saved: Vec<_> = now
            .iter()
            .filter(|(name, saved)| before.get(*name) != Some(*saved))
            .map(|(name, saved)| (name.clone(), saved.clone()))
            .collect();
        let gone: Vec<_> = before.keys().filter(|name| !now.contains_key(*name)).collect();
        let outcome = Js::obj(vec![
            ("answer", answer),
            ("did", Js::Arr(std::mem::take(&mut world.did))),
            ("reacted", Js::Arr(std::mem::take(&mut world.reacted))),
            ("saved", Js::Obj(saved)),
            ("gone", Js::Arr(gone.into_iter().map(Js::str).collect())),
        ]);
        before = now;
        // The order of the names is the test's own.
        let sorted = |outcome: &Js| {
            let mut saved: Vec<_> =
                outcome.prop("saved").js_entries().into_iter().cloned().collect();
            saved.sort_by(|one, other| one.0.cmp(&other.0));
            let mut outcome = outcome.clone();
            outcome.set("saved", Js::Obj(saved));
            outcome.to_json()
        };
        let (ours, nodes) = (sorted(&outcome), sorted(&entry.prop("outcome")));
        assert_eq!(ours, nodes, "{}", step.to_json());
    }
}

#[tokio::test]
async fn a_message_of_another_channel_goes_nowhere() {
    let directory = tempfile::tempdir().unwrap();
    let world = world_in(directory.path());
    world.world().set(&Js::parse(r#"{"channel":"ch","enabled":true}"#).unwrap());
    let bridge = Bridge::open(&world);
    let message = Message {
        channel: "other".into(),
        id: "m1".into(),
        text: "/help".into(),
        ..Message::default()
    };
    bridge.router.handle(&message).await.unwrap();
    assert!(world.world().did.is_empty());
}

/// Node never leaves this open, so the script has no such step.
#[tokio::test]
async fn a_request_that_may_be_queued_is_not_sent_again() {
    let directory = tempfile::tempdir().unwrap();
    let world = world_in(directory.path());
    let mut bridge = Bridge::open(&world);
    // The script binds the channel first; then the queue does not say what it did.
    let steps =
        list(&Js::parse(include_str!("fixtures/teams-requests.json")).unwrap().prop("steps"));
    let is_admitted = |entry: &Js| entry.to_json().contains("dispatch-follow-up");
    let bound = steps.iter().position(is_admitted).unwrap();
    for entry in &steps[..=bound] {
        bridge.run(&entry.prop("step")).await;
        settle().await;
    }
    world.world().set(&Js::parse(r#"{"adds":["unknown"]}"#).unwrap());
    world.world().did.clear();
    let message = Js::parse(r#"{"message":{"id":"open","text":"hello"}}"#).unwrap();
    bridge.run(&message).await;
    let told = Js::Arr(std::mem::take(&mut world.world().did)).to_json();
    assert!(told.contains("[\"add\"") && told.contains("may be queued already"), "{told}");
    bridge.run(&message).await;
    assert!(world.world().did.is_empty(), "it was sent again");
}
