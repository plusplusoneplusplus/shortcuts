//! A message that waits in its chat (`pendingMessages`), and the task that
//! gives it a turn: coc's `processes/queued-pending-message.ts`, which Node
//! still uses for its own messages: change both.
//!
//! The task has the message's own id in its id, and the turn the message's
//! receipt, so neither is made twice for one message.

use super::chat_rules::active_session;
use super::relay_sender::resume_unavailable;
use crate::devtunnel::js::utf16_prefix;
use crate::executors::chat_mode::prepend_directive;
use crate::forge_utils::js_trim;
use crate::queue_ops::create::chat_mode;
use crate::queue_ops::message::mode_notice;
use crate::ralph::json::Js;

/// How much of a message names its task (coc's `slice(0, 60)`).
const NAME_LENGTH: usize = 60;
/// And of a message that is the chat's next turn, before its dots.
const NEXT_NAME_LENGTH: usize = 57;

/// A message of the server's own.
#[derive(Clone, Debug, PartialEq)]
pub struct Note<'a> {
    /// The same whenever the same message is sent again.
    pub receipt: &'a str,
    pub text: &'a str,
    /// The chat's own model when `None`.
    pub model: Option<&'a str>,
    /// What sent it (`turnSource`): `{source: "cron", cronId}`, or
    /// `{source: "chat", chatId, …}`; `Undef` when the text says it.
    pub source: Js,
    pub kind: Kind,
}

/// What a message of the server's own is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// The chat set a timer for it.
    Timer,
    /// Another chat's answer or result. It never wakes a chat that was stopped.
    Reply,
    /// A pull request fix: it runs in autopilot, soon, but waits for the
    /// queue's barriers, and never wakes a chat that was stopped.
    Fix,
    /// What an agent said to the chat with `send_message`. The chat's own mode
    /// and effort when `None`.
    Chat { mode: Option<&'static str>, effort: Option<&'static str> },
    /// What a project on another server said to the project's chat. A chat that
    /// was stopped goes on with its own session.
    Peer,
    /// What a canvas extension of the chat said to it. It never wakes a chat
    /// that was stopped.
    Canvas,
}

impl Kind {
    pub fn wakes_stopped(self) -> bool {
        matches!(self, Self::Timer | Self::Chat { .. } | Self::Peer)
    }
}

/// The provider session that continues `chat`.
pub fn session(chat: &Js) -> Js {
    active_session(&Js::obj(vec![
        ("stored", chat.prop("activeProviderSession")),
        ("provider", chat.prop("metadata").prop("provider")),
        ("sessionId", chat.prop("sdkSessionId")),
    ]))
}

/// Why `chat` can't take a message of another server, as coc's
/// `deliverRemoteFollowUpOnce` says it.
pub fn peer_refusal(chat: &Js) -> Option<&'static str> {
    let stopped = chat.prop("status") == Js::str("cancelled");
    let refused = chat.prop("type") != Js::str("chat")
        || chat.prop("archived").truthy()
        || chat_mode(&chat.prop("metadata").prop("mode")) == Some("ralph")
        || resume_unavailable(chat).is_some()
        || (stopped && !session(chat).prop("sessionId").truthy());
    refused.then_some("Remote follow-up target is unavailable or changed")
}

/// `note` as it waits in `chat`: it runs with the chat's provider, in its mode.
/// Only [`Kind::Peer`] needs the chat's turns, for what it shows of the mode.
pub fn waiting(chat: &Js, note: &Note, now: &str) -> Js {
    let metadata = chat.prop("metadata");
    let session = session(chat);
    let fix = note.kind == Kind::Fix;
    let mode = match note.kind {
        Kind::Fix => "autopilot",
        Kind::Chat { mode: Some(mode), .. } => mode,
        _ => chat_mode(&metadata.prop("mode")).unwrap_or("ask"),
    };
    let mut message = Js::obj(vec![
        ("id", Js::str(note.receipt)),
        ("relayRequestId", Js::str(note.receipt)),
        ("content", Js::str(note.text)),
        ("createdAt", Js::str(now)),
        ("mode", Js::str(mode)),
        ("provider", session.prop("provider")),
    ]);
    if note.source != Js::Undef {
        let from_chat = matches!(note.kind, Kind::Chat { .. });
        message.set(if from_chat { "relayFrom" } else { "context" }, note.source.clone());
    }
    if let Kind::Chat { effort: Some(effort), .. } = note.kind {
        message.set("reasoningEffort", Js::str(effort));
    }
    if let Some(model) = note.model {
        message.set("model", Js::str(model));
    }
    if note.kind == Kind::Peer {
        let notice = mode_notice(chat, mode, mode);
        message.set("displayContent", Js::Str(prepend_directive(note.text, notice.as_deref())));
        if chat.prop("status") == Js::str("cancelled") {
            message.set("resumeSessionId", session.prop("sessionId"));
        }
    }
    if fix {
        message.set("queuePriority", Js::str("high"));
    }
    if fix || note.kind == Kind::Peer {
        message.set("respectQueueBarriers", Js::Bool(true));
    }
    message
}

