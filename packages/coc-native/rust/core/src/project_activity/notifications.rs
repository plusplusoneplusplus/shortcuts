//! When a chat of a project should notify the user, by the project's switches
//! (group.json `notifications`):
//!
//! - `needsInput` (default on): the chat starts waiting for the user, a turn
//!   fails, or a thread comes back from a reminder.
//! - `projectChat` (default on): the project chat finishes a turn.
//! - `threads` (default off): any other chat of the project finishes a turn.

use std::collections::{BTreeMap, HashMap};

use super::{first_text, text};
use crate::devtunnel::js::{utf16_len, utf16_prefix};
use crate::forge_utils::js_trim;
use crate::ralph::json::Js;

/// Remembered chats; the oldest are forgotten past this.
const MAX_TRACKED: usize = 5000;
const BODY_MAX: usize = 160;

/// The last state seen of each chat.
struct Seen<T> {
    states: HashMap<String, (u64, T)>,
    /// When each chat was last seen, oldest first.
    order: BTreeMap<u64, String>,
    tick: u64,
}

impl<T> Default for Seen<T> {
    fn default() -> Self {
        Self { states: HashMap::new(), order: BTreeMap::new(), tick: 0 }
    }
}

impl<T> Seen<T> {
    /// Remembers `state` and answers the one before it.
    fn replace(&mut self, key: String, state: T) -> Option<T> {
        self.tick += 1;
        self.order.insert(self.tick, key.clone());
        let before = self.states.insert(key, (self.tick, state));
        if let Some((tick, _)) = &before {
            self.order.remove(tick);
        }
        if self.states.len() > MAX_TRACKED {
            if let Some((_, oldest)) = self.order.pop_first() {
                self.states.remove(&oldest);
            }
        }
        before.map(|(_, state)| state)
    }
}

struct Chat {
    status: String,
    asks: f64,
    decisions: Vec<String>,
}

struct RemoteChat {
    status: String,
    end_time: String,
    asks: f64,
    decisions: f64,
}

/// What each chat looked like last, to tell what changed. A chat seen for the
/// first time (after a restart) only sets the baseline.
#[derive(Default)]
pub struct Notifier {
    chats: Seen<Chat>,
    remote: Seen<RemoteChat>,
}

/// What changed in a local chat.
#[derive(Clone, Debug, PartialEq)]
pub enum Change {
    Ask,
    /// The decision card with this id opened.
    Decision(String),
    Failed,
    Finished,
}

/// What changed in a remote thread's chat.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum RemoteChange {
    Ask,
    Decision,
    Failed,
    Finished,
}

impl Change {
    pub fn name(&self) -> &'static str {
        match self {
            Change::Ask => "ask",
            Change::Decision(_) => "decision",
            Change::Failed => "failed",
            Change::Finished => "finished",
        }
    }

    /// The decision card that opened.
    pub fn decision(self) -> Option<String> {
        match self {
            Change::Decision(id) => Some(id),
            _ => None,
        }
    }
}

impl RemoteChange {
    pub fn name(self) -> &'static str {
        match self {
            RemoteChange::Ask => "ask",
            RemoteChange::Decision => "decision",
            RemoteChange::Failed => "failed",
            RemoteChange::Finished => "finished",
        }
    }
}

impl Notifier {
    pub fn changed(
        &mut self,
        id: String,
        status: String,
        asks: f64,
        decisions: Vec<String>,
    ) -> Option<Change> {
        let after = Chat { status: status.clone(), asks, decisions: decisions.clone() };
        let before = self.chats.replace(id, after)?;
        if asks > before.asks {
            return Some(Change::Ask);
        }
        if let Some(new) = decisions.into_iter().find(|id| !before.decisions.contains(id)) {
            return Some(Change::Decision(new));
        }
        match (before.status.as_str(), status.as_str()) {
            ("running", "failed") => Some(Change::Failed),
            ("running", "completed") => Some(Change::Finished),
            _ => None,
        }
    }

    pub fn remote_changed(
        &mut self,
        key: String,
        status: String,
        end_time: String,
        asks: f64,
        decisions: f64,
    ) -> Option<RemoteChange> {
        let ended = |status: &str| matches!(status, "completed" | "failed" | "cancelled");
        let after =
            RemoteChat { status: status.clone(), end_time: end_time.clone(), asks, decisions };
        let before = self.remote.replace(key, after)?;
        let finished = ended(&status) && (!ended(&before.status) || end_time != before.end_time);
        if asks > before.asks {
            Some(RemoteChange::Ask)
        } else if decisions > before.decisions {
            Some(RemoteChange::Decision)
        } else if finished && status == "failed" {
            Some(RemoteChange::Failed)
        } else if finished && status == "completed" {
            Some(RemoteChange::Finished)
        } else {
            None
        }
    }
}

/// The project's switches with the defaults filled in.
pub(super) fn switches(set: &Js) -> Js {
    let mut out = Js::obj(vec![
        ("needsInput", Js::Bool(true)),
        ("projectChat", Js::Bool(true)),
        ("threads", Js::Bool(false)),
    ]);
    for (key, value) in set.spread_entries() {
        out.set(&key, value);
    }
    out
}

