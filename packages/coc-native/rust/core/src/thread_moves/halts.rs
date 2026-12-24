//! What a move cuts off in the chats of its sandbox: replies being written and
//! commands left running. It is stored before anything is stopped, travels
//! with the parcel, and goes once the chat has been told to go on, on the
//! target or, when the move is given up, on the source. Until then listings
//! show the chat as waiting, not as stopped ([`cut_off`]).
//!
//! Messages that wait for their turn stay in the source's queue, which starts
//! nothing. The parcel takes a copy of them; those that come later are handed
//! over before the source closes ([`Halts::late`]).

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::dreams::now_millis;
use crate::ralph::json::Js;
use crate::shared_runtime::RESIDUAL_PREFIX;
use crate::sqlite::Database;
use crate::store::chat_move::chats_of;
use crate::store::documents::Documents;
use crate::store::process_ops::{
    edit_pending_messages, get_process_head_json, update_process_json, PendingMessageEdit,
};
use crate::store::queue::{open_tasks_of, OpenTask};

const COLLECTION: &str = "thread-moves-halted";
const STARTING: &str = "A chat there is just starting";
const COMPACTING: &str = "A chat there is being compacted";
const WITH_FILES: &str = "A message with files waits for its turn there";

type Done<T> = Result<T, String>;

/// What a chat has to go on with.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Halted {
    pub id: String,
    /// Its reply was cut off.
    #[serde(default)]
    pub reply: bool,
    /// The commands it had left running, as its status line named them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commands: Option<String>,
    /// Messages that are turns of the chat already, but that only the queue of
    /// the source would have run.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub queued: Vec<Value>,
}

/// The halted chats of one move in one workspace.
#[derive(Default, Serialize, Deserialize)]
struct Row {
    chats: Vec<Halted>,
    /// The waiting messages in the last parcel, by id.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    packed: Vec<String>,
}

/// Messages for a chat that its parcel did not have.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Late {
    pub chat: String,
    pub messages: Vec<Value>,
}

/// By the workspace the chats are in.
pub struct Halts(Documents, Database);

fn shown(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn text(value: &Js, key: &str) -> String {
    match value.prop(key) {
        Js::Str(text) => text,
        _ => String::new(),
    }
}

fn to_value(message: &Js) -> Value {
    message.stringify().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
}

fn id_of(message: &Value) -> &str {
    message["id"].as_str().unwrap_or_default()
}

/// A chat as it is now.
struct Chat {
    head: Js,
    tasks: Vec<OpenTask>,
}

impl Chat {
    fn read(database: &Database, id: &str) -> Done<Option<Self>> {
        let head = get_process_head_json(database, id, false).map_err(shown)?;
        let Some(head) = head.as_deref().and_then(Js::parse) else { return Ok(None) };
        Ok(Some(Self { head, tasks: open_tasks_of(database, id).map_err(shown)? }))
    }

    fn compacts(&self) -> bool {
        let compaction = self.head.prop("metadata").prop("compaction");
        text(&compaction, "state") == "running"
    }

    /// Whether a turn runs; a message that got its turn also says so while its
    /// task waits.
    fn runs(&self) -> bool {
        let working = ["running", "cancelling"].contains(&text(&self.head, "status").as_str());
        self.tasks.iter().any(|task| task.running) || (working && self.tasks.is_empty())
    }

    fn commands(&self) -> Option<String> {
        let line = text(&self.head.prop("metadata").prop("liveStatus"), "text");
        line.strip_prefix(RESIDUAL_PREFIX).map(str::to_owned)
    }

    fn pending(&self) -> Vec<Value> {
        match self.head.prop("pendingMessages") {
            Js::Arr(messages) => messages.iter().map(to_value).collect(),
            _ => Vec::new(),
        }
    }

    /// The messages that only waiting tasks have, `None` for a task without one.
    fn queued(&self) -> Option<Vec<Value>> {
        let pending = self.pending();
        let waiting = self.tasks.iter().filter(|task| !task.running);
        let messages = waiting.map(|task| {
            let message = &task.payload["deferredMessage"];
            (!id_of(message).is_empty()).then(|| message.clone())
        });
        let mut messages = messages.collect::<Option<Vec<_>>>()?;
        messages.retain(|message| pending.iter().all(|other| id_of(other) != id_of(message)));
        Some(messages)
    }

    /// All that waits, the message that is a turn already first.
    fn waiting(&self) -> Done<Vec<Value>> {
        let mut waiting = self.queued().ok_or(STARTING)?;
        waiting.extend(self.pending());
        Ok(waiting)
    }
}

fn read_all(database: &Database, workspace: &str) -> Done<Vec<(String, Chat)>> {
    let mut all = Vec::new();
    for id in chats_of(database, workspace).map_err(shown)? {
        all.extend(Chat::read(database, &id)?.map(|chat| (id, chat)));
    }
    Ok(all)
}

/// Why the chats of `workspace` can't be held now, if so: what waits there
/// could not go on elsewhere.
pub fn hinders(database: &Database, workspace: &str) -> Done<Option<&'static str>> {
    for (_, chat) in read_all(database, workspace)? {
        if chat.compacts() {
            return Ok(Some(COMPACTING));
        }
        let Some(mut waiting) = chat.queued() else { return Ok(Some(STARTING)) };
        waiting.extend(chat.pending());
        if waiting.iter().any(has_files) {
            return Ok(Some(WITH_FILES));
        }
    }
    Ok(None)
}