/// Name in `message` the files that `queue_ops::create::save_attachments` saved
/// for it.
pub fn add_files(message: &mut Js, files: &Js) {
    for key in ["attachments", "images", "imageTempDir", "fileAttachmentMeta"] {
        let value = files.prop(key);
        if value.truthy() {
            message.set(key, value);
        }
    }
}

/// A message a person sends, as it waits in its chat until its turn: `input` is
/// what `queue_ops::message` makes of it.
///
/// `at_once`: no turn runs before it, so its task has the text of its files
/// too. A message that waits longer only names them, as in Node.
pub fn sent(input: &Js, id: &str, now: &str, at_once: bool) -> Js {
    let with_files = Some(input.prop("contentWithContext")).filter(Js::truthy);
    let is_demo = input.prop("browserDemo").truthy();
    let content = with_files.clone().filter(|_| is_demo).unwrap_or_else(|| input.prop("content"));
    let mut message = Js::obj(vec![("id", Js::str(id))]);
    let mut set = |key: &str, value: Js| {
        if value.truthy() {
            message.set(key, value);
        }
    };
    set("resumeSessionId", input.prop("resumeSessionId"));
    set("content", content);
    set("prompt", with_files.filter(|_| at_once && !is_demo).unwrap_or(Js::Undef));
    for key in [
        "displayContent",
        "images",
        "pasteExternalized",
        "model",
        "provider",
        "chatStyle",
        "mode",
        "attachments",
        "imageTempDir",
        "fileAttachmentMeta",
    ] {
        set(key, input.prop(key));
    }
    set("reasoningEffort", input.prop("effort"));
    if let skills @ Js::Arr(_) = input.prop("selectedSkillNames") {
        if skills != Js::Arr(Vec::new()) {
            set("skillNames", skills);
        }
    }
    if is_demo {
        set("context", Js::obj(vec![("browserDemo", input.prop("browserDemo"))]));
    }
    set("createdAt", Js::str(now));
    // A message can be only images.
    if message.prop("content") == Js::Undef {
        message.set("content", Js::str(""));
    }
    message
}

/// The receipt that the turn of a waiting message has.
pub fn turn_receipt(message: &Js) -> String {
    match message.prop("relayRequestId") {
        Js::Str(receipt) => receipt,
        _ => format!("pending:{}", text(&message.prop("id"))),
    }
}

/// The user turn that [`sent`]'s message becomes in `chat`. Its task finds it by
/// its receipt when it starts, and does not add it again.
pub fn turn(chat: &Js, message: &Js, index: i64) -> Js {
    let session = session(chat);
    let provider = message.prop("provider");
    let shown = Some(message.prop("displayContent")).filter(|shown| !shown.is_nullish());
    let mut turn = Js::obj(vec![
        ("role", Js::str("user")),
        ("content", shown.unwrap_or_else(|| message.prop("content"))),
        ("timestamp", message.prop("createdAt")),
        ("turnIndex", Js::Num(index as f64)),
        ("timeline", Js::Arr(Vec::new())),
        ("relayRequestId", Js::Str(turn_receipt(message))),
    ]);
    for key in ["images", "pasteExternalized", "model", "mode", "provider"] {
        let value = message.prop(key);
        if value.truthy() {
            turn.set(key, value);
        }
    }
    if provider.truthy() && provider == session.prop("provider") {
        turn.set("segmentId", session.prop("segmentId"));
    }
    turn
}

/// The user turn of a message that the running turn of `chat` took, at
/// `boundary` of its reply (coc's `SteeringBoundary`). [`turn_receipt`] finds it.
pub fn steered_turn(chat: &Js, message: &Js, boundary: &Js, now: &str) -> Js {
    let id = boundary.prop("steeringId");
    let mut marker = vec![("type", Js::str("steering")), ("steeringId", id.clone())];
    for key in ["contentOffset", "timelineIndex", "eventOffset", "timestamp"] {
        marker.push((key, boundary.prop(key)));
    }
    let mut turn = turn(chat, message, 0);
    turn.set("timestamp", Js::str(now));
    let from = message.prop("relayFrom");
    if from.truthy() {
        turn.set("turnSource", from);
    }
    turn.set("timeline", Js::Arr(vec![Js::obj(marker)]));
    turn.set("optimisticId", id);
    turn.set("steered", Js::Bool(true));
    turn
}

fn text(value: &Js) -> &str {
    match value {
        Js::Str(text) => text,
        _ => "",
    }
}