fn is_on(project: &Js, switch: &str) -> bool {
    switches(&project.prop("notifications")).prop(switch).truthy()
}

/// The first line with text, cut to a notification's length.
fn one_line(value: &str) -> String {
    let line = value.split('\n').map(js_trim).find(|line| !line.is_empty()).unwrap_or("");
    if utf16_len(line) > BODY_MAX {
        format!("{}…", utf16_prefix(line, BODY_MAX - 1))
    } else {
        line.to_owned()
    }
}

fn line_or(value: &str, fallback: &str) -> Js {
    let line = one_line(value);
    Js::Str(if line.is_empty() { fallback.to_owned() } else { line })
}

fn chat_event(op: &Js, kind: &str, body: Js) -> Js {
    let (chat, project) = (op.prop("chat"), op.prop("project"));
    let is_project_chat = chat.prop("workspaceId") == project.prop("id")
        && project.prop("orchestratorProcessId") == chat.prop("id");
    Js::obj(vec![
        ("projectId", project.prop("id")),
        ("projectName", project.prop("name")),
        ("chatId", chat.prop("id")),
        ("kind", Js::str(kind)),
        ("title", line_or(&first_text(&chat, &["customTitle", "title", "promptPreview"]), "Chat")),
        ("body", body),
        ("projectChat", Js::Bool(is_project_chat)),
    ])
}

/// `{ change, text?, question?, notAuthorized?, chat, project }`: the event a
/// change makes, or `undefined` when the project's switches hold it back.
/// `text` is the chat's error or result, `question` what it asks.
pub(super) fn event(op: &Js) -> Js {
    let project = op.prop("project");
    let change = text(op, "change");
    if change == "finished" {
        let chat_id = op.prop("chat").prop("id");
        let is_project_chat = project.prop("orchestratorProcessId") == chat_id;
        let (switch, kind) =
            if is_project_chat { ("projectChat", "project_chat") } else { ("threads", "thread") };
        if !is_on(&project, switch) {
            return Js::Undef;
        }
        return chat_event(op, kind, line_or(&text(op, "text"), "Finished"));
    }
    if !is_on(&project, "needsInput") {
        return Js::Undef;
    }
    let question = text(op, "question");
    let body = match change.as_str() {
        "ask" => line_or(&question, "Waiting for your answer"),
        "decision" if op.prop("notAuthorized").truthy() => Js::Str(one_line(&question)),
        "decision" => Js::Str(format!("Decision: {}", one_line(&question))),
        _ => line_or(&text(op, "text"), "The turn failed"),
    };
    chat_event(op, "needs_input", body)
}

/// `{ chat, project }`: the event for a thread back from being set aside.
pub(super) fn reminder_event(op: &Js) -> Js {
    if !is_on(&op.prop("project"), "needsInput") {
        return Js::Undef;
    }
    chat_event(op, "needs_input", Js::str("Reminder: back from being set aside"))
}

/// `{ change, chat, project }`: the event for a thread on another server.
pub(super) fn remote_event(op: &Js) -> Js {
    let (chat, project) = (op.prop("chat"), op.prop("project"));
    let change = text(op, "change");
    let (switch, kind) =
        if change == "finished" { ("threads", "thread") } else { ("needsInput", "needs_input") };
    if !is_on(&project, switch) {
        return Js::Undef;
    }
    let body = match change.as_str() {
        "ask" => Js::str("Waiting for your answer"),
        "decision" => Js::str("A decision card is waiting for you"),
        "failed" => Js::str("The turn failed"),
        _ => line_or(&text(&chat, "lastReplyPreview"), "Finished"),
    };
    let link = format!("sandbox:{}", text(&chat, "linkId"));
    let chat_id = text(&chat, "chatId");
    let thread = if chat.prop("linkChat").truthy() { link } else { format!("{link}:{chat_id}") };
    Js::obj(vec![
        ("projectId", project.prop("id")),
        ("projectName", project.prop("name")),
        ("chatId", Js::Str(chat_id)),
        ("kind", Js::str(kind)),
        ("title", line_or(&text(&chat, "title"), "Thread")),
        ("body", body),
        ("projectChat", Js::Bool(false)),
        ("threadId", Js::Str(thread)),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forgets_the_chats_seen_longest_ago() {
        let mut seen: Seen<usize> = Seen::default();
        for i in 0..MAX_TRACKED {
            assert_eq!(seen.replace(format!("c{i}"), i), None);
        }
        assert_eq!(seen.replace("c0".into(), 1), Some(0));
        assert_eq!(seen.replace("new".into(), 2), None);
        assert_eq!(seen.replace("c0".into(), 3), Some(1), "seen again, so kept");
        assert_eq!(seen.replace("c1".into(), 4), None, "the oldest was forgotten");
        assert_eq!((seen.states.len(), seen.order.len()), (MAX_TRACKED, MAX_TRACKED));
    }
}
