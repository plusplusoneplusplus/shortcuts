//! What a chat app is told of the jobs it started, and what is saved of them,
//! against what Node did. coc's `whatsapp-notices-parity.test.ts` ran every
//! step of `fixtures/whatsapp-notices.json` on Node's classes and wrote down
//! what came of it. Teams is made up here, to try threads. Nothing here
//! reaches WhatsApp or Teams.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use async_trait::async_trait;
use coc_native_core::messaging::job_notices::JobResult;
use coc_native_core::messaging::whatsapp_receipts::{Receipt, Receipts};
use coc_native_core::ralph::json::Js;
use coc_native_core::storage_snapshot::layout::repo_data_path;
use coc_native_core::store::task_group_domain::now_iso;
use coc_server::job_notices::{JobChats, JobNotices, Notice, NoticeTransport, Owner};
use coc_server::messaging_channel::{MessagingChannel, SendFailure};
use coc_server::question_relay::{Origin, Place};
use coc_server::task_queues::Ended;
use coc_server::whatsapp_answers::{Chats, WhatsAppAnswers};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;

/// The made-up WhatsApp, Teams and chats.
#[derive(Default)]
struct World {
    now: HashMap<String, Js>,
    sends: VecDeque<Js>,
    count: u32,
    sent: Vec<Js>,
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

impl World {
    fn set(&mut self, change: &Js) {
        for (key, value) in change.js_entries() {
            if key == "sends" {
                self.sends = list(value).into();
            } else {
                self.now.insert(key.clone(), value.clone());
            }
        }
    }

    fn get(&self, key: &str) -> Js {
        self.now.get(key).cloned().unwrap_or_default()
    }
}

#[derive(Clone, Default)]
struct Shared(Arc<Mutex<World>>);

impl Shared {
    fn world(&self) -> MutexGuard<'_, World> {
        self.0.lock().unwrap()
    }

    async fn sent(&self, text: &str, to: Option<&str>) -> Result<String, SendFailure> {
        let planned = {
            let mut world = self.world();
            world.sent.push(Js::Arr(vec![Js::Str(short(text)), to.map_or(Js::Null, Js::str)]));
            world.sends.pop_front()
        };
        let Some(planned) = planned else {
            let mut world = self.world();
            world.count += 1;
            return Ok(format!("S{}", world.count));
        };
        if planned.prop("hang").truthy() {
            std::future::pending::<()>().await;
        }
        match &*string(&planned.prop("fail")) {
            "" => {}
            "not-connected" => return Err(SendFailure::NotConnected),
            other => return Err(SendFailure::Failed(other.into())),
        }
        self.world().set(&planned.prop("then"));
        Ok(string(&planned.prop("id")))
    }
}

#[async_trait]
impl MessagingChannel for Shared {
    async fn react(&self, _message_id: &str) -> Result<(), SendFailure> {
        Ok(())
    }

    fn enabled(&self) -> bool {
        self.world().get("enabled").truthy()
    }

    fn connected(&self) -> bool {
        self.world().get("connected").truthy()
    }

    fn chat_key(&self) -> Option<String> {
        some(&self.world().get("group"))
    }

    async fn send(&self, text: &str, reply_to: Option<&str>) -> Result<String, SendFailure> {
        self.sent(text, reply_to).await
    }
}

#[async_trait]
impl Chats for Shared {
    fn task(&self, id: &str) -> Option<Js> {
        let tasks = list(&self.world().get("tasks"));
        tasks.into_iter().find(|task| string(&task.prop("id")) == id)
    }

    async fn chat(&self, id: &str) -> Result<Option<Js>, String> {
        Ok(self.world().get("chats").get(id).cloned())
    }

    async fn workspaces(&self) -> Result<Vec<Js>, String> {
        Ok(list(&self.world().get("workspaces")))
    }
}

#[async_trait]
impl JobChats for Shared {
    fn is_busy(&self, chat_id: &str) -> bool {
        let is_busy = |task: &Js| {
            string(&task.prop("processId")) == chat_id
                && matches!(&*string(&task.prop("status")), "queued" | "running")
        };
        list(&self.world().get("tasks")).iter().any(is_busy)
    }

