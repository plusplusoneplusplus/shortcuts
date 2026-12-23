//! The `chat` target of `EventService.Watch` with `activity`: what the
//! dashboard's chat view follows. One snapshot of the conversation, then every
//! event of the running turn, until the turn finishes.
//!
//! The conversation is read here. The turn still runs in Node, whose
//! `chat-activity` stream (coc's `streaming/front-chat-activity.ts`) starts
//! with the reply as it stands and then carries each event after that, so the
//! reply in the snapshot is put together from both. The Node implementation is
//! `streamChatActivity` in coc's `server/streaming/sse-handler.ts`.
//!
//! A turn this process writes itself (`crate::turn_writes`) is followed here:
//! its reply's row is stored, then the reply so far and its events are taken
//! in one step from the live turn. Its background tasks and the chat's warm
//! status are still Node's, from the same stream with `warmOnly` (whose first
//! line has both, and whose events are only `warm-status`); the live turn's own
//! `warm-status` events are left out, since Node's stream has them.

use std::sync::Arc;
use std::time::Duration;

use coc_api::v1::{ChatActivity, WatchChatRequest};
use coc_native_core::processes::chat_rules;
use coc_native_core::ralph::json::Js;
use coc_native_core::shared_chat::PAGE_TURNS;
use coc_native_core::store::process_ops::get_process_head_json;
use serde_json::json;
use tokio::time::Instant;

use super::chat_reads::{blocking, ChatReads, Context, Parts};
use super::chat_service::History;
use super::watch_chats::Stopped;
use super::{failed, Answer, Code, ConnectError};
use crate::chat_messages::values::{is_true, items, number, object, text, Read};
use crate::chat_messages::json_struct;
use crate::chats::Entry;
use crate::rpc::{self, Lines, RpcError};
use crate::turn_writes::Line;
use tokio::sync::mpsc;

const STREAM: &str = "chat-activity";
const HEARTBEAT: Duration = Duration::from_secs(15);
/// Reads of a running chat whose reply was saved between Node's first line
/// and the read.
const READS: usize = 5;
const PROVIDERS: [&str; 4] = ["codex", "claude", "copilot", "freehand"];

impl From<RpcError> for Stopped {
    fn from(_: RpcError) -> Self {
        Stopped::Lost
    }
}

/// Where a running turn's events come from.
enum Events {
    /// Node's stream.
    Node(Lines),
    /// A turn written here, with Node's warm-status stream beside it.
    Written { turn: mpsc::UnboundedReceiver<Line>, warm: Lines },
}

impl Events {
    /// The next event; `None` for one the client does not get from here.
    async fn next(&mut self) -> Result<Option<Js>, Stopped> {
        match self {
            Events::Node(events) => Ok(Some(events.next_js().await?)),
            Events::Written { turn, warm } => tokio::select! {
                line = turn.recv() => match line {
                    Some(Line::Event { event, .. }) if text(&event, "type") != "warm-status" => {
                        Ok(Some(event))
                    }
                    Some(_) => Ok(None),
                    // Released without `complete`: Node's bus would stay quiet too.
                    None => std::future::pending().await,
                },
                event = warm.next_js() => Ok(Some(event?)),
            },
        }
    }
}

/// What the client gets next; `None` once the turn is over.
type Sent = Vec<ChatActivity>;

/// A chat's activity, open.
pub struct WatchedChat {
    chat: String,
    provider: String,
    warm_only: bool,
    /// The turn's events; `None` for a chat that isn't running.
    events: Option<Events>,
    heartbeat: Instant,
}

impl WatchedChat {
    /// Reads the chat; the activities are what to send for it.
    pub async fn open(
        chats: Arc<ChatReads>,
        request: WatchChatRequest,
    ) -> Result<(Self, Sent), Stopped> {
        let heartbeat = Instant::now() + HEARTBEAT;
        let mut watched = Self {
            chat: request.chat_id.clone(),
            provider: String::new(),
            warm_only: request.warm_only,
            events: None,
            heartbeat,
        };
        let sent = match request.warm_only {
            true => watched.warmth(&chats, request).await?,
            false => watched.conversation(&chats, &request).await?,
        };
        watched.heartbeat = Instant::now() + HEARTBEAT;
        Ok((watched, sent))
    }

