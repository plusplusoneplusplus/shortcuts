//! What somebody writes in the WhatsApp group, against what Node made of it.
//! coc's `whatsapp-requests-parity.test.ts` ran every step of
//! `fixtures/whatsapp-requests.json` on Node's router and wrote down what came
//! of it. The commands themselves are made up: they have their own script.
//! Nothing here reaches WhatsApp.

use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use async_trait::async_trait;
use coc_native_core::connector::commands::ParsedCommand;
use coc_native_core::messaging::incoming_images::Image;
use coc_native_core::messaging::whatsapp_receipts::Receipts;
use coc_native_core::ralph::json::Js;
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_server::incoming_images::{DownloadFailure, IncomingImage};
use coc_server::messaging_channel::{MessagingChannel, SendFailure};
use coc_server::messaging_commands::Request;
use coc_server::question_relay::{AskingChats, QuestionRelay};
use coc_server::whatsapp_answers::requests::{
    ChatRequest, CommandReplies, Message, NotAdded, RequestQueue, WhatsAppRequests,
};
use coc_server::whatsapp_answers::{Chats, WhatsAppAnswers};
use futures_util::future::join_all;
use messaging_connector::ImageDownloadOptions;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

const GROUP: &str = "g@g.us";
const PNG: &[u8] = &[
    0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, b'I', b'H', b'D', b'R', 0, 0, 0,
    1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89,
];

/// What was done, in an order that does not depend on how things that happen at
/// the same moment take turns: the requests in their order, then what each
/// message got in its order. Answers to a question are handed in on their own.
fn by_message(did: &Js) -> Js {
    let mut did = list(did);
    did.sort_by_key(|one| match &list(one)[..] {
        [Js::Str(what), ..] if what == "add" => String::new(),
        [.., last] => last.to_json(),
        [] => String::new(),
    });
    Js::Arr(did)
}

/// The made-up WhatsApp, chats and queue.
#[derive(Default)]
struct World {
    now: HashMap<String, Js>,
    count: u32,
    did: Vec<Js>,
    /// The ids made up by the router, by the order in which they came up.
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
    fn next(&mut self, key: &str) -> Js {
        let mut planned: VecDeque<Js> = list(&self.get(key)).into();
        let next = planned.pop_front().unwrap_or_default();
        self.now.insert(key.into(), Js::Arr(planned.into()));
        next
    }

    /// Puts a chat or task among the others; `Undef` takes it away.
    fn put(&mut self, key: &str, id: &str, value: Js) {
        let mut all = match self.get(key) {
            all @ Js::Obj(_) => all,
            _ => Js::Obj(Vec::new()),
        };
        all.set(id, value);
        self.now.insert(key.into(), all);
    }

    /// `text` with the ids that the router made up as `T1`, `T2`, …
    fn known(&mut self, text: &str) -> String {
        let is_id = |part: &str| uuid::Uuid::parse_str(part).is_ok();
        let mut out = String::new();
        let mut rest = text;
        while let Some(next) = rest.chars().next() {
            match rest.get(..36).filter(|part| is_id(part)) {
                Some(id) => {
                    let known = self.ids.iter().position(|known| known == id);
                    let at = known.unwrap_or_else(|| {
                        self.ids.push(id.into());
                        self.ids.len() - 1
                    });
                    out.push_str(&format!("T{}", at + 1));
                    rest = &rest[36..];
                }
                None => {
                    out.push(next);
                    rest = &rest[next.len_utf8()..];
                }
            }
        }
        out
    }
}

#[derive(Clone, Default)]
struct Shared(Arc<Mutex<World>>);

impl Shared {
    fn world(&self) -> MutexGuard<'_, World> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn did(&self, what: &str, rest: Vec<Js>) {
        let mut did = vec![Js::str(what)];
        did.extend(rest);
        self.world().did.push(Js::Arr(did));
    }
}

#[async_trait]
impl MessagingChannel for Shared {
    async fn react(&self, message_id: &str) -> Result<(), SendFailure> {
        self.did("react", vec![Js::str(message_id)]);
        match some(&self.world().get("reactions")) {
            Some(error) => Err(SendFailure::Failed(error)),
            None => Ok(()),
        }
    }

