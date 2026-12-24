//! Answers to WhatsApp, and the receipts saved for them, against what Node
//! did with the same requests. coc's `whatsapp-answers-parity.test.ts` ran
//! every step of `fixtures/whatsapp-answers.json` on Node's classes and wrote
//! down what came of it. Nothing here reaches WhatsApp.

use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};

use async_trait::async_trait;
use coc_native_core::messaging::whatsapp_receipts::{Receipt, ReceiptKey, Receipts};
use coc_native_core::ralph::json::Js;
use coc_native_core::store::process_ops::{insert_process_json, register_workspace_json};
use coc_server::chat_database::ChatDatabase;
use coc_server::messaging_channel::{MessagingChannel, SendFailure};
use coc_server::task_queues::{Ended, TaskQueues};
use coc_server::whatsapp_answers::{Chats, OwnChats, WhatsAppAnswers};
use tokio::sync::mpsc;

/// The made-up WhatsApp, and the chats and tasks.
#[derive(Default)]
struct World {
    connected: bool,
    group: Js,
    workspaces: Vec<Js>,
    sends: VecDeque<Js>,
    broken: Vec<Js>,
    tasks: BTreeMap<String, Js>,
    chats: BTreeMap<String, Js>,
    sent: Vec<Js>,
    count: u32,
}

fn list(value: &Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items.clone(),
        _ => Vec::new(),
    }
}

fn string(value: &Js) -> String {
    match value {
        Js::Str(text) => text.clone(),
        _ => String::new(),
    }
}

impl World {
    fn set(&mut self, change: &Js) {
        for (key, value) in change.js_entries() {
            match key.as_str() {
                "connected" => self.connected = value.truthy(),
                "group" => self.group = value.clone(),
                "workspaces" => self.workspaces = list(value),
                "sends" => self.sends = list(value).into(),
                "broken" => self.broken = list(value),
                "tasks" | "chats" => {
                    let of = if key == "tasks" { &mut self.tasks } else { &mut self.chats };
                    of.extend(list(value).into_iter().map(|item| (string(&item.prop("id")), item)));
                }
                other => panic!("no `{other}` in this world"),
            }
        }
    }
}

#[derive(Clone, Default)]
struct Shared(Arc<Mutex<World>>);

impl Shared {
    fn world(&self) -> MutexGuard<'_, World> {
        self.0.lock().unwrap()
    }
}

#[async_trait]
impl MessagingChannel for Shared {
    async fn react(&self, _message_id: &str) -> Result<(), SendFailure> {
        Ok(())
    }

    fn enabled(&self) -> bool {
        true
    }

    fn connected(&self) -> bool {
        self.world().connected
    }

    fn chat_key(&self) -> Option<String> {
        Some(string(&self.world().group)).filter(|group| !group.is_empty())
    }

    async fn send(&self, text: &str, reply_to: Option<&str>) -> Result<String, SendFailure> {
        let mut world = self.world();
        world.sent.push(Js::Arr(vec![Js::str(text), Js::opt_str(reply_to)]));
        let Some(planned) = world.sends.pop_front() else {
            world.count += 1;
            return Ok(format!("S{}", world.count));
        };
        match &*string(&planned.prop("fail")) {
            "" => {}
            "not-connected" => return Err(SendFailure::NotConnected),
            other => return Err(SendFailure::Failed(other.into())),
        }
        world.set(&planned.prop("then"));
        Ok(string(&planned.prop("id")))
    }
}

#[async_trait]
impl Chats for Shared {
    fn task(&self, id: &str) -> Option<Js> {
        self.world().tasks.get(id).cloned()
    }

    async fn chat(&self, id: &str) -> Result<Option<Js>, String> {
        let world = self.world();
        if world.broken.contains(&Js::str(id)) {
            return Err("unreadable".into());
        }
        Ok(world.chats.get(id).cloned())
    }

    async fn workspaces(&self) -> Result<Vec<Js>, String> {
        Ok(self.world().workspaces.clone())
    }
}

type Answer = Result<Js, String>;

struct Bridge<'a> {
    world: &'a Shared,
    data_dir: &'a str,
    answers: WhatsAppAnswers,
    settled: mpsc::UnboundedReceiver<()>,
}