/// Whether a turn or a compaction runs in `workspace`.
pub fn runs(database: &Database, workspace: &str) -> Done<bool> {
    Ok(read_all(database, workspace)?.iter().any(|(_, chat)| chat.runs() || chat.compacts()))
}

/// The chats of `workspace` that a move cut off and that did not go on yet.
pub fn cut_off(database: &Database, workspace: &str) -> Done<HashSet<String>> {
    let mut ids = HashSet::new();
    if workspace.starts_with("sandbox-") {
        for (_, row) in Halts::new(database.clone())?.0.list(workspace).map_err(shown)? {
            let row: Row = serde_json::from_str(&row).map_err(shown)?;
            ids.extend(row.chats.into_iter().map(|chat| chat.id));
        }
    }
    Ok(ids)
}

/// Its files are on the disk of the server that took it.
fn has_files(message: &Value) -> bool {
    message["attachments"].as_array().is_some_and(|files| !files.is_empty())
}

/// `message` without its files, which it says.
fn without_files(mut message: Value) -> Value {
    if has_files(&message) {
        for key in ["attachments", "imageTempDir", "fileAttachmentMeta"] {
            message.as_object_mut().map(|fields| fields.remove(key));
        }
        for key in ["content", "prompt"] {
            if let Some(text) = message[key].as_str() {
                let said = "(The files sent with this message were lost: it came while the thread moved to another computer.)";
                message[key] = format!("{text}\n\n{said}").into();
            }
        }
    }
    message
}

impl Halts {
    pub fn new(database: Database) -> Done<Self> {
        Ok(Self(Documents::new(database.clone(), COLLECTION).map_err(shown)?, database))
    }

    /// Notes what the move `of` cuts off in `workspace` now, besides what it
    /// has already: the chats to stop.
    pub fn note(&self, workspace: &str, of: &str) -> Done<Vec<String>> {
        self.change(workspace, of, |row| {
            let mut stop = Vec::new();
            for (id, chat) in read_all(&self.1, workspace)? {
                let (reply, commands) = (chat.runs(), chat.commands());
                if !reply && commands.is_none() {
                    continue;
                }
                stop.push(id.clone());
                let halted = entry(&mut row.chats, id);
                halted.reply |= reply;
                halted.commands = commands.or(halted.commands.take());
            }
            Ok(stop)
        })
    }

    /// What the chat `id` takes along to the target.
    pub fn pack(&self, workspace: &str, of: &str, id: &str) -> Done<Option<Halted>> {
        let mut known = self.read(workspace, of)?.chats.into_iter();
        let known = known.find(|chat| chat.id == id);
        let chat = Chat::read(&self.1, id)?.ok_or("A chat is gone")?;
        let queued = chat.queued().ok_or(STARTING)?;
        let waits = !queued.is_empty() || !chat.pending().is_empty();
        let halted = known.or_else(|| waits.then(|| Halted { id: id.into(), ..Halted::default() }));
        Ok(halted.map(|halted| Halted { queued, ..halted }))
    }