    /// Waits for the next event; `None` once the stream is over. An event the
    /// client does not get answers with nothing.
    pub async fn next(&mut self) -> Result<Option<Sent>, Stopped> {
        let Some(events) = &mut self.events else { return Ok(None) };
        tokio::select! {
            event = events.next() => {
                let Some(event) = event? else { return Ok(Some(Vec::new())) };
                let sent = activities(&event, &self.chat, &self.provider);
                if text(&event, "type") == "complete" {
                    self.events = None;
                }
                Ok(Some(sent))
            }
            () = tokio::time::sleep_until(self.heartbeat) => {
                self.heartbeat += HEARTBEAT;
                Ok(Some(vec![heartbeat()]))
            }
        }
    }

    async fn conversation(
        &mut self,
        chats: &Arc<ChatReads>,
        request: &WatchChatRequest,
    ) -> Result<Sent, Stopped> {
        let shows_bot = Context::ask(&chats.node, &[], Parts::Row).await?.bot_control;
        let mut history = read(chats, request).await?.ok_or_else(|| not_found(&self.chat))?;
        let mut start = Js::Null;
        for _ in 0..READS {
            if !runs(&history.process) {
                break;
            }
            self.provider = warm_provider(&history)?;
            start = self.follow(chats).await?;
            // The chat went away meanwhile: Node ends the stream then, too.
            let Some(now) = read(chats, request).await? else {
                self.events = None;
                return Ok(Vec::new());
            };
            history = now;
            if with_live(&mut history.turns, start.get("live")) {
                break;
            }
        }
        let process = &history.process;
        let mut sent = vec![snapshot(&history, shows_bot)?];
        sent.extend(items(process, "pendingAskUser")?.iter().map(|ask| activity("ask-user", ask)));
        if !runs(process) {
            self.events = None;
            sent.push(activity("status", &pick(process, &["status", "result", "error"])));
            sent.push(self.done());
            return Ok(sent);
        }
        if let Some(tasks) = start.get("backgroundTasks") {
            sent.push(background_tasks(tasks, "agentIdle"));
        }
        sent.push(heartbeat());
        Ok(sent)
    }

    /// Only whether the chat's provider process is kept warm, also after the
    /// turn.
    async fn warmth(
        &mut self,
        chats: &Arc<ChatReads>,
        request: WatchChatRequest,
    ) -> Result<Sent, Stopped> {
        let store = chats.store()?;
        let provider = blocking(move || {
            let (id, workspace) = (&request.chat_id, &request.workspace_id);
            let missing = || not_found(id);
            let asked = request.warm_provider.as_str();
            if !PROVIDERS.contains(&asked) {
                let history =
                    History::read(&store.database, id, workspace, PAGE_TURNS.into(), None)?;
                return warm_provider(&history.ok_or_else(missing)?);
            }
            let head = get_process_head_json(&store.database, id, true)
                .map_err(|error| failed("reading the chat", error))?;
            let head = head.as_deref().and_then(Js::parse).ok_or_else(missing)?;
            let own = object(&head, "metadata").map_or("", |data| text(data, "workspaceId"));
            match workspace.is_empty() || own == workspace {
                true => Ok(asked.to_owned()),
                false => Err(missing()),
            }
        });
        self.provider = provider.await?;
        let start = self.follow(chats).await?;
        Ok(vec![activity("warm_status", &Js::obj(vec![("status", start.prop("warm"))])), heartbeat()])
    }

    /// Opens Node's stream; its first line is how things stand, and every
    /// event after that follows.
    async fn follow(&mut self, chats: &ChatReads) -> Result<Js, Stopped> {
        let written = chats.chats.live_turns().get(&self.chat).filter(|_| !self.warm_only);
        let body = json!({
            "chatId": self.chat,
            "provider": self.provider,
            "warmOnly": self.warm_only || written.is_some(),
        });
        let mut events = rpc::stream(&chats.node, STREAM, &body).await?;
        let start = events.next_js().await?;
        let Some(turn) = written else {
            self.events = Some(Events::Node(events));
            return Ok(start);
        };
        let database = chats.store()?.database;
        turn.flush(database, true).await.map_err(|error| failed("storing the reply", error))?;
        let (live, lines) = turn.follow();
        self.events = Some(Events::Written { turn: lines, warm: events });
        let mut start = start;
        start.remove("live");
        if live != Js::Null {
            start.set("live", live);
        }
        Ok(start)
    }