/// The first `length` UTF-16 units of `text` (`text.slice(0, length)`).
pub fn start_of(text: &str, length: usize) -> String {
    utf16_prefix(text, length)
}

/// The id of the task for a waiting message of `chat`.
pub fn task_id(chat: &str, message: &str) -> String {
    format!("pending-{chat}-{message}")
}

/// The task that gives `message` its turn, in the queue of `repo`. The queue
/// calls it by the message's `taskName`, or else by its text.
pub fn task(chat: &Js, message: &Js, repo: &str) -> Js {
    let own = chat.prop("id");
    let id = task_id(text(&own), text(&message.prop("id")));
    let mut payload = vec![
        ("kind", Js::str("chat")),
        ("processId", own.clone()),
        (
            "prompt",
            Some(message.prop("prompt"))
                .filter(Js::truthy)
                .unwrap_or_else(|| message.prop("content")),
        ),
        ("workingDirectory", chat.prop("workingDirectory")),
        ("workspaceId", chat.prop("metadata").prop("workspaceId")),
        ("deferredMessage", message.clone()),
    ];
    for key in [
        "resumeSessionId",
        "relayRequestId",
        "provider",
        "chatStyle",
        "model",
        "mode",
        "reasoningEffort",
        "attachments",
        "images",
        "imageTempDir",
        "fileAttachmentMeta",
    ] {
        payload.push((key, message.prop(key)));
    }
    let mut context = Js::obj(vec![]);
    for (key, value) in message.prop("context").spread_entries() {
        context.set(&key, value);
    }
    if matches!(message.prop("skillNames"), Js::Arr(names) if !names.is_empty()) {
        context.set("skills", message.prop("skillNames"));
    }
    payload.push(("context", context));
    payload.retain(|(_, value)| !matches!(value, Js::Undef | Js::Null));

    let mut config = Js::obj(vec![]);
    if message.prop("respectQueueBarriers").truthy() {
        config.set("respectQueueBarriers", Js::Bool(true));
    }
    let effort = message.prop("reasoningEffort");
    if effort.truthy() {
        config.set("reasoningEffort", effort);
    }
    let priority = Some(message.prop("queuePriority")).filter(|priority| !priority.is_nullish());
    let content = message.prop("content");
    let name = match message.prop("taskName") {
        Js::Str(name) => name,
        _ => start_of(js_trim(text(&content)), NAME_LENGTH),
    };
    Js::obj(vec![
        ("id", Js::str(id)),
        ("processId", own),
        ("type", Js::str("chat")),
        ("priority", priority.unwrap_or_else(|| Js::str("normal"))),
        ("repoId", Js::str(repo)),
        ("payload", Js::obj(payload)),
        ("config", config),
        ("displayName", Js::str(name)),
    ])
}