    /// Notes which messages a parcel has: those waiting when it was begun.
    pub fn packed(&self, workspace: &str, of: &str, messages: Vec<String>) -> Done<()> {
        self.change(workspace, of, |row| {
            row.packed = messages;
            Ok(())
        })
    }

    /// The ids of the messages that wait in `workspace`.
    pub fn waiting(&self, workspace: &str) -> Done<Vec<String>> {
        let mut ids = Vec::new();
        for (_, chat) in read_all(&self.1, workspace)? {
            ids.extend(chat.waiting()?.iter().map(|message| id_of(message).to_owned()));
        }
        Ok(ids)
    }

    /// The messages that wait in `workspace` and were not in the parcel.
    pub fn late(&self, workspace: &str, of: &str) -> Done<Vec<Late>> {
        let packed: HashSet<String> = self.read(workspace, of)?.packed.into_iter().collect();
        let mut late = Vec::new();
        for (chat, now) in read_all(&self.1, workspace)? {
            let mut messages = now.waiting()?;
            messages.retain(|message| !packed.contains(id_of(message)));
            if !messages.is_empty() {
                let messages = messages.into_iter().map(without_files).collect();
                late.push(Late { chat, messages });
            }
        }
        Ok(late)
    }

    /// Ends the chats of `workspace`, and takes the messages that wait out of
    /// them: the other server has them. Answers the chats.
    pub fn end(&self, workspace: &str) -> Done<Vec<String>> {
        let chats = read_all(&self.1, workspace)?;
        for (id, chat) in &chats {
            for message in chat.pending() {
                let gone = PendingMessageEdit::Remove(id_of(&message));
                edit_pending_messages(&self.1, id, gone).map_err(shown)?;
            }
            let status = text(&chat.head, "status");
            if ["queued", "running", "cancelling"].contains(&status.as_str()) {
                let over = r#"{"status":"cancelled"}"#;
                update_process_json(&self.1, id, over, &["status".to_owned()]).map_err(shown)?;
            }
        }
        Ok(chats.into_iter().map(|(id, _)| id).collect())
    }

    /// On the target: what came with the parcel.
    pub fn arrived(&self, workspace: &str, of: &str, chats: Vec<Halted>) -> Done<()> {
        self.change(workspace, of, |row| {
            row.chats = chats;
            Ok(())
        })
    }

    /// The chats that are still to go on.
    pub fn chats(&self, workspace: &str, of: &str) -> Done<Vec<String>> {
        Ok(self.read(workspace, of)?.chats.into_iter().map(|chat| chat.id).collect())
    }

    /// Takes what the chat `id` has to go on with, once.
    pub fn take(&self, workspace: &str, of: &str, id: &str) -> Done<Option<Halted>> {
        self.change(workspace, of, |row| {
            let at = row.chats.iter().position(|chat| chat.id == id);
            Ok(at.map(|at| row.chats.remove(at)))
        })
    }

    pub fn forget(&self, workspace: &str, of: &str) -> Done<()> {
        self.0.delete(workspace, of).map(drop).map_err(shown)
    }

    fn read(&self, workspace: &str, of: &str) -> Done<Row> {
        let row = self.0.get(workspace, of).map_err(shown)?;
        row.map_or(Ok(Row::default()), |row| serde_json::from_str(&row).map_err(shown))
    }

    fn change<T>(
        &self,
        workspace: &str,
        of: &str,
        change: impl FnOnce(&mut Row) -> Done<T>,
    ) -> Done<T> {
        let changed = self.0.transaction_with(|| {
            let mut row = self.read(workspace, of)?;
            let done = change(&mut row)?;
            let row = serde_json::to_string(&row).map_err(shown)?;
            self.0.put(workspace, of, &row, now_millis()).map_err(shown)?;
            Ok(done)
        });
        changed.map_err(shown)?
    }
}