    fn enabled(&self) -> bool {
        true
    }

    fn connected(&self) -> bool {
        true
    }

    fn chat_key(&self) -> Option<String> {
        some(&self.world().get("group"))
    }

    async fn send(&self, text: &str, reply_to: Option<&str>) -> Result<String, SendFailure> {
        let text = self.world().known(text);
        self.did("send", vec![Js::Str(text), reply_to.map_or(Js::Null, Js::str)]);
        let mut world = self.world();
        let planned = world.next("sends");
        match &*string(&planned.prop("fail")) {
            "" => {}
            "not-connected" => return Err(SendFailure::NotConnected),
            other => return Err(SendFailure::Failed(other.into())),
        }
        world.count += 1;
        Ok(format!("S{}", world.count))
    }
}

#[async_trait]
impl Chats for Shared {
    fn task(&self, id: &str) -> Option<Js> {
        self.world().get("tasks").get(id).filter(|task| matches!(task, Js::Obj(_))).cloned()
    }

    async fn chat(&self, id: &str) -> Result<Option<Js>, String> {
        match self.world().get("chats") {
            Js::Str(error) => Err(error),
            chats => Ok(chats.get(id).cloned()),
        }
    }

    async fn workspaces(&self) -> Result<Vec<Js>, String> {
        // Like a real one, it lets other messages overtake.
        tokio::task::yield_now().await;
        Ok(list(&self.world().get("workspaces")))
    }
}

#[async_trait]
impl AskingChats for Shared {
    async fn open_questions(&self, chat_id: &str) -> Result<Vec<String>, String> {
        let chat = self.chat(chat_id).await?.unwrap_or_default();
        let open = list(&chat.prop("pendingAskUser"));
        Ok(open.iter().map(|question| string(&question.prop("questionId"))).collect())
    }

    async fn submit(&self, _: &str, _: &str, answers: Vec<Js>) -> Result<bool, String> {
        self.did("answers", vec![Js::Arr(answers)]);
        Ok(true)
    }
}

#[async_trait]
impl RequestQueue for Shared {
    async fn controls_chats(&self) -> Result<bool, String> {
        Ok(self.world().get("controls").truthy())
    }

    async fn project_chat(&self, workspace_id: &str) -> Result<Option<String>, String> {
        Ok(some(&self.world().get("projects").prop(workspace_id)))
    }