    fn done(&self) -> ChatActivity {
        done(&self.chat)
    }
}

async fn read(chats: &ChatReads, request: &WatchChatRequest) -> Read<Option<History>> {
    let store = chats.store()?;
    let (id, workspace) = (request.chat_id.clone(), request.workspace_id.clone());
    blocking(move || History::newest(&store.database, &id, &workspace, PAGE_TURNS.into())).await
}

fn not_found(chat: &str) -> Answer {
    Answer::Error(ConnectError::new(Code::NotFound, format!("chat {chat} not found")))
}

fn runs(process: &Js) -> bool {
    matches!(text(process, "status"), "running" | "queued")
}

/// Puts the reply as Node has it into the stored one, which lags it. `false`
/// when the two are not of one moment: the reply was saved, or its first text
/// stored, after Node answered.
fn with_live(turns: &mut [Js], live: Option<&Js>) -> bool {
    let streaming = |turn: &&mut Js| text(turn, "role") == "assistant" && is_true(turn, "streaming");
    match (turns.iter_mut().rev().find(streaming), live) {
        (Some(turn), Some(live)) => {
            let fields = ["content", "timeline"].map(|key| (key, live.prop(key)));
            *turn = turn.spread(fields.into());
            true
        }
        (Some(turn), None) => text(turn, "content").is_empty(),
        (None, live) => live.is_none(),
    }
}

fn activity(kind: &str, data: &Js) -> ChatActivity {
    ChatActivity { kind: kind.to_owned(), data: Some(json_struct(data)) }
}

fn heartbeat() -> ChatActivity {
    activity("heartbeat", &Js::obj(vec![]))
}

fn done(chat: &str) -> ChatActivity {
    activity("done", &Js::obj(vec![("processId", Js::str(chat))]))
}

/// These fields of `value`, in this order; those it lacks are left out.
fn pick(value: &Js, keys: &[&str]) -> Js {
    Js::obj(keys.iter().filter_map(|key| Some((*key, value.get(key)?.clone()))).collect())
}

/// `idle`: the field that says the agent itself is done.
fn background_tasks(tasks: &Js, idle: &str) -> ChatActivity {
    let keys = [
        "backgroundAgents",
        "backgroundShells",
        "backgroundTotalActive",
        "backgroundWaitingForDrain",
    ];
    let idle = Js::Bool(is_true(tasks, idle));
    activity("background-tasks", &pick(tasks, &keys).spread(vec![("agentIdle", idle)]))
}

