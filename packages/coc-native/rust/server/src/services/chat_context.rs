//! What `chat_reads` asks Node about the chats it reads (`chat-context`, coc's
//! `server/rpc/chat-context.ts`), answered here for a server without Node:
//! commands that still run, pull requests, where a chat runs, its folder, its
//! place in the queue, its checkouts and its pad.
//!
//! The streaming reply (`live`) is not part of it: without Node this process
//! writes every turn, and `chat_reads` takes the reply from there.

use base64::prelude::{Engine, BASE64_STANDARD};
use coc_api::v1::{
    BackgroundCommand, Chat, ChatPad, ChatPadRow, ListChatsResponse, PullRequestState, QueueTask, RunLocation,
    RunLocationKind, SandboxState,
};
use coc_api::Message;
use coc_base::logging::hostname;
use coc_native_core::forge_queue::to_task_id;
use coc_native_core::ralph::json::Js;
use coc_native_core::repo_groups::values::is_group_id;
use coc_native_core::sqlite::Database;
use coc_native_core::store::chat_layout::ChatLayout;
use coc_native_core::store::chat_pads::{ChatPads, PadError};
use serde::Deserialize;
use serde_json::{json, Value};

use super::chat_list::refused;
use super::chat_pull_requests::ChatPullRequests;
use super::chat_queue::add_bots;
use super::chat_reads::{Asked, Parts};
use super::opened_pull_requests::reason;
use super::project_service::{items, text, with_database, Known};
use super::queue_rows::{queue_task, Row};
use super::sandbox_messages::{state, time};
use super::sandbox_reads::sandbox_record;
use super::server_info::server_name;
use super::failed;
use crate::chat_database::ChatDatabase;
use crate::chat_messages::Read;
use crate::chats::GLOBAL_WORKSPACE;
use crate::live_config::LiveConfig;
use crate::messaging_admission::BOT_MANAGED;
use crate::running_work::RunningWork;
use crate::stores::Stores;
use crate::task_queues::TaskQueues;

const SANDBOX_PREFIX: &str = "sandbox-";

#[derive(Clone)]
pub struct ChatContext {
    chats: ChatDatabase,
    settings: Option<LiveConfig>,
    queues: Option<TaskQueues>,
    running: Option<RunningWork>,
    pull_requests: ChatPullRequests,
}

#[derive(Deserialize)]
struct Question {
    chats: Vec<Asked>,
    parts: Parts,
}

/// The settings a chat's parts depend on.
struct Settings {
    machine: String,
    shows_bot: bool,
    has_pads: bool,
}

impl ChatContext {
    /// `None` without the chat database.
    pub fn new(stores: &Stores) -> Option<Self> {
        let chats = stores.chats.clone()?;
        Some(Self {
            pull_requests: ChatPullRequests::new(chats.clone()),
            chats,
            settings: stores.settings.clone(),
            queues: stores.queue.clone(),
            running: stores.running_work.clone(),
        })
    }

    pub async fn answer(&self, body: &Value) -> Result<Value, String> {
        let Question { chats, parts } =
            Question::deserialize(body).map_err(|error| error.to_string())?;
        let settings = self.settings()?;
        let (shows_bot, last_output) =
            (settings.shows_bot, self.chats.live_turns().last_output_times());
        let running = self.running.as_ref().map(RunningWork::chats).unwrap_or_default();
        let mut filled = Vec::new();
        if !chats.is_empty() {
            self.pull_requests.refresh();
            let context = self.clone();
            let fill = move |database: &Database, data_dir: std::path::PathBuf| {
                let data_dir = data_dir.to_string_lossy().into_owned();
                let fill = |asked: &Asked| {
                    context.chat(database, &data_dir, &settings, asked, parts)
                };
                chats.iter().map(fill).collect::<Read<Vec<Chat>>>()
            };
            filled = with_database(&self.chats, fill).await.map_err(reason)?;
        }
        let filled = ListChatsResponse { chats: filled, ..Default::default() };
        Ok(json!({
            "chats": BASE64_STANDARD.encode(filled.encode_to_vec()),
            "running": running,
            "lastOutput": last_output,
            "botControl": shows_bot,
        }))
    }