    async fn add(&self, request: &ChatRequest) -> Result<(), NotAdded> {
        let ChatRequest { id, workspace_id, chat_id, text, mode, .. } = request;
        let mode = mode.as_ref().map_or(Js::Null, Js::str);
        let asked = [Js::str(workspace_id), Js::str(text), mode, Js::str(chat_id), Js::str(id)];
        let asked = self.world().known(&Js::Arr(asked.into()).to_json());
        let images = request.images.iter().find(|(key, _)| *key == "images");
        let images = images.map_or(0, |(_, images)| list(images).len());
        self.did("add", vec![Js::Str(asked), Js::Num(images as f64)]);
        let mut world = self.world();
        let fail = string(&world.next("adds").prop("fail"));
        if fail != "refused" {
            let mut payload = vec![
                ("kind", Js::str("chat")),
                ("workspaceId", Js::str(workspace_id)),
                ("prompt", Js::str(text)),
                ("relayRequestId", Js::str(id)),
            ];
            if request.follow_up {
                payload.push(("processId", Js::str(chat_id)));
            }
            let task = Js::obj(vec![
                ("id", Js::str(id)),
                ("type", Js::str("chat")),
                ("repoId", Js::str(workspace_id)),
                ("processId", Js::str(chat_id)),
                ("status", Js::str("queued")),
                ("payload", Js::obj(payload)),
            ]);
            world.put("tasks", id, task);
        }
        if fail == "unreadable" {
            world.now.insert("tasks".into(), Js::Obj(Vec::new()));
            world.now.insert("chats".into(), Js::str("broken"));
        }
        if fail.is_empty() {
            Ok(())
        } else {
            // This one always knows whether it did.
            Err(NotAdded::Refused("refused".into()))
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
        let selection = request.selection;
        let repo = selection.repo();
        let or_none = repo.clone().unwrap_or("none".into());
        let args = &command.args;
        Ok(match &*command.kind {
            "select-repo" => {
                selection.select_repo(args)?;
                format!("repo {args}")
            }
            "select-topic" => {
                selection.select_topic(&or_none, Some(args))?;
                format!("topic {args}")
            }
            "create-topic" => {
                selection.select_topic(&or_none, None)?;
                "new topic".into()
            }
            "compact" => {
                let target = request.compact_target.as_ref();
                format!("compact {}", target.map_or("-", |target| &target.chat_id))
            }
            "list-topics" => "topic\n".repeat(1000),
            "quota" => return Err("SECRET".into()),
            kind => {
                let null = || "null".to_owned();
                let topic = selection.topic(repo.as_deref().unwrap_or_default());
                format!("{kind} {} {}", repo.unwrap_or_else(null), topic.unwrap_or_else(null))
            }
        })
    }
}

/// An image of this kind: `ok`, one that ends the connection, or a failure.
struct Picture {
    kind: String,
    world: Shared,
    router: WhatsAppRequests,
}

#[async_trait]
impl IncomingImage for Picture {
    async fn download(&self, _: ImageDownloadOptions) -> Result<Image, DownloadFailure> {
        self.world.did("download", vec![Js::str(&self.kind)]);
        let failure = match &*self.kind {
            "ok" => None,
            "reset" => {
                self.router.reset();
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
    data_dir: String,
    answers: WhatsAppAnswers,
    questions: QuestionRelay,
    router: WhatsAppRequests,
    before: HashMap<&'static str, String>,
}

impl Bridge {
    fn open(world: &Shared, data_dir: &str) -> Self {
        let shared = Arc::new(world.clone());
        let (settled, _) = mpsc::unbounded_channel();
        let receipts = Receipts::open(data_dir).unwrap();
        let answers = WhatsAppAnswers::new(receipts, shared.clone(), shared.clone(), settled);
        let questions = QuestionRelay::new(vec![Arc::new(answers.clone())], shared.clone());
        let router = WhatsAppRequests::new(
            data_dir,
            answers.clone(),
            questions.clone(),
            Arc::new(MadeUp),
            shared,
        );
        let (world, data_dir) = (world.clone(), data_dir.to_owned());
        Self { world, data_dir, answers, questions, router, before: HashMap::new() }
    }

    /// `<id>` in a step is the task of that message.
    fn real(&self, step: &Js) -> Js {
        let mut text = step.to_json();
        while let Some(at) = text.find('<') {
            let end = at + text[at..].find('>').unwrap();
            let task = {
                let receipts = self.answers.receipts();
                let (_, receipt) = receipts.find(&text[at + 1..end]).unwrap();
                receipt.text("taskId").to_owned()
            };
            text.replace_range(at..=end, &task);
        }
        Js::parse(&text).unwrap()
    }

    /// What is saved now, as far as it changed.
    fn saved(&mut self) -> Js {
        let mut now = Vec::new();
        let state = Path::new(&self.data_dir).join("messaging/whatsapp/native/state.json");
        let selection = std::fs::read_to_string(state).unwrap_or_default();
        now.push(("selection", Js::Str(self.world.world().known(&selection))));
        for workspace in ["global-workspace-00", "w1", "w2"] {
            let attachments = repo_data_path(&self.data_dir, workspace, "attachments");
            let folders = std::fs::read_dir(attachments).map_or(0, |folders| folders.count());
            let file = repo_data_path(&self.data_dir, workspace, "whatsapp-native-bindings.json");
            let rows = std::fs::read_to_string(file).unwrap_or_default();
            let mut saved = vec![Js::Num(folders as f64)];
            for row in list(&Js::parse(&rows).unwrap_or_default()) {
                saved.push(Js::Str(self.world.world().known(&row.to_json())));
            }
            now.push((workspace, Js::Arr(saved)));
        }
        now.retain(|(name, saved)| {
            let saved = saved.to_json();
            self.before.insert(name, saved.clone()) != Some(saved)
        });
        Js::obj(now)
    }

    fn message(&self, value: &Js) -> Message {
        let picture = |kind: &Js| {
            let (world, router) = (self.world.clone(), self.router.clone());
            Arc::new(Picture { kind: string(kind), world, router }) as Arc<dyn IncomingImage>
        };
        Message {
            chat: some(&value.prop("chat")).unwrap_or(GROUP.into()),
            id: string(&value.prop("id")),
            text: string(&value.prop("text")),
            from_me: !value.prop("other").truthy(),
            quoted: some(&value.prop("to")),
            images: list(&value.prop("images")).iter().map(picture).collect(),
        }
    }

    async fn run(&mut self, step: &Js) -> Js {
        let name = step.js_entries()[0].0.clone();
        let value = step.prop(&name);
        match &*name {
            "world" => self.world.world().set(&value),
            "task" => {
                let mut task = self.world.task(&string(&value)).unwrap();
                for (field, value) in step.prop("set").js_entries() {
                    task.set(field, value.clone());
                }
                self.world.world().put("tasks", &string(&value), task);
            }
            "saved" => {
                let mut chat = step.prop("as");
                chat.set("id", value.clone());
                self.world.world().put("chats", &string(&value), chat);
            }
            "restart" => {
                let before = std::mem::take(&mut self.before);
                *self = Self { before, ..Self::open(&self.world, &self.data_dir) };
                self.answers.restore().await.unwrap();
            }
            "reset" => self.router.reset(),
            "release" => {
                let mut receipts = self.answers.receipts();
                let (key, _) = receipts.find(&string(&value)).unwrap();
                receipts.change(key, |row| row.set("releaseState", "released")).unwrap();
            }
            "notice" => {
                let (workspace, chat) =
                    (string(&step.prop("workspace")), string(&step.prop("chat")));
                let mut receipts = self.answers.receipts();
                receipts.record_notice(GROUP, &workspace, &chat, &string(&value)).unwrap();
            }
            "ask" => {
                let request = coc_server::question_relay::Request {
                    chat_id: string(&value.prop("chat")),
                    request_id: string(&value.prop("request")),
                    origin: None,
                };
                let asked = self.questions.ask(request, list(&value.prop("questions")), None);
                return Js::Bool(asked.is_some());
            }
            "message" => {
                let stop = CancellationToken::new();
                if step.prop("stopped").truthy() {
                    stop.cancel();
                }
                let messages = match &value {
                    Js::Arr(messages) => messages.clone(),
                    one => vec![one.clone()],
                };
                let messages: Vec<_> = messages.iter().map(|one| self.message(one)).collect();
                let handled = messages.into_iter().map(|one| self.router.handle(one, stop.clone()));
                let handled = join_all(handled).await.into_iter();
                let told = |handled: Result<(), String>| match handled {
                    Ok(()) => Js::str("ok"),
                    Err(_) => Js::str("failed"),
                };
                return Js::Arr(handled.map(told).collect());
            }
            other => panic!("no step `{other}`"),
        }
        Js::Null
    }
}

#[tokio::test]
async fn messages_go_where_node_sent_them() {
    let script = include_str!("fixtures/whatsapp-requests.json");
    let steps = list(&Js::parse(script).unwrap().prop("steps"));
    let directory = tempfile::tempdir().unwrap();
    let world = Shared::default();
    world.world().set(&Js::obj(vec![("group", Js::str(GROUP))]));
    let mut bridge = Bridge::open(&world, directory.path().to_str().unwrap());
    assert!(steps.len() > 150);
    for entry in steps {
        let step = entry.prop("step");
        let answer = bridge.run(&bridge.real(&step)).await;
        // One thread runs everything, so what the step started gets its turns.
        for _ in 0..100 {
            tokio::task::yield_now().await;
        }
        let did = Js::Arr(std::mem::take(&mut world.world().did));
        let outcome = Js::obj(vec![("answer", answer), ("did", did), ("saved", bridge.saved())]);
        let mut both = [outcome, entry.prop("outcome")];
        let answers = |one: &Js| list(one).first() == Some(&Js::str("answers"));
        if matches!(step.prop("message"), Js::Arr(_))
            || list(&both[1].prop("did")).iter().any(answers)
        {
            both.iter_mut().for_each(|one| one.set("did", by_message(&one.prop("did"))));
        }
        let [ours, nodes] = both.map(|one| one.to_json());
        assert_eq!(ours, nodes, "{}", step.to_json());
    }
}