/// What a client gets for one event of a turn (coc's `ProcessOutputEvent`).
fn activities(event: &Js, chat: &str, provider: &str) -> Vec<ChatActivity> {
    let kind = text(event, "type");
    let fields = |always: &[&str], if_set: &[&str]| {
        let set = if_set.iter().filter(|key| event.prop(key).truthy());
        vec![activity(kind, &pick(event, &[always, &set.copied().collect::<Vec<_>>()].concat()))]
    };
    // The event carries what the client gets under a name of its own.
    let inner = |key: &str| {
        event.get(key).filter(|inner| inner.truthy()).map(|inner| activity(kind, inner))
    };
    match kind {
        "provider-session" => fields(&["activeProviderSession", "turnIndex"], &[]),
        "chunk" => fields(&["content"], &[]),
        "tool-start" => fields(
            &["turnIndex", "toolCallId", "parentToolCallId", "toolName", "parameters"],
            &[],
        ),
        "tool-complete" | "tool-failed" => fields(
            &[
                "turnIndex",
                "toolCallId",
                "parentToolCallId",
                "toolName",
                "parameters",
                if kind == "tool-failed" { "error" } else { "result" },
            ],
            &["approvalOutcome"],
        ),
        "tool-progress" => {
            fields(&["toolCallId", "parentToolCallId", "toolName", "progressMessage"], &[])
        }
        "permission-request" => {
            fields(&["turnIndex", "permissionId", "kind", "description"], &[])
        }
        "suggestions" => fields(&["suggestions", "turnIndex"], &[]),
        "token-usage" => {
            let known = |key: &&str| !matches!(event.get(key), None | Some(Js::Null));
            let parts =
                ["sessionSystemTokens", "sessionToolTokens", "sessionConversationTokens"];
            let always = [
                "turnIndex",
                "tokenUsage",
                "cumulativeTokenUsage",
                "conversationCostEstimate",
                "sessionTokenLimit",
                "sessionCurrentTokens",
            ];
            let keys = always.into_iter().chain(parts.into_iter().filter(known));
            fields(&keys.collect::<Vec<_>>(), &[])
        }
        "message-queued" => {
            fields(&["turnIndex", "deliveryMode", "queuePosition", "optimisticId"], &[])
        }
        "message-steering" => fields(&["turnIndex", "optimisticId"], &["boundary", "userTurn"]),
        "pending-message-added" => fields(&["pendingMessage"], &[]),
        "ask-user-cleared" => fields(&[], &[]),
        "hook-step" => fields(&["hookStep"], &[]),
        "background-tasks" => vec![background_tasks(event, "backgroundAgentIdle")],
        "ask-user" => inner("askUser").into_iter().collect(),
        "compaction" => inner("compaction").into_iter().collect(),
        "goal-check" => inner("goalCheck").into_iter().collect(),
        "mcp-oauth-required" | "mcp-oauth-completed" => inner("mcpOAuth").into_iter().collect(),
        "canvas-updated" => inner("canvasUpdate").into_iter().collect(),
        "pad-updated" => inner("padUpdate").into_iter().collect(),
        "warm-status" => {
            let (status, of) = (event.prop("warmStatus"), text(event, "provider"));
            match status.truthy() && (of.is_empty() || of == provider) {
                true => vec![activity("warm_status", &Js::obj(vec![("status", status)]))],
                false => Vec::new(),
            }
        }
        "complete" => {
            vec![activity("status", &pick(event, &["status", "duration"])), done(chat)]
        }
        _ => Vec::new(),
    }
}

/// The session that continues the chat, as coc's `readActiveProviderSession`.
fn active_session(process: &Js) -> Read<Js> {
    let op = Js::obj(vec![
        ("op", Js::str("activeSession")),
        ("stored", process.prop("activeProviderSession")),
        ("provider", process.prop("metadata").prop("provider")),
        ("sessionId", process.prop("sdkSessionId")),
    ]);
    chat_rules::run(&op).map_err(|error| failed("reading the chat's session", error))
}

/// The provider whose process the chat keeps warm.
fn warm_provider(history: &History) -> Read<String> {
    let known = |name: &str| match PROVIDERS.contains(&name) {
        true => name.to_owned(),
        false => "copilot".to_owned(),
    };
    let asked = |turn: &&Js| text(turn, "role") == "user" && turn.prop("provider").truthy();
    Ok(match history.turns.iter().rev().find(asked) {
        Some(turn) => known(text(turn, "provider")),
        None => known(text(&active_session(&history.process)?, "provider")),
    })
}

/// The first of these that JavaScript takes for true, else `undefined`.
fn first_set<const N: usize>(values: [Js; N]) -> Js {
    values.into_iter().find(Js::truthy).unwrap_or(Js::Undef)
}

