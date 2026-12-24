//! Answers, questions and job notices for Teams, and the receipts saved for
//! them, against what Node did with the same requests. coc's
//! `teams-answers-parity.test.ts` ran every step of
//! `fixtures/teams-answers.json` on Node's relay and wrote down what came of
//! it. Nothing here reaches Teams.

use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use async_trait::async_trait;
use coc_native_core::messaging::notices::Operation;
use coc_native_core::messaging::teams::Question;
use coc_native_core::messaging::teams_receipts::{
    Admission, Admitted, EndedTask, TeamsReceipts, ThreadChat,
};
use coc_native_core::ralph::json::Js;
use coc_server::job_notices::{Notice, NoticeTransport, Owner};
use coc_server::question_relay::{Origin, Place, QuestionTransport, Request};
use coc_server::task_queues::Ended;
use coc_server::teams_answers::{RequestChats, SendFailure, Target, TeamsAnswers, TeamsChannel};
use coc_server::whatsapp_answers::Chats;
use regex::{Captures, Regex};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;

/// The made-up Teams, and the chats and tasks.
#[derive(Default)]
struct World {
    connected: bool,
    enabled: bool,
    team: String,
    channel: String,
    workspaces: Vec<Js>,
    sends: VecDeque<Js>,
    broken: Vec<Js>,
    tasks: BTreeMap<String, Js>,
    chats: BTreeMap<String, Js>,
    sent: Vec<Js>,
    count: u32,
    /// The bridge, for what happens while it sends.
    answers: Option<TeamsAnswers>,
}

fn list(value: &Js) -> Vec<Js> {
    match value {
        Js::Arr(items) => items.clone(),
        _ => Vec::new(),
    }
}

fn some(value: &Js) -> Option<String> {
    match value {
        Js::Str(text) => Some(text.clone()),
        _ => None,
    }
}

fn string(value: &Js) -> String {
    some(value).unwrap_or_default()
}

fn now() -> f64 {
    chrono::Utc::now().timestamp_millis() as f64
}

/// Names a long text by its start, length and hash.
fn short(text: &str) -> String {
    let length = text.encode_utf16().count();
    if length < 2000 {
        return text.into();
    }
    let start: String = text.chars().take(60).collect();
    let hash = format!("{:x}", Sha256::digest(text));
    format!("{start} ({length}, {})", &hash[..16])
}

/// The text with its times as `past` or `in 2s`.
fn timeless(text: &str) -> String {
    let time = Regex::new(r"\d{4}-\d\d-\d\dT[\d:.]+Z").unwrap();
    let relative = |found: &Captures| {
        let at = chrono::DateTime::parse_from_rfc3339(&found[0]).unwrap();
        let wait = ((at.timestamp_millis() as f64 - now()) / 1000.0).round();
        if wait > 0.0 {
            format!("in {wait}s")
        } else {
            "past".into()
        }
    };
    time.replace_all(text, relative).into_owned()
}