fn entry(chats: &mut Vec<Halted>, id: String) -> &mut Halted {
    let at = chats.iter().position(|chat| chat.id == id).unwrap_or_else(|| {
        chats.push(Halted { id, ..Halted::default() });
        chats.len() - 1
    });
    &mut chats[at]
}

impl Halted {
    /// What the chat's AI is told, when something of it was cut off. `moved`:
    /// it goes on on the other computer.
    pub fn message(&self, moved: bool) -> Option<String> {
        let commands = self.commands.as_deref();
        let commands = commands.map(|names| format!("These commands were stopped: {names}. "));
        if !self.reply && commands.is_none() {
            return None;
        }
        let what = match (moved, self.reply) {
            (true, true) => "Continue where you left off. This thread moved to another computer during your last turn, so it stopped partway. ",
            (true, false) => "This thread moved to another computer. ",
            (false, true) => "Continue where you left off. Your last turn was stopped to move this thread to another computer, but the move was given up and you are still on the same one. ",
            (false, false) => "This thread was to move to another computer, but the move was given up and you are still on the same one. ",
        };
        let then = match self.reply {
            true => "Check the current state of files and commands before repeating work. If you were waiting for an answer from the user, ask again.",
            false => "Start them again if you still need them.",
        };
        Some(format!("{what}{}{then}", commands.unwrap_or_default()))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::sqlite::Row;
    use crate::store::process_ops::insert_process_json;
    use crate::store::queue::upsert_queue_task;

    const PLACE: &str = "sandbox-a";

    fn database() -> Database {
        let database = Database::open(":memory:", false).unwrap();
        crate::store::schema::initialize(&database).unwrap();
        database
    }

    fn chat(database: &Database, id: &str, status: &str, metadata: Value, pending: Value) {
        let mut chat = json!({
            "id": id, "type": "chat", "status": status, "promptPreview": "",
            "startTime": "2026-01-01T00:00:00.000Z", "metadata": metadata,
            "pendingMessages": pending,
        });
        chat["metadata"]["workspaceId"] = PLACE.into();
        insert_process_json(database, &chat.to_string(), "[]").unwrap();
    }

    fn task(database: &Database, id: &str, chat: &str, status: &str, message: Value) {
        let payload = json!({ "processId": chat, "deferredMessage": message }).to_string();
        let fields = [
            ("id", id),
            ("repo_id", PLACE),
            ("status", status),
            ("type", "chat"),
            ("priority", "normal"),
            ("process_id", chat),
            ("payload", &payload),
            ("config", "{}"),
            ("created_at", id),
        ];
        let row: Row = fields
            .map(|(key, value)| (key.to_owned(), crate::sqlite::Value::Text(value.into())))
            .into();
        upsert_queue_task(database, &row).unwrap();
    }

    fn message(id: &str) -> Value {
        json!({ "id": id, "content": id })
    }

    fn pending_of(database: &Database, id: &str) -> Vec<Value> {
        Chat::read(database, id).unwrap().unwrap().pending()
    }

    #[test]
    fn a_working_chat_is_noted_once_and_goes_on_once() {
        let database = database();
        let halts = Halts::new(database.clone()).unwrap();
        let line = format!("{RESIDUAL_PREFIX}npm run dev");
        chat(&database, "works", "running", json!({}), json!([]));
        chat(&database, "left", "completed", json!({ "liveStatus": { "text": line } }), json!([]));
        chat(&database, "idle", "completed", json!({}), json!([]));
        assert!(runs(&database, PLACE).unwrap());

        let mut stop = halts.note(PLACE, "m").unwrap();
        stop.sort();
        assert_eq!(stop, ["left", "works"]);
        let ids = cut_off(&database, PLACE).unwrap();
        assert!(ids.contains("works") && ids.contains("left") && !ids.contains("idle"));
        assert!(cut_off(&database, "sandbox-b").unwrap().is_empty());

        // Once stopped, a second look finds nothing new and forgets nothing.
        update_process_json(&database, "works", r#"{"status":"failed"}"#, &["status".into()])
            .unwrap();
        assert!(!halts.note(PLACE, "m").unwrap().contains(&"works".to_owned()));
        let packed = halts.pack(PLACE, "m", "works").unwrap().unwrap();
        assert!(packed.reply);
        assert_eq!(halts.pack(PLACE, "m", "idle").unwrap(), None);
        assert!(halts.take(PLACE, "m", "works").unwrap().unwrap().reply);
        assert_eq!(halts.take(PLACE, "m", "works").unwrap(), None);
        let left = halts.take(PLACE, "m", "left").unwrap().unwrap();
        assert_eq!(left.commands.as_deref(), Some("npm run dev"));
        assert!(cut_off(&database, PLACE).unwrap().is_empty());
    }

    #[test]
    fn only_messages_the_parcel_did_not_have_are_late() {
        let database = database();
        let halts = Halts::new(database.clone()).unwrap();
        chat(&database, "c", "queued", json!({}), json!([message("b")]));
        // "a" is a turn already; "b" waits in the chat and in the queue.
        task(&database, "1", "c", "queued", message("a"));
        task(&database, "2", "c", "queued", message("b"));
        let packed = halts.pack(PLACE, "m", "c").unwrap().unwrap();
        assert_eq!((packed.reply, packed.queued), (false, vec![message("a")]));
        let waiting = halts.waiting(PLACE).unwrap();
        assert_eq!(waiting, ["a", "b"]);
        halts.packed(PLACE, "m", waiting).unwrap();
        assert!(halts.late(PLACE, "m").unwrap().is_empty());

        let mut late = message("late");
        late["attachments"] = json!([{ "path": "/tmp/x" }]);
        let late = late.to_string();
        edit_pending_messages(&database, "c", PendingMessageEdit::Append(&late)).unwrap();
        let given = halts.late(PLACE, "m").unwrap();
        assert_eq!(given.len(), 1);
        assert_eq!(id_of(&given[0].messages[0]), "late");
        // Its files stay behind, and it says so.
        assert!(given[0].messages[0].get("attachments").is_none());
        assert!(given[0].messages[0]["content"].as_str().unwrap().contains("were lost"));

        assert_eq!(halts.end(PLACE).unwrap(), ["c"]);
        assert!(pending_of(&database, "c").is_empty());
        let head = Chat::read(&database, "c").unwrap().unwrap().head;
        assert_eq!(text(&head, "status"), "cancelled");
    }

    #[test]
    fn a_chat_that_could_not_go_on_elsewhere_hinders() {
        let hinder = |metadata: Value, pending: Value, queued: Option<Value>| {
            let database = database();
            chat(&database, "c", "queued", metadata, pending);
            queued.into_iter().for_each(|queued| task(&database, "1", "c", "queued", queued));
            hinders(&database, PLACE).unwrap()
        };
        let files = json!({ "id": "a", "content": "a", "attachments": [{}] });
        assert_eq!(hinder(json!({}), json!([message("a")]), Some(message("b"))), None);
        assert_eq!(hinder(json!({}), json!([]), Some(Value::Null)), Some(STARTING));
        assert_eq!(hinder(json!({}), json!([files]), None), Some(WITH_FILES));
        assert_eq!(hinder(json!({}), json!([]), Some(files)), Some(WITH_FILES));
        let compacting = json!({ "compaction": { "state": "running" } });
        assert_eq!(hinder(compacting, json!([]), None), Some(COMPACTING));
    }

    #[test]
    fn the_ai_is_told_what_was_cut_off_and_where_it_is() {
        let halted = |reply, commands: Option<&str>| Halted {
            reply,
            commands: commands.map(str::to_owned),
            ..Halted::default()
        };
        assert_eq!(halted(false, None).message(true), None);
        let moved = halted(true, Some("npm run dev")).message(true).unwrap();
        assert!(moved.contains("another computer") && moved.contains("npm run dev"), "{moved}");
        let stayed = halted(true, None).message(false).unwrap();
        assert!(stayed.contains("still on the same one"), "{stayed}");
        assert!(!halted(false, Some("x")).message(true).unwrap().contains("Continue where"));
    }
}