fn snapshot(history: &History, shows_bot: bool) -> Read<ChatActivity> {
    let (process, turns) = (&history.process, &history.turns);
    let session = active_session(process)?;
    let none = Js::Undef;
    let last = turns.last().unwrap_or(&none);
    let user = turns.iter().rev().find(|turn| text(turn, "role") == "user").unwrap_or(&none);
    let reply = if text(last, "role") == "assistant" { last } else { &none };
    let mut fields = vec![
        ("turns", Js::Arr(turns.clone())),
        ("activeProviderSession", session.clone()),
    ];
    let running = last.prop("streaming").truthy() || text(last, "role") == "user";
    if text(process, "status") == "running" && running {
        let asked = match user.prop("provider") {
            Js::Undef | Js::Null => session.prop("provider"),
            provider => provider,
        };
        let provider = first_set([reply.prop("provider"), asked]);
        let own = match provider == session.prop("provider") {
            true => session.prop("segmentId"),
            false => user.prop("segmentId"),
        };
        let segment = first_set([reply.prop("segmentId"), own]);
        let next = turns.iter().filter_map(|turn| number(turn, "turnIndex")).fold(-1.0, f64::max);
        let index = if *reply == Js::Undef { Js::Num(next + 1.0) } else { reply.prop("turnIndex") };
        let mut turn = vec![("turnIndex", index), ("provider", provider)];
        if segment != Js::Undef {
            turn.push(("segmentId", segment));
        }
        fields.push(("runningTurn", Js::obj(turn)));
    }
    if shows_bot {
        let bot = Entry::whole(process)?.bot_control(true).map(|bot| {
            Js::obj(vec![
                ("state", Js::Str(bot.state)),
                ("source", Js::Str(bot.source)),
                ("controllerLabel", Js::Str(bot.controller_label)),
            ])
        });
        fields.push(("botControl", bot.unwrap_or(Js::Null)));
    }
    fields.push(("sessionTokenLimit", process.prop("tokenLimit")));
    fields.push(("sessionCurrentTokens", process.prop("currentTokens")));
    for (name, stored) in [
        ("sessionSystemTokens", "systemTokens"),
        ("sessionToolTokens", "toolDefinitionsTokens"),
        ("sessionConversationTokens", "conversationTokens"),
    ] {
        let tokens = process.prop(stored);
        if tokens != Js::Null {
            fields.push((name, tokens));
        }
    }
    let oldest = turns.first().map_or(Js::Null, |turn| turn.prop("turnIndex"));
    fields.extend([
        ("totalTurns", Js::Num(history.total.into())),
        ("oldestTurnIndex", oldest),
        ("hasMore", Js::Bool(history.has_more)),
        ("historyRevision", Js::Num(history.revision as f64)),
    ]);
    Ok(activity("conversation-snapshot", &Js::obj(fields)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use coc_api::json::{Kind, Struct, Value};

    fn js(json: &str) -> Js {
        Js::parse(json).unwrap()
    }

    fn plain(data: &Struct) -> Js {
        let field = |entry: &coc_api::json::Entry| (entry.key.clone(), value(&entry.value));
        Js::Obj(data.fields.iter().map(field).collect())
    }

    fn value(value: &Option<Value>) -> Js {
        match value.as_ref().and_then(|value| value.kind.as_ref()).unwrap() {
            Kind::Null(_) => Js::Null,
            Kind::Number(n) => Js::Num(*n),
            Kind::Text(text) => Js::str(text),
            Kind::Bool(value) => Js::Bool(*value),
            Kind::Struct(data) => plain(data),
            Kind::List(list) => {
                Js::Arr(list.values.iter().map(|item| self::value(&Some(item.clone()))).collect())
            }
        }
    }

    /// coc's `front-chat-activity.test.ts` records the same fixture from Node.
    #[test]
    fn every_event_becomes_the_activity_node_sends() {
        let golden = js(include_str!("../../tests/fixtures/chat-activity.json"));
        let Js::Arr(golden) = golden else { panic!("a list") };
        assert!(golden.len() > 30);
        for line in golden {
            let event = line.prop("event");
            let sent = activities(&event, "chat", "copilot").into_iter().map(|activity| {
                let data = plain(&activity.data.unwrap());
                Js::obj(vec![("kind", Js::Str(activity.kind)), ("data", data)])
            });
            let sent = Js::Arr(sent.collect()).to_json();
            assert_eq!(sent, line.prop("sent").to_json(), "{}", event.to_json());
        }
    }

    #[test]
    fn the_live_reply_replaces_the_stored_one() {
        let stored = js(r#"[{"role":"assistant","content":"old","streaming":true,"timeline":[],"turnIndex":1},{"role":"user","content":"steer"}]"#);
        let Js::Arr(mut turns) = stored else { panic!("a list") };
        let live = js(r#"{"content":"old new","timeline":[{"type":"content"}]}"#);
        assert!(with_live(&mut turns, Some(&live)));
        assert_eq!(
            turns[0].to_json(),
            r#"{"role":"assistant","content":"old new","streaming":true,"timeline":[{"type":"content"}],"turnIndex":1}"#
        );
        // Text stored after Node said that there was none.
        assert!(!with_live(&mut turns, None));
        // The reply was saved after Node sent it.
        turns[0] = js(r#"{"role":"assistant","content":"old new"}"#);
        assert!(!with_live(&mut turns, Some(&live)));
        assert!(with_live(&mut turns, None));
        turns[0] = js(r#"{"role":"assistant","content":"","streaming":true}"#);
        assert!(with_live(&mut turns, None));
    }
}