    /// Of each chat in `ids`, the pull requests it opened as a project's usage
    /// counts them (`pullRequests` of coc's `project-usage.ts`).
    pub async fn pull_request_states(&self, ids: impl Iterator<Item = &str>) -> Value {
        self.pull_requests.refresh_for_sums().await;
        let states = ids.map(|id| {
            let opened = self.pull_requests.of(id).into_iter().map(|opened| {
                let lines = opened.diff_stats.unwrap_or_default();
                json!({
                    "merged": opened.state() == PullRequestState::Merged,
                    "additions": lines.additions,
                    "deletions": lines.deletions,
                })
            });
            (id.to_owned(), opened.collect())
        });
        Value::Object(states.collect())
    }

    fn settings(&self) -> Result<Settings, String> {
        let live = self.settings.as_ref().and_then(LiveConfig::snapshot);
        let config = live.ok_or("the settings are not open")?.config;
        let on = |name: &str| config.prop("features").prop(name) == Js::Bool(true);
        Ok(Settings {
            machine: server_name(&config, &hostname()),
            shows_bot: on(BOT_MANAGED),
            has_pads: on("chatPad"),
        })
    }

    /// The asked parts of one chat, and nothing else of it.
    fn chat(
        &self,
        database: &Database,
        data_dir: &str,
        settings: &Settings,
        Asked { id, workspace_id }: &Asked,
        parts: Parts,
    ) -> Read<Chat> {
        let sandbox = sandbox_of(database, workspace_id);
        let running = self.running.as_ref().map(|running| running.of_chat(id)).unwrap_or_default();
        let command = |(id, description, pid): (String, Option<String>, u32)| BackgroundCommand {
            id,
            description: description.unwrap_or_default(),
            pid: pid as i32,
        };
        let mut chat = Chat {
            id: id.clone(),
            pull_requests: self.pull_requests.of(id),
            run_location: Some(run_location(&settings.machine, sandbox.as_ref())),
            background_commands: running.into_iter().map(command).collect(),
            ..Default::default()
        };
        if parts == Parts::Row {
            return Ok(chat);
        }
        let folder = ChatLayout::new(database.clone())
            .and_then(|layout| layout.folder_of(workspace_id, id))
            .map_err(refused)?;
        chat.folder_id = folder.unwrap_or_default();
        if parts == Parts::Whole {
            chat.queue = self.place(database, id, settings.shows_bot)?;
            chat.work_repo_ids = match &sandbox {
                Some((_, record)) => checkouts(workspace_id, record),
                None => repo(database, data_dir, workspace_id)?,
            };
            if settings.has_pads && !workspace_id.is_empty() {
                chat.pad = Some(pad(database, data_dir, workspace_id, id)?);
            }
        }
        Ok(chat)
    }

    /// The chat's task and its place, while a queue has it.
    fn place(&self, database: &Database, chat: &str, shows_bot: bool) -> Read<Option<QueueTask>> {
        let (Some(queues), Some(task)) = (&self.queues, to_task_id(chat)) else { return Ok(None) };
        let found = queues.read(None, |queue| {
            let row = Row::of(queue.tasks.task(&task)?);
            let place = queue.tasks.items().position(|item| text(item, "id") == task);
            Some((row, place.map_or(-1, |place| i32::try_from(place).unwrap_or(i32::MAX))))
        });
        let Some((mut row, place)) = found.into_iter().flatten().next() else { return Ok(None) };
        if shows_bot {
            add_bots(database, std::slice::from_mut(&mut row))?;
        }
        Ok(Some(queue_task(&row.row, place)))
    }
}

/// The id and record of the sandbox whose workspace this is; `Undef` when the
/// record is gone. One that can't be read must not hide the other chats.
fn sandbox_of(database: &Database, workspace: &str) -> Option<(String, Js)> {
    let id = workspace.strip_prefix(SANDBOX_PREFIX)?;
    let record = sandbox_record(database, id).unwrap_or_else(|error| {
        eprintln!("[coc-server] reading the sandbox of a chat failed: {error}");
        Js::Undef
    });
    Some((id.to_owned(), record))
}