impl World {
    fn set(&mut self, change: &Js) {
        for (key, value) in change.js_entries() {
            match key.as_str() {
                "connected" => self.connected = value.truthy(),
                "enabled" => self.enabled = value.truthy(),
                "team" => self.team = string(value),
                "channel" => self.channel = string(value),
                "workspaces" => self.workspaces = list(value),
                "sends" => self.sends = list(value).into(),
                "broken" => self.broken = list(value),
                "tasks" | "chats" => {
                    let of = if key == "tasks" { &mut self.tasks } else { &mut self.chats };
                    of.extend(list(value).into_iter().map(|item| (string(&item.prop("id")), item)));
                }
                "select" => {
                    let root = string(&value.prop("root"));
                    let chat = ThreadChat {
                        selected: true,
                        workspace_id: string(&value.prop("workspaceId")),
                        process_id: some(&value.prop("processId")),
                        task_id: None,
                        released: false,
                        chat_released: false,
                    };
                    let mut receipts = self.answers.as_ref().unwrap().receipts();
                    receipts
                        .select([&self.team, &self.channel, &root], &chat, None, now())
                        .unwrap();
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
impl TeamsChannel for Shared {
    fn target(&self) -> Option<Target> {
        let world = self.world();
        world.connected.then(|| Target { team: world.team.clone(), channel: world.channel.clone() })
    }

    async fn send(
        &self,
        target: &Target,
        html: &str,
        root: Option<&str>,
    ) -> Result<String, SendFailure> {
        assert_eq!(self.target().as_ref(), Some(target));
        let mut world = self.world();
        world.sent.push(Js::Arr(vec![Js::str(short(html)), root.map_or(Js::Null, Js::str)]));
        let Some(planned) = world.sends.pop_front() else {
            world.count += 1;
            return Ok(format!("S{}", world.count));
        };
        let retry_after_ms = match planned.prop("retryAfter") {
            Js::Num(wait) => Some(wait),
            _ => None,
        };
        match &*string(&planned.prop("fail")) {
            "" => {}
            "not-sent" => return Err(SendFailure::NotSent),
            "unknown" => return Err(SendFailure::Unknown("unknown".into())),
            other => return Err(SendFailure::Refused { message: other.into(), retry_after_ms }),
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

impl RequestChats for Shared {
    fn request_tasks(&self, request_id: &str) -> Vec<Js> {
        let carries =
            |task: &&Js| string(&task.prop("payload").prop("relayRequestId")) == request_id;
        self.world().tasks.values().filter(carries).cloned().collect()
    }
}

fn place(value: &Js) -> Place {
    Place { chat_key: string(&value.prop("chatKey")), thread_id: some(&value.prop("threadId")) }
}

fn request(value: &Js) -> Request {
    let origin = value.prop("origin");
    Request {
        chat_id: string(&value.prop("processId")),
        request_id: string(&value.prop("requestId")),
        origin: some(&origin.prop("platform"))
            .map(|platform| Origin { platform, place: place(&origin) }),
    }
}

fn notice(value: &Js) -> Notice {
    let of = |key: &str| some(&value.prop(key));
    Notice {
        owner: Owner {
            workspace_id: of("workspaceId").unwrap(),
            chat_id: of("processId").unwrap(),
        },
        repo: of("repo").unwrap(),
        title: of("title").unwrap(),
        operation: match of("operation").as_deref() {
            Some("compact") if value.prop("auto").truthy() => Operation::AutoCompaction,
            Some("compact") => Operation::Compaction,
            _ => Operation::Job,
        },
        status: of("status").unwrap(),
        body: of("body"),
        detail: of("detail"),
        thread_id: of("threadId"),
        follows: None,
    }
}

/// Every saved record by its path.
fn records(data_dir: &Path) -> BTreeMap<String, String> {
    fn read(at: &Path, data_dir: &Path, records: &mut BTreeMap<String, String>) {
        for entry in fs::read_dir(at).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                read(&path, data_dir, records);
            } else if path.extension().is_some_and(|kind| kind == "json") {
                let name = path.strip_prefix(data_dir).unwrap().to_str().unwrap();
                records.insert(name.replace('\\', "/"), fs::read_to_string(&path).unwrap());
            }
        }
    }
    let mut found = BTreeMap::new();
    read(data_dir, data_dir, &mut found);
    found
}

/// Sets a field of the receipts that match.
fn change(data_dir: &Path, matches: impl Fn(&Js) -> bool, key: &str, value: &Js) {
    let mut files = records(data_dir);
    files.retain(|file, _| file.contains("teams-answer-relay"));
    for (file, text) in files {
        let row = Js::parse(&text).unwrap();
        if matches(&row) {
            let mut fields: Vec<_> = row.js_entries().into_iter().cloned().collect();
            fields
                .iter_mut()
                .filter(|(own, _)| own == key)
                .for_each(|(_, old)| *old = value.clone());
            fs::write(data_dir.join(file), Js::Obj(fields).to_json()).unwrap();
        }
    }
}

struct Bridge<'a> {
    world: &'a Shared,
    data_dir: &'a Path,
    answers: TeamsAnswers,
    /// Until the next restart.
    runs: Arc<AtomicBool>,
}

impl<'a> Bridge<'a> {
    fn open(world: &'a Shared, data_dir: &'a Path) -> Self {
        let runs = Arc::new(AtomicBool::new(true));
        let (is_on, shared, own) = (runs.clone(), world.clone(), Arc::new(world.clone()));
        let answers = TeamsAnswers::new(
            TeamsReceipts::new(data_dir.to_str().unwrap()),
            own.clone(),
            own,
            Box::new(move || is_on.load(Ordering::SeqCst) && shared.world().enabled),
        );
        world.world().answers = Some(answers.clone());
        Self { world, data_dir, answers, runs }
    }

    async fn run(&mut self, name: &str, step: &Js) -> Result<Js, String> {
        let value = step.prop(name);
        let of = |key: &str| string(&value.prop(key));
        let answers = &self.answers;
        match name {
            "world" => self.world.world().set(&value),
            "select" => self.world.world().set(&Js::obj(vec![("select", value)])),
            "restart" => {
                self.runs.store(false, Ordering::SeqCst);
                *self = Self::open(self.world, self.data_dir);
                self.answers.restore().await?;
            }
            "admit" => {
                let admission = Admission {
                    workspace_id: of("workspaceId"),
                    team_id: of("teamId"),
                    channel_id: of("channelId"),
                    message_id: of("messageId"),
                    root_id: of("rootId"),
                    task_id: of("taskId"),
                    process_id: of("processId"),
                    request_id: some(&value.prop("requestId")),
                    admission_only: value.prop("admissionOnly").truthy(),
                    pending: value.prop("pending").truthy(),
                };
                if let Admitted::Duplicate(task) = answers.receipts().admit(&admission, now())? {
                    return Ok(Js::Str(task));
                }
            }
            "acknowledged" => answers.acknowledged(&string(&value)).await?,
            "acknowledgedMessage" => {
                let (team, channel) = {
                    let world = self.world.world();
                    (world.team.clone(), world.channel.clone())
                };
                answers.acknowledged_message([&team, &channel, &string(&value)]).await?;
            }
            "finished" => {
                answers.receipts().task_ended(&EndedTask {
                    id: of("id"),
                    workspace_id: some(&value.prop("repoId")),
                    process_id: some(&value.prop("processId")),
                    request_id: some(&value.prop("payload").prop("relayRequestId")),
                    status: of("status"),
                })?;
                answers.finished(&of("processId"), &of("id")).await?;
            }
            "reconnected" => answers.reconnected().await?,
            "due" => {
                let past = Js::str("2020-01-01T00:00:00.000Z");
                let waits = |row: &Js| some(&row.prop("nextAttemptAt")).is_some();
                change(self.data_dir, waits, "nextAttemptAt", &past);
            }
            "status" => {
                let is_it = |row: &Js| string(&row.prop("messageId")) == of("message");
                change(self.data_dir, is_it, "status", &value.prop("status"));
            }
            "locate" => {
                let Some(place) = answers.locate(&request(&value)) else { return Ok(Js::Null) };
                let mut fields = vec![("chatKey", Js::Str(place.chat_key))];
                fields.extend(place.thread_id.map(|thread| ("threadId", Js::Str(thread))));
                return Ok(Js::obj(fields));
            }
            "ask" => {
                let question = Question {
                    progress: some(&value.prop("progress")),
                    question: of("question"),
                    options: list(&value.prop("options")).iter().map(string).collect(),
                    draft: some(&value.prop("draft")),
                    hint: of("hint"),
                };
                let (place, request) = (place(&step.prop("place")), request(&step.prop("request")));
                let asked = QuestionTransport::post(answers, &place, &question, &request).await?;
                return Ok(Js::Str(asked));
            }
            "notice" => {
                let chat_key = string(&step.prop("chatKey"));
                let sent = NoticeTransport::post(answers, &chat_key, &notice(&value)).await?;
                return Ok(sent.map_or(Js::Null, Js::Str));
            }
            other => panic!("no step `{other}`"),
        }
        Ok(Js::Null)
    }
}

#[tokio::test]
async fn answers_and_receipts_are_those_of_node() {
    let script = Js::parse(include_str!("fixtures/teams-answers.json")).unwrap();
    let long = script.prop("long").to_json();
    let steps = list(&script.prop("steps"));
    let directory = tempfile::tempdir().unwrap();
    let data_dir = directory.path();
    let world = Shared::default();
    let mut bridge = Bridge::open(&world, data_dir);
    let mut before = BTreeMap::new();
    assert!(steps.len() > 250);
    for entry in steps {
        let step = Js::parse(&entry.prop("step").to_json().replace("\"$LONG\"", &long)).unwrap();
        let name = step.js_entries()[0].0.clone();
        let answer = bridge.run(&name, &step).await;
        let answer = answer.unwrap_or_else(|error| Js::obj(vec![("failure", Js::Str(error))]));
        let now = records(data_dir);
        let changed = now.iter().filter(|(file, text)| before.get(*file) != Some(*text));
        let saved = changed.map(|(file, text)| (file.clone(), Js::Str(timeless(text))));
        let outcome = Js::obj(vec![
            ("answer", answer),
            ("sent", Js::Arr(std::mem::take(&mut world.world().sent))),
            ("saved", Js::Obj(saved.collect())),
        ]);
        before = now;
        assert_eq!(
            outcome.to_json(),
            entry.prop("outcome").to_json(),
            "{}",
            entry.prop("step").to_json()
        );
    }
}

/// What the queues tell of a task's end answers it, and Teams' refusal is
/// made up for after a second.
#[tokio::test]
async fn a_task_that_ends_is_answered_also_after_a_refusal() {
    let directory = tempfile::tempdir().unwrap();
    let world = Shared::default();
    let set = |change: &str| world.world().set(&Js::parse(change).unwrap());
    set(r#"{"connected":true,"enabled":true,"team":"team","channel":"chan",
        "workspaces":[{"id":"w1","name":"Alpha"}],"sends":[{"fail":"refused"}],
        "tasks":[{"id":"a","repoId":"w1","processId":"queue_a","status":"completed","payload":{}}],
        "chats":[{"id":"queue_a","status":"completed",
            "metadata":{"workspaceId":"w1","queueTaskId":"a"},
            "conversationTurns":[{"role":"user","content":"q"},{"role":"assistant","content":"yes"}]}]}"#);
    let mut bridge = Bridge::open(&world, directory.path());
    let admit = r#"{"admit":{"workspaceId":"w1","teamId":"team","channelId":"chan","messageId":"m",
        "rootId":"m","taskId":"a","processId":"queue_a"}}"#;
    bridge.run("admit", &Js::parse(admit).unwrap()).await.unwrap();
    bridge.answers.receipts().acknowledge_task("a").unwrap();

    let (end, ended) = mpsc::unbounded_channel();
    tokio::spawn(bridge.answers.clone().follow(ended));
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
    let delivered = async {
        while !records(directory.path()).values().any(|text| text.contains("delivered")) {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(20), delivered).await.unwrap();
    let sent = std::mem::take(&mut world.world().sent);
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0], sent[1]);
    assert!(sent[0].to_json().contains("<p>yes</p>"));
}