impl<'a> Bridge<'a> {
    fn open(world: &'a Shared, data_dir: &'a str) -> Self {
        let (tell, settled) = mpsc::unbounded_channel();
        let receipts = Receipts::open(data_dir).unwrap();
        let shared = Arc::new(world.clone());
        let answers = WhatsAppAnswers::new(receipts, shared.clone(), shared, tell);
        Self { world, data_dir, answers, settled }
    }

    fn receipt(&self, message: &Js) -> Option<(ReceiptKey, Js)> {
        let receipts = self.answers.receipts();
        receipts.find(&string(message)).map(|(key, row)| (key, row.0.clone()))
    }

    async fn run(&mut self, name: &str, step: &Js) -> Answer {
        let value = step.prop(name);
        let done = |done: Result<(), String>| done.map(|()| Js::Null);
        let id = string(&step.prop("id"));
        match name {
            "world" => self.world.world().set(&value),
            "restart" => {
                *self = Self::open(self.world, self.data_dir);
                self.answers.restore().await?;
                return Ok(Js::Num(self.answers.receipts().entries().count() as f64));
            }
            "add" => {
                let added = self.answers.receipts().add(Receipt(value))?;
                return Ok(Js::Bool(added.is_some()));
            }
            "finished" => return done(self.answers.finished(&string(&value)).await),
            "reconnected" => return done(self.answers.reconnected().await),
            "find" => return Ok(self.receipt(&value).map_or(Js::Null, |(_, row)| row)),
            "notice" => {
                let of = |key: &str| string(&value.prop(key));
                let mut receipts = self.answers.receipts();
                let (workspace, chat) = (of("workspaceId"), of("processId"));
                return done(receipts.record_notice(&of("groupJid"), &workspace, &chat, &id));
            }
            "question" => {
                let (key, _) = self.receipt(&value).unwrap();
                return done(self.answers.receipts().record_question(key, &id));
            }
            "isQuestion" => {
                return Ok(Js::Bool(self.answers.receipts().is_question(&string(&value))))
            }
            "isKnown" => return Ok(Js::Bool(self.answers.receipts().is_known(&string(&value)))),
            "outbound" => {
                let mut receipts = self.answers.receipts();
                return done(receipts.selection().record_outbound(&string(&value)));
            }
            "discard" => {
                let (key, _) = self.receipt(&value).unwrap();
                return done(self.answers.receipts().discard(key));
            }
            "select" => {
                let mut receipts = self.answers.receipts();
                let selection = receipts.selection();
                let of = |key: &str| Some(string(&value.prop(key))).filter(|id| !id.is_empty());
                if let Some(repo) = of("repo") {
                    selection.select_repo(&repo)?;
                    return Ok(selection.selected_repo().map_or(Js::Null, Js::str));
                }
                let workspace = of("workspace").unwrap();
                selection.select_topic(&workspace, of("chat").as_deref())?;
                return Ok(selection.topic(&workspace).map_or(Js::Null, Js::str));
            }
            "write" => {
                let text = match step.prop("text") {
                    Js::Str(text) => text,
                    _ => step.prop("rows").to_json(),
                };
                fs::write(receipts_file(self.data_dir, &string(&value)), text).unwrap();
            }
            other => panic!("no step `{other}`"),
        }
        Ok(Js::Null)
    }
}

fn receipts_file(data_dir: &str, workspace: &str) -> String {
    format!("{data_dir}/repos/{workspace}/whatsapp-native-bindings.json")
}

/// The receipts of a file as text, one by one; what is not a list is one text.
fn rows(text: Option<&String>) -> Vec<String> {
    match text.map(|text| (text, Js::parse(text))) {
        None => Vec::new(),
        Some((_, Some(Js::Arr(rows)))) => rows.iter().map(Js::to_json).collect(),
        Some((_, Some(saved))) => vec![saved.to_json()],
        Some((text, None)) => vec![text.clone()],
    }
}

/// How many a file has now, and those that are new.
fn difference(before: Option<&String>, now: Option<&String>) -> Js {
    let (had, has) = (rows(before), rows(now));
    let new = has.iter().filter(|row| !had.contains(row)).map(|row| Js::str(&**row));
    Js::obj(vec![("count", Js::Num(has.len() as f64)), ("rows", Js::Arr(new.collect()))])
}