    async fn delegations(&self, workspace_id: &str) -> Result<Vec<Js>, String> {
        match self.world().get("delegations") {
            Js::Str(error) => Err(error),
            jobs => Ok(list(&jobs.prop(workspace_id))),
        }
    }
}

struct Teams(Shared);

#[async_trait]
impl NoticeTransport for Teams {
    fn platform(&self) -> &'static str {
        "teams"
    }

    fn connected(&self, chat_key: &str) -> bool {
        self.0.world().get("teams").truthy() && chat_key == "T"
    }

    async fn post(&self, _: &str, notice: &Notice) -> Result<Option<String>, String> {
        let mut lines = vec![notice.line()];
        lines.extend(notice.detail.clone());
        lines.extend(notice.body.clone());
        let sent = self.0.sent(&lines.join("\n"), notice.thread_id.as_deref()).await;
        sent.map(|id| Some(id).filter(|id| !id.is_empty()))
            .map_err(|failure| format!("{failure:?}"))
    }
}

struct Bridge {
    world: Shared,
    data_dir: String,
    answers: WhatsAppAnswers,
    notices: JobNotices,
    /// The rows saved, as they were after the step before.
    before: HashMap<&'static str, Vec<String>>,
}

fn origin(value: &Js) -> Origin {
    let place = Place {
        chat_key: string(&value.prop("chatKey")),
        thread_id: some(&value.prop("threadId")),
    };
    Origin { platform: string(&value.prop("connector")), place }
}

impl Bridge {
    fn open(world: &Shared, data_dir: &str) -> (WhatsAppAnswers, JobNotices) {
        let shared = Arc::new(world.clone());
        let (settled, _) = mpsc::unbounded_channel();
        let receipts = Receipts::open(data_dir).unwrap();
        let answers = WhatsAppAnswers::new(receipts, shared.clone(), shared.clone(), settled);
        let transports: Vec<Arc<dyn NoticeTransport>> =
            vec![Arc::new(answers.clone()), Arc::new(Teams(world.clone()))];
        let notices = JobNotices::new(data_dir, transports, shared);
        (answers, notices)
    }

    fn file(&self, workspace: &str, archived: bool) -> PathBuf {
        let native = if archived { "" } else { "-native" };
        let name = format!("messaging-job-notices{native}.json");
        repo_data_path(&self.data_dir, workspace, &name).into()
    }

    /// The rows that changed, by their place, and how many there are.
    fn changed(&mut self) -> Js {
        let mut files = Vec::new();
        for workspace in ["w1", "w2", "w3", "w4"] {
            let saved = std::fs::read_to_string(self.file(workspace, false)).unwrap_or_default();
            let row = |mut row: Js| {
                row.set("createdAt", Js::str("NOW"));
                short(&row.to_json())
            };
            let rows = list(&Js::parse(&saved).unwrap_or_default());
            let now: Vec<String> = rows.into_iter().map(row).collect();
            let then = self.before.insert(workspace, now.clone()).unwrap_or_default();
            let mut changed = vec![Js::Num(now.len() as f64)];
            for (at, row) in now.iter().enumerate().filter(|(at, row)| then.get(*at) != Some(row)) {
                changed.push(Js::Arr(vec![Js::Num(at as f64), Js::str(row)]));
            }
            if changed.len() > 1 || now.len() != then.len() {
                files.push((workspace, Js::Arr(changed)));
            }
        }
        Js::obj(files)
    }