/// The task of a message that is `chat`'s next turn, at `index`: what Node
/// queues for `input` when nothing runs in the chat. It takes the place of the
/// chat's first task, by which the chat's place in the queue is found.
pub fn next_task(chat: &Js, message: &Js, input: &Js, repo: &str, index: i64) -> Js {
    let mut task = task(chat, message, repo);
    if let Some(first) = text(&chat.prop("id")).strip_prefix("queue_") {
        task.set("id", Js::str(first));
    }
    let content = input.prop("content");
    let content = js_trim(text(&content));
    if content.encode_utf16().count() > NEXT_NAME_LENGTH {
        task.set("displayName", Js::str(format!("{}...", start_of(content, NEXT_NAME_LENGTH))));
    } else {
        task.set("displayName", Js::str(content));
    }
    let mut payload = task.prop("payload");
    payload.set("historyCutoffTurnIndex", Js::Num(index as f64));
    payload.set("deliveryMode", input.prop("deliveryMode"));
    let readonly = chat.prop("payload").prop("readonly");
    if !readonly.is_nullish() {
        payload.set("readonly", readonly);
    }
    if payload.prop("context") == Js::obj(vec![]) {
        payload = payload.spread(vec![("context", Js::Undef)]);
    }
    task.set("payload", payload);
    task
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chat() -> Js {
        Js::parse(
            r#"{"id":"queue_a","workingDirectory":"/repo",
                "metadata":{"mode":"autopilot","provider":"codex","workspaceId":"ws"}}"#,
        )
        .unwrap()
    }

    #[test]
    fn a_note_waits_as_its_chat_runs() {
        let source = Js::obj(vec![("source", Js::str("cron")), ("cronId", Js::str("c"))]);
        let note =
            Note { receipt: "cron:c:1", text: "Look", model: Some("m"), source, kind: Kind::Timer };
        let mut message = waiting(&chat(), &note, "now");
        assert_eq!(
            message.to_json(),
            r#"{"id":"cron:c:1","relayRequestId":"cron:c:1","content":"Look","createdAt":"now","mode":"autopilot","provider":"codex","context":{"source":"cron","cronId":"c"},"model":"m"}"#
        );
        message.set("taskName", Js::str("[Cron] Look"));
        let task = task(&chat(), &message, "ws");
        assert_eq!(task.prop("id"), Js::str("pending-queue_a-cron:c:1"));
        assert_eq!(task.prop("displayName"), Js::str("[Cron] Look"));
        let payload = task.prop("payload");
        assert_eq!(payload.prop("deferredMessage"), message);
        assert_eq!(payload.prop("context").prop("cronId"), Js::str("c"));
        assert_eq!(payload.prop("relayRequestId"), Js::str("cron:c:1"));
        assert_eq!(payload.get("images"), None);
    }

    #[test]
    fn a_fix_goes_first_and_may_change_files() {
        let mut chat = chat();
        chat.set("metadata", Js::parse(r#"{"mode":"ask","workspaceId":"ws"}"#).unwrap());
        let source = Js::obj(vec![("source", Js::str("trigger"))]);
        let note = Note { receipt: "r", text: "Fix", model: None, source, kind: Kind::Fix };
        let task = task(&chat, &waiting(&chat, &note, "now"), "ws");
        assert_eq!(task.prop("priority"), Js::str("high"));
        assert_eq!(task.prop("payload").prop("mode"), Js::str("autopilot"));
        assert_eq!(task.prop("config").to_json(), r#"{"respectQueueBarriers":true}"#);
    }

    #[test]
    fn a_chats_message_says_who_sent_it_and_how_to_run() {
        let source = Js::obj(vec![("source", Js::str("chat")), ("chatId", Js::str("queue_b"))]);
        let kind = Kind::Chat { mode: Some("ask"), effort: Some("high") };
        let note = Note { receipt: "r", text: "Hi", model: None, source: source.clone(), kind };
        let message = waiting(&chat(), &note, "now");
        assert_eq!(message.prop("relayFrom"), source);
        assert_eq!(message.get("context"), None);
        let task = task(&chat(), &message, "ws");
        assert_eq!(task.prop("payload").prop("mode"), Js::str("ask"));
        assert_eq!(task.prop("config").to_json(), r#"{"reasoningEffort":"high"}"#);
        let kind = Kind::Chat { mode: None, effort: None };
        let message = waiting(&chat(), &Note { kind, ..note }, "now");
        assert_eq!(message.prop("mode"), Js::str("autopilot"), "the chat's own");
    }

    #[test]
    fn a_message_of_another_server_goes_on_with_a_stopped_chat() {
        let mut chat = chat();
        chat.set("type", Js::str("chat"));
        chat.set("status", Js::str("cancelled"));
        assert!(peer_refusal(&chat).is_some(), "it has no session to go on with");
        chat.set("sdkSessionId", Js::str("s"));
        assert_eq!(peer_refusal(&chat), None);
        let note =
            Note { receipt: "r", text: "Hi", model: None, source: Js::Undef, kind: Kind::Peer };
        let task = task(&chat, &waiting(&chat, &note, "now"), "ws");
        assert_eq!(task.prop("payload").prop("resumeSessionId"), Js::str("s"));
        assert_eq!(task.prop("priority"), Js::str("normal"));
        assert_eq!(task.prop("config").to_json(), r#"{"respectQueueBarriers":true}"#);
        for (key, value) in [
            ("type", r#""ralph""#),
            ("archived", "true"),
            ("metadata", r#"{"mode":"ralph"}"#),
            (
                "metadata",
                r#"{"stoppedChatResume":{"resumable":false,"reason":"strict-resume-failed"}}"#,
            ),
        ] {
            let mut chat = chat.clone();
            chat.set(key, Js::parse(value).unwrap());
            assert!(peer_refusal(&chat).is_some(), "{key}: {value}");
        }
    }

    /// What coc's `pendingMessageTask` makes of the same message.
    #[test]
    fn a_task_is_the_one_node_makes() {
        let message = Js::parse(
            r#"{"id":"m","content":"  Do it  ","createdAt":"now","skillNames":["impl"],
                "reasoningEffort":"high","queuePriority":"high","respectQueueBarriers":true}"#,
        )
        .unwrap();
        let task = task(&chat(), &message, "ws");
        let deferred = message.to_json();
        assert_eq!(
            task.to_json(),
            format!(
                "{}{deferred}{}",
                r#"{"id":"pending-queue_a-m","processId":"queue_a","type":"chat","priority":"high","repoId":"ws","payload":{"kind":"chat","processId":"queue_a","prompt":"  Do it  ","workingDirectory":"/repo","workspaceId":"ws","deferredMessage":"#,
                r#","reasoningEffort":"high","context":{"skills":["impl"]}},"config":{"respectQueueBarriers":true,"reasoningEffort":"high"},"displayName":"Do it"}"#
            )
        );
    }
}