#[tokio::test]
async fn answers_and_receipts_are_those_of_node() {
    let script = include_str!("fixtures/whatsapp-answers.json");
    let steps = list(&Js::parse(script).unwrap().prop("steps"));
    let directory = tempfile::tempdir().unwrap();
    let data_dir = directory.path().to_str().unwrap();
    let world = Shared::default();
    let mut bridge = Bridge::open(&world, data_dir);
    let mut before = BTreeMap::new();
    assert!(steps.len() > 150);
    for entry in steps {
        let step = entry.prop("step");
        let name = step.js_entries()[0].0.clone();
        let answer = bridge.run(&name, &step).await;
        let answer = answer.unwrap_or_else(|error| Js::obj(vec![("failure", Js::Str(error))]));
        let mut settled = 0.0;
        while bridge.settled.try_recv().is_ok() {
            settled += 1.0;
        }
        let state = format!("{data_dir}/messaging/whatsapp/native/state.json");
        let files = [
            ("w1", receipts_file(data_dir, "w1")),
            ("w2", receipts_file(data_dir, "w2")),
            ("state", state),
        ];
        let read =
            |file: String| Path::new(&file).exists().then(|| fs::read_to_string(file).unwrap());
        let now = files.map(|(name, file)| (name, read(file)));
        let changed = now.iter().filter(|(name, text)| before.get(name) != text.as_ref());
        let changed =
            changed.map(|(name, text)| (*name, difference(before.get(name), text.as_ref())));
        let outcome = Js::obj(vec![
            ("answer", answer),
            ("sent", Js::Arr(std::mem::take(&mut world.world().sent))),
            ("settled", Js::Num(settled)),
            ("changed", Js::obj(changed.collect())),
        ]);
        before = now.into_iter().filter_map(|(name, text)| Some((name, text?))).collect();
        assert_eq!(outcome.to_json(), entry.prop("outcome").to_json(), "{}", step.to_json());
    }
}

/// The chats of the database, and the end of a task as the queues tell it.
#[tokio::test]
async fn a_task_that_ends_answers_from_the_stored_chat() {
    let directory = tempfile::tempdir().unwrap();
    let data_dir = directory.path().to_str().unwrap();
    let chats = ChatDatabase::default();
    chats.open(data_dir).unwrap();
    let stored = chats.transaction(|database| {
        let workspace = r#"{"id":"w1","name":"Alpha","rootPath":"/alpha"}"#;
        register_workspace_json(database, workspace)?;
        let chat = r#"{"id":"queue_a","type":"chat","status":"completed","title":"Chat","promptPreview":"",
            "startTime":"2026-01-01T00:00:00.000Z","metadata":{"workspaceId":"w1","queueTaskId":"a"}}"#;
        let turn = |role: &str, index: u8, more: &str| {
            format!(
                r#"{{"role":"{role}","content":"{role} text","turnIndex":{index},
                "timestamp":"2026-01-01T00:00:00.000Z","timeline":[]{more}}}"#
            )
        };
        let turns = [turn("user", 0, r#","relayRequestId":"a""#), turn("assistant", 1, "")];
        insert_process_json(database, chat, &format!("[{}]", turns.join(",")))
    });
    stored.await.unwrap();

    let world = Shared::default();
    world.world().connected = true;
    world.world().group = Js::str("1@g.us");
    let own = OwnChats { queues: TaskQueues::new(chats.clone()), chats };
    let (tell, mut settled) = mpsc::unbounded_channel();
    let receipts = Receipts::open(data_dir).unwrap();
    let answers = WhatsAppAnswers::new(receipts, Arc::new(world.clone()), Arc::new(own), tell);
    answers.restore().await.unwrap();
    let receipt = r#"{"groupJid":"1@g.us","workspaceId":"w1","processId":"queue_a","taskId":"a",
        "inboundId":"in","outboundIds":[],"nextPart":0,"status":"queued"}"#;
    answers.receipts().add(Receipt(Js::parse(receipt).unwrap())).unwrap().unwrap();

    let (end, ended) = mpsc::unbounded_channel();
    tokio::spawn(answers.clone().follow(ended));
    for status in ["removed", "completed"] {
        let task = Ended {
            queue: 1,
            repo_id: "w1".into(),
            task_id: "a".into(),
            chat_id: "queue_a".into(),
            status: status.into(),
            error: None,
            started: true,
            payload: Js::Null,
        };
        end.send(task).unwrap();
    }
    settled.recv().await.unwrap();
    let sent = Js::Arr(world.world().sent.clone()).to_json();
    assert_eq!(sent, r#"[["Alpha · Chat\n\nassistant text","in"]]"#);
    assert!(!answers.is_delivering("in"));
}