fn run_location(machine: &str, sandbox: Option<&(String, Js)>) -> RunLocation {
    let machine = machine.to_owned();
    let Some((id, record)) = sandbox else {
        return RunLocation { kind: RunLocationKind::Server as i32, machine, ..Default::default() };
    };
    let gone = record.is_nullish();
    RunLocation {
        kind: RunLocationKind::ServerSandbox as i32,
        machine,
        sandbox_id: if gone { id.clone() } else { text(record, "id") },
        branch: text(record, "branch"),
        sandbox_state: if gone {
            SandboxState::Removed as i32
        } else {
            state(&record.prop("status"))
        },
        ..Default::default()
    }
}

/// The repo ids of a sandbox's checkouts that its chats may change.
fn checkouts(workspace: &str, record: &Js) -> Vec<String> {
    let repos = record.prop("repos");
    let writable = items(&repos).iter().filter(|repo| !repo.prop("readOnly").truthy());
    writable.map(|repo| format!("{workspace}/{}", text(repo, "name"))).collect()
}

/// The repo a chat of a repo works in.
fn repo(database: &Database, data_dir: &str, workspace: &str) -> Read<Vec<String>> {
    if workspace.is_empty() || workspace == GLOBAL_WORKSPACE || is_group_id(workspace) {
        return Ok(Vec::new());
    }
    let known = Known::read(database, data_dir.into())?;
    Ok(known.get(workspace).map(|_| workspace.to_owned()).into_iter().collect())
}

fn pad(database: &Database, data_dir: &str, workspace: &str, chat: &str) -> Read<ChatPad> {
    let pads = ChatPads::new(database.clone(), data_dir).map_err(PadError::from);
    let pad = pads.and_then(|pads| pads.get(workspace, chat)).map_err(|error| {
        let error = match error {
            PadError::Invalid(message) => message,
            PadError::Database(error) => error.to_string(),
        };
        failed("reading the chat's pad", error)
    })?;
    let row = |row: &Js| ChatPadRow {
        id: text(row, "id"),
        key: text(row, "key"),
        value: text(row, "value"),
        updated_at: time(&row.prop("updatedAt")),
        updated_by: text(row, "updatedBy"),
    };
    Ok(ChatPad {
        rows: items(&pad.prop("rows")).iter().map(row).collect(),
        note: text(&pad, "note"),
        revision: pad.prop("revision").to_number() as i64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::task_queues::tests::Node;

    /// The rest is compared with Node's answers in coc's
    /// `test/conformance/rust-front-chat-context.conformance.test.ts`.
    #[tokio::test]
    async fn a_waiting_chat_has_its_place_in_the_queue() {
        let mut node = Node::new();
        node.send("pause", json!([]));
        for id in ["a", "b"] {
            let payload = json!({ "kind": "chat", "mode": "ask", "prompt": "hi" });
            let task = json!({ "id": id, "type": "chat", "priority": "normal", "repoId": "repo",
                "payload": payload, "config": {}, "displayName": id });
            node.send("enqueue", json!([task]));
        }
        let config = tempfile::tempdir().unwrap();
        let live = LiveConfig::default();
        live.open(config.path().join("config.yaml").to_str().unwrap(), None).unwrap();
        let mut stores = Stores {
            chats: Some(node.chats().clone()),
            queue: Some(node.queues.clone()),
            ..Stores::default()
        };
        let asked = json!([
            { "id": "queue_b", "workspaceId": "repo" }, { "id": "queue_c", "workspaceId": "repo" },
        ]);
        let ask = |parts: &str| json!({ "chats": asked, "parts": parts });
        let closed = ChatContext::new(&stores).unwrap().answer(&ask("whole")).await;
        assert_eq!(closed, Err("the settings are not open".to_owned()));

        stores.settings = Some(live);
        let context = ChatContext::new(&stores).unwrap();
        let read = |answer: Value| {
            let bytes = BASE64_STANDARD.decode(answer["chats"].as_str().unwrap()).unwrap();
            ListChatsResponse::decode(bytes.as_slice()).unwrap().chats
        };
        let chats = read(context.answer(&ask("whole")).await.unwrap());
        let place = chats[0].queue.as_ref().unwrap();
        assert_eq!((place.position, place.status.as_str()), (1, "queued"));
        assert_eq!((chats[1].id.as_str(), &chats[1].queue), ("queue_c", &None));
        assert_eq!(read(context.answer(&ask("row")).await.unwrap())[0].queue, None);
        assert!(context.answer(&json!({ "chats": [{ "id": 1 }] })).await.is_err());
    }
}