    async fn run(&mut self, name: &str, step: &Js) -> Js {
        let value = step.prop(name);
        let get = |key: &str| string(&value.prop(key));
        let owner = Owner { workspace_id: get("workspace"), chat_id: get("chat") };
        match name {
            "world" => self.world.world().set(&value),
            "chat" => {
                let mut world = self.world.world();
                let mut chats = match world.get("chats") {
                    Js::Undef => Js::Obj(Vec::new()),
                    chats => chats,
                };
                chats.set(&string(&value.prop("id")), value);
                world.now.insert("chats".into(), chats);
            }
            "restart" => {
                (self.answers, self.notices) = Self::open(&self.world, &self.data_dir);
                self.answers.restore().await.unwrap();
                self.notices.restore().await.unwrap();
            }
            "write" => {
                let file = self.file(&string(&value), step.prop("archived").truthy());
                std::fs::create_dir_all(file.parent().unwrap()).unwrap();
                let rows = step.prop("rows").to_json();
                std::fs::write(file, rows.replace("NOW", &now_iso())).unwrap();
            }
            "add" => {
                let added = self.answers.receipts().add(Receipt(value)).unwrap();
                return Js::Bool(added.is_some());
            }
            "receipt" => {
                let mut receipts = self.answers.receipts();
                let (key, _) = receipts.find(&string(&value)).unwrap();
                for (field, value) in step.prop("set").js_entries() {
                    receipts.change(key, |row| row.set(field, string(value))).unwrap();
                }
            }
            "track" => {
                let task = some(&value.prop("task"));
                let origin = origin(&value.prop("origin"));
                self.notices.track(&owner, &origin, task.as_deref()).unwrap();
            }
            "result" => {
                let before = match value.prop("before") {
                    Js::Num(count) => count as usize,
                    _ => 0,
                };
                let result = JobResult {
                    workspace_id: owner.workspace_id,
                    chat_id: owner.chat_id,
                    origin: origin(&value.prop("origin")).to_js(),
                    receipt_id: get("receipt"),
                    repo: get("repo"),
                    title: get("title"),
                    body: "x".repeat(before) + &get("body"),
                    status: get("status"),
                };
                self.notices.queue_result(&result).unwrap();
            }
            "added" => self.notices.added(&value).await.unwrap(),
            "started" => self.notices.started(&value).await.unwrap(),
            "ended" => {
                let chat_id = some(&value.prop("processId"));
                let ended = Ended {
                    queue: 1,
                    repo_id: get("repoId"),
                    chat_id: chat_id.unwrap_or_else(|| format!("queue_{}", get("id"))),
                    task_id: get("id"),
                    status: get("status"),
                    error: None,
                    started: true,
                    payload: value.prop("payload"),
                };
                self.notices.ended(&ended).unwrap();
            }
            "reconcile" => {
                let platform = some(&value);
                let posted = self.notices.reconcile(platform.as_deref());
                return match tokio::time::timeout(Duration::from_millis(50), posted).await {
                    Ok(Ok(())) => Js::Null,
                    Ok(Err(_)) => Js::str("failed"),
                    Err(_) => Js::str("waits"),
                };
            }
            other => panic!("no step `{other}`"),
        }
        Js::Null
    }
}

#[tokio::test]
async fn jobs_are_told_as_by_node() {
    let script = include_str!("fixtures/whatsapp-notices.json");
    let steps = list(&Js::parse(script).unwrap().prop("steps"));
    let directory = tempfile::tempdir().unwrap();
    let data_dir = directory.path().to_str().unwrap().to_owned();
    let world = Shared::default();
    let (answers, notices) = Bridge::open(&world, &data_dir);
    let before = HashMap::new();
    let mut bridge = Bridge { world: world.clone(), data_dir, answers, notices, before };
    assert!(steps.len() > 300);
    for entry in steps {
        let step = entry.prop("step");
        let name = step.js_entries()[0].0.clone();
        let answer = bridge.run(&name, &step).await;
        // One thread runs everything, so what the step started gets its turns.
        for _ in 0..100 {
            tokio::task::yield_now().await;
        }
        let sent = std::mem::take(&mut world.world().sent);
        let files = bridge.changed();
        let outcome = Js::obj(vec![("answer", answer), ("sent", Js::Arr(sent)), ("files", files)]);
        assert_eq!(outcome.to_json(), entry.prop("outcome").to_json(), "{}", step.to_json());
    }
}
