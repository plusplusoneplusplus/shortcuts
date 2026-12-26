//! Chat turns this process writes itself: a turn that runs here
//! (`COC_TURN_OWNER_<PROVIDER>=server`, see `claude_run` and `codex_turns`) in the chat
//! database this process owns (`COC_STORE_OWNER_SQLITE=server`). Both switches
//! on, and the run asks for it (`writesTurn`, with the chat's `processId`):
//! this process keeps the reply as it streams, stores its row, publishes its
//! live events, and stores the final turn. The Node server stops writing that
//! turn; it still decides what the final turn says (its executors build it
//! from the result, as before) and hands it here to store.
//!
//! The live hub ([`LiveTurns`]) has one [`LiveTurn`] per chat whose turn is
//! written here. It holds the reply so far (content and timeline, built as
//! coc's `BaseExecutor` builds its buffers) and the readers following it.
//! Events are coc's `ProcessOutputEvent`s, unchanged: the reply's own (`chunk`
//! and the tool rows `tool-start` / `tool-complete` / `tool-failed`) are made
//! here from the run's outputs; every other event of the chat (suggestions,
//! usage, ask-user, `complete`, ...) Node publishes here in the order it makes
//! them. A reader that comes mid-turn gets the reply so far, taken in one step
//! with its subscription, then every event after it.
//!
//! Rules a reader relies on: the reply's row is stored before a reader's first
//! line ([`LiveTurn::flush`] then [`LiveTurn::follow`]); `complete` is
//! published only after the final turn and the status are stored (Node
//! publishes it once [`LiveTurn::finish`] answered).
//!
//! Operations, on the internal channel as `store/turn_writes/<op>`:
//!
//! - `follow` (streamed) `{processId, begin?, waiting?}`: first `{"live": <json>|null}`
//!   (the reply so far, as coc's `getLiveStreamingTurn`), then
//!   `{"event": <json>, "item"?: <json>}` for each event (`item`: the timeline
//!   item it added to the reply), `{"finalized": true}` once the final turn
//!   is stored; the stream ends when the turn's events end (`complete`, or
//!   `release`). With `begin` it starts the chat's live turn when it has none
//!   (or only a finished one): Node's server opens it before the run, so its
//!   own event bus carries every event of the turn. With `waiting` there is
//!   no reply to store until the turn itself begins (`LiveTurn::set_waiting`).
//! - `publish` `{processId, eventJson}`: an event Node made for the chat.
//! - `flush` `{processId, streaming}`: store the reply's row now
//!   (`streaming: false` settles it, as Node's safety net did).
//! - `finish` `{processId, turnJson, updatesJson?, updateKeys?, filterStreaming,
//!   headJson?}` → `{turnIndex, allTurns}`, or `null` for a missing chat:
//!   append the final turn (its `turnIndex` set here) with the process updates
//!   in one transaction, as forge's `appendConversationTurn`. Only an
//!   assistant turn. Updates Node made from the chat's head (forge's
//!   `additionalUpdates(current)`) come with that head as `headJson`: when the
//!   head read in the transaction is another, nothing is stored and the answer
//!   is `{head}`, the head as it is now, for Node to make them again (an empty
//!   `headJson` asks for it first). So the head they are made from and the
//!   write are one step, as in Node's transaction.
//! - `approval` `{processId, toolName, toolCallId?, outcome}`: how Node's
//!   approval gate settled a gated CoC tool call (coc's
//!   `recordLlmToolApproval`): on its running row now, and on its end row and
//!   event (`approvalOutcome`). → `{stamped}`: the id of the call whose row
//!   took it, or `null`.
//! - `nested` `{processId, eventJson}`: a call a tool script made (coc's
//!   `ToolEvent`), as a row under the script's own.
//! - `release` `{processId}`: the turn is over; its readers' streams end.
//!
//! Every failure to write is an error naming [`SWITCH`]: Node never writes the
//! turn instead.
//!
//! A Codex [`crate::turns::Runner`] (none yet; the queue's switch is on
//! nowhere) would call this directly, not over the channel. Its `takes` would
//! claim a turn only with `COC_TURN_OWNER_CODEX=server` and the chat database
//! open here (`COC_STORE_OWNER_SQLITE=server`), decided before any work. Its
//! `run` would, for `Turn::process_id`: [`LiveTurns::begin`] the chat's live
//! turn before the run starts; run the turn as `codex_turns` does with
//! `writesTurn` (its outputs go to [`LiveTurn::chunk`] / [`LiveTurn::tool`],
//! [`LiveTurn::store_if`] with whether the row is due, [`LiveTurn::publish`]
//! for the turn's other events, [`LiveTurn::settle_stopped`] once `cancel`
//! stopped it); store the final turn with [`LiveTurn::finish`], its process
//! updates made from the head it reads (`head`, again on
//! [`Finish::HeadChanged`]); only then publish `complete`; and
//! [`LiveTurns::release`] the chat once its events end. A final turn that
//! cannot be stored ends the attempt as `Outcome::Failed` naming [`SWITCH`], never a run in Node.
//! What the final turn and the process updates say is built in Node's
//! executors today and would have to move with it.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::process_writes::{self, StreamingTurnInput};
use coc_native_core::sqlite::Database;
use coc_native_core::store::{conversation, domain, process_ops};
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc, watch, Notify};
use tokio::time::Instant;

use crate::chat_database::ChatDatabase;
use crate::internal::{ChannelError, ErrorCode, Registry};

/// The channel area of these operations.
pub const AREA: &str = "turn_writes";
/// The switch that makes this process the turn's writer, named by every
/// failure to write.
pub const SWITCH: &str = "COC_STORE_OWNER_SQLITE=server";
/// forge's `USER_STOP_INTERRUPTION_REASON`.
pub(crate) const STOPPED: &str = "Stopped by user";
/// coc's `BaseExecutor` throttle: the reply's row is stored on its first
/// chunk, then every 400 chunks or 5 s. Unlike coc's, what is left when no more
/// chunks come is stored too, 5 s after the last write ([`LiveTurn::store_if`]):
/// a crash during a long command does not lose the text before it.
const THROTTLE_CHUNKS: u32 = 400;
const THROTTLE_TIME: Duration = Duration::from_secs(5);
/// Its completion is a `suggestions` event Node makes, not a tool row.
/// Runs a script whose own tool calls are rows under it.
const SCRIPT_TOOL: &str = "run_tool_script";
const SUGGESTIONS_TOOL: &str = "suggest_follow_ups";
/// Lines buffered per `follow` stream before it waits for Node.
const LINE_QUEUE: usize = 1024;

/// What a reader of a live turn gets after its first line.
#[derive(Clone, Debug)]
pub enum Line {
    /// A `ProcessOutputEvent`; `item` is the timeline item it added.
    Event { event: Js, item: Option<Js> },
    /// The final turn is stored: the reply is no longer live.
    Finalized,
}

/// The chats whose turns this process writes now.
#[derive(Clone)]
pub struct LiveTurns {
    turns: Arc<Mutex<HashMap<String, Arc<LiveTurn>>>>,
    begun: Arc<watch::Sender<()>>,
    /// Wakes the run sender only after a reply's transaction committed.
    thread_runs: Arc<Notify>,
    /// Events of chats that had no running turn ([`Self::tell`]).
    idle: broadcast::Sender<(String, Js)>,
}

impl Default for LiveTurns {
    fn default() -> Self {
        Self {
            turns: Arc::default(),
            begun: Arc::default(),
            thread_runs: Arc::default(),
            idle: broadcast::channel(256).0,
        }
    }
}

impl LiveTurns {
    /// Coalesced wake-ups for successfully captured runs, after commit.
    pub fn thread_runs(&self) -> Arc<Notify> {
        self.thread_runs.clone()
    }

    /// `process`'s live turn, if its turn is written here.
    pub fn get(&self, process: &str) -> Option<Arc<LiveTurn>> {
        self.lock().get(process).cloned()
    }

    /// Changes whenever a turn begins.
    pub fn begun(&self) -> watch::Receiver<()> {
        self.begun.subscribe()
    }

    /// Whoever has `process` open hears of `event`, also between its turns.
    pub fn tell(&self, process: &str, event: Js) {
        match self.get(process) {
            Some(live) => _ = live.publish(event),
            // An error means that nobody follows an idle chat.
            None => _ = self.idle.send((process.to_owned(), event)),
        }
    }

    /// What [`Self::tell`] says from now on of chats without a running turn.
    pub fn idle(&self) -> broadcast::Receiver<(String, Js)> {
        self.idle.subscribe()
    }

    /// Whoever has `process` open hears that `editor` changed its pad (coc's
    /// `emitPadUpdated`).
    pub fn pad_updated(&self, process: &str, pad: &Js, editor: &str, rows: Js) {
        let pad = pad.spread(vec![("editor", Js::str(editor)), ("changedRowIds", rows)]);
        self.tell(process, Js::obj(vec![("type", Js::str("pad-updated")), ("padUpdate", pad)]));
    }

    /// Whoever has `process` open hears that `editor` saved a canvas (coc's
    /// `emitCanvasUpdated`). `update`: its `canvasId`, `canvasType`, `title`
    /// and `revision`; `refresh` when only its view has to be read again.
    pub fn canvas_updated(&self, process: &str, update: &Js, editor: &str, refresh: bool) {
        let mut more = vec![("editor", Js::str(editor))];
        if refresh {
            more.push(("refreshOnly", Js::Bool(true)));
        }
        let update = update.spread(more);
        let event = Js::obj(vec![("type", Js::str("canvas-updated")), ("canvasUpdate", update)]);
        self.tell(process, event);
    }

    /// `process`'s live turn; a new one when it has none or only a finished
    /// one (whose readers' streams end).
    pub fn begin(&self, process: &str) -> Arc<LiveTurn> {
        self.begin_with(process, false)
    }

    /// [`LiveTurns::begin`], a new one [`LiveTurn::set_waiting`] from the start.
    fn begin_with(&self, process: &str, waiting: bool) -> Arc<LiveTurn> {
        let mut turns = self.lock();
        if let Some(turn) = turns.get(process) {
            if !turn.finalized() {
                return Arc::clone(turn);
            }
            turn.close();
        }
        let turn = Arc::new(LiveTurn::new(process, self.thread_runs.clone()));
        turn.set_waiting(waiting);
        turns.insert(process.to_owned(), Arc::clone(&turn));
        self.begun.send_replace(());
        turn
    }

    /// The turn is over: its readers' streams end.
    pub fn release(&self, process: &str) {
        if let Some(turn) = self.lock().remove(process) {
            turn.close();
        }
    }

    /// `turn` is over: its readers' streams end, and it is dropped unless a
    /// newer turn replaced it.
    pub fn end(&self, turn: &Arc<LiveTurn>) {
        turn.close();
        self.forget(turn);
    }

    /// When each running turn last had output, by chat, as ISO times: now while
    /// a tool call is open (coc's `lastOutputTimes` in forge's `process-event-bus.ts`).
    pub fn last_output_times(&self) -> HashMap<String, String> {
        let turns = self.lock();
        let time = |(chat, turn): (&String, &Arc<LiveTurn>)| {
            Some((chat.clone(), iso_from_millis(turn.lock().last_output(now_millis())?)))
        };
        turns.iter().filter_map(time).collect()
    }

    /// Drops `turn` once its events ended, unless a newer turn replaced it.
    pub fn forget(&self, turn: &Arc<LiveTurn>) {
        let mut turns = self.lock();
        if turns.get(&turn.process).is_some_and(|current| Arc::ptr_eq(current, turn)) {
            turns.remove(&turn.process);
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Arc<LiveTurn>>> {
        self.turns.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// One chat's turn as it streams.
pub struct LiveTurn {
    process: String,
    thread_runs: Arc<Notify>,
    state: Mutex<State>,
    /// Row writes in call order; a flush never lands after the final turn.
    writes: tokio::sync::Mutex<()>,
}

#[derive(Default)]
struct State {
    content: String,
    timeline: Vec<Js>,
    finalized: bool,
    closed: bool,
    followers: Vec<mpsc::UnboundedSender<Line>>,
    chunks_since_flush: u32,
    last_flush: Option<Instant>,
    /// What the last write left is to be stored once its time comes.
    storing_later: bool,
    /// The reply's row is in the database.
    row_stored: bool,
    /// What comes before the turn still runs: there is no reply to store.
    waiting: bool,
    /// How the approval gate settled each gated call, for its end row.
    approvals: HashMap<String, Js>,
    /// When the first text came (epoch ms), for the turn's performance row.
    first_output: Option<i64>,
    /// The follow-ups `suggest_follow_ups` offered, as coc's
    /// `getPendingSuggestions`.
    suggestions: Option<Js>,
    /// The turn index the `suggestions` event names, when this process
    /// publishes it (a turn that runs here); `None` leaves it to Node.
    suggestion_turn: Option<f64>,
    /// Steering markers whose message the provider has not taken yet: not
    /// part of the reply until it does.
    pending_steers: Vec<String>,
    /// The turn takes no more steering (coc's `steeringClosed`).
    steering_closed: bool,
    /// The row each script's calls go under, by the id the script gave.
    scripts: HashMap<String, Js>,
    /// When the last event came (epoch ms), and the tool calls still open.
    last_event: Option<i64>,
    open_tools: HashSet<String>,
    /// What the agent last had running beside its reply, unless that ended.
    background_tasks: Option<Js>,
}

impl State {
    /// coc's `buildToolEventHandler` for `suggest_follow_ups`: the offered
    /// follow-ups are kept for the final turn, and published when this
    /// process publishes the turn's events. A malformed result is ignored.
    fn suggest(&mut self, event: &Js) {
        let result = event.prop("result");
        let result = if result.truthy() { result.js_string() } else { "{}".to_owned() };
        let Some(parsed) = Js::parse(&result) else { return };
        let list = match parsed.prop("suggestions") {
            Js::Arr(list) if !list.is_empty() => Js::Arr(list),
            _ => return,
        };
        self.suggestions = Some(list.clone());
        if let Some(turn) = self.suggestion_turn {
            let event = Js::obj(vec![
                ("type", Js::str("suggestions")),
                ("suggestions", list),
                ("turnIndex", Js::Num(turn)),
            ]);
            self.send(Line::Event { event, item: None });
        }
    }

    /// coc's `checkThrottleAndFlush`: whether the row is due a write.
    fn due(&mut self) -> bool {
        self.chunks_since_flush += 1;
        let due = self.chunks_since_flush >= THROTTLE_CHUNKS
            || self.last_flush.is_none_or(|at| at.elapsed() >= THROTTLE_TIME);
        if due {
            self.chunks_since_flush = 0;
            self.last_flush = Some(Instant::now());
        }
        due
    }

    /// coc's `findLatestToolCall`: the newest row whose call matches.
    fn latest_call(&mut self, matches: impl Fn(&Js) -> bool) -> Option<&mut Js> {
        self.timeline.iter_mut().rev().filter_map(tool_call_mut).find(|call| matches(call))
    }

    /// Whether a row of call `id` has settled.
    fn settled(&self, id: &Js) -> bool {
        self.timeline.iter().any(|item| {
            let call = item.prop("toolCall");
            call.truthy() && call.prop("id") == *id && text(&call, "status") != "running"
        })
    }

    fn send(&mut self, line: Line) {
        if let Line::Event { event, .. } = &line {
            self.last_event = Some(now_millis());
            let call = text(event, "toolCallId");
            match text(event, "type") {
                "tool-start" if !call.is_empty() => {
                    self.open_tools.insert(call.to_owned());
                }
                "tool-complete" | "tool-failed" => {
                    self.open_tools.remove(call);
                }
                "background-tasks" => {
                    let active = event.prop("backgroundTotalActive").to_number() > 0.0;
                    self.background_tasks = active.then(|| {
                        let idle = event.prop("backgroundAgentIdle").truthy();
                        let mut tasks = event.spread(vec![("agentIdle", Js::Bool(idle))]);
                        tasks.remove("type");
                        tasks.remove("backgroundAgentIdle");
                        tasks
                    });
                }
                _ => {}
            }
        }
        self.followers.retain(|follower| follower.send(line.clone()).is_ok());
    }

    /// `None` before the first event and once the events are over.
    fn last_output(&self, now: i64) -> Option<i64> {
        let last = self.last_event.filter(|_| !self.closed)?;
        Some(if self.open_tools.is_empty() { last } else { now })
    }

    /// coc's `appendTimelineItem`: consecutive content items merge.
    fn push(&mut self, item: Js) {
        if let Some(last) = self.timeline.last_mut() {
            if is_content(last) && is_content(&item) {
                let joined = format!("{}{}", text(last, "content"), text(&item, "content"));
                last.set("content", Js::Str(joined));
                return;
            }
        }
        self.timeline.push(item);
    }

    /// coc's `getTimelineBuffer`: the timeline without the steering markers
    /// whose message is still on its way.
    fn visible(&self) -> Vec<Js> {
        if self.pending_steers.is_empty() {
            return self.timeline.clone();
        }
        let pending = |item: &Js| {
            text(item, "type") == "steering"
                && self.pending_steers.iter().any(|id| text(item, "steeringId") == id)
        };
        self.timeline.iter().filter(|item| !pending(item)).cloned().collect()
    }

    /// coc's `liveStreamingTurn`: nothing once finished or before any output.
    fn live(&self) -> Js {
        let timeline = self.visible();
        if self.finalized || (self.content.is_empty() && timeline.is_empty()) {
            return Js::Null;
        }
        Js::obj(vec![("content", Js::str(self.content.clone())), ("timeline", Js::Arr(timeline))])
    }
}

/// Where a steered message sits in the reply while the provider decides
/// whether it takes it ([`LiveTurn::steer`]). Dropped unsettled, the message
/// counts as not taken.
pub struct Place {
    turn: Option<Arc<LiveTurn>>,
    id: String,
}

impl Place {
    /// The provider's answer: the message's boundary (coc's
    /// `SteeringBoundary`: `{steeringId, contentOffset, timelineIndex,
    /// eventOffset, timestamp}`) when it took it, for Node's `steerProcess`
    /// to answer with; `None`, and no marker left, when it did not, and the
    /// message waits for its own turn. Node flushes the reply's row after a
    /// taken message so a reader that loads the chat sees the marker; the
    /// caller does the same with [`LiveTurn::flush`].
    pub fn settle(mut self, taken: bool) -> Option<Value> {
        let turn = self.turn.take()?;
        turn.settle_steering(&self.id, taken).map(|boundary| to_json(&boundary))
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        if let Some(turn) = self.turn.take() {
            turn.settle_steering(&self.id, false);
        }
    }
}

fn to_json(value: &Js) -> Value {
    value.stringify().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null)
}

/// forge's `mergeConsecutiveContentItems`.
pub fn merge_content(timeline: Vec<Js>) -> Vec<Js> {
    let mut merged: Vec<Js> = Vec::with_capacity(timeline.len());
    let mut open: Option<(Js, String)> = None;
    let close = |merged: &mut Vec<Js>, open: &mut Option<(Js, String)>| {
        if let Some((timestamp, content)) = open.take() {
            merged.push(Js::obj(vec![
                ("type", Js::str("content")),
                ("timestamp", timestamp),
                ("content", Js::Str(content)),
            ]));
        }
    };
    for item in timeline {
        if is_content(&item) {
            let piece = item.prop("content");
            let piece = if piece.is_nullish() { String::new() } else { piece.js_string() };
            match &mut open {
                Some((_, content)) => content.push_str(&piece),
                None => open = Some((item.prop("timestamp"), piece)),
            }
        } else {
            close(&mut merged, &mut open);
            merged.push(item);
        }
    }
    close(&mut merged, &mut open);
    merged
}

/// The tool call of a timeline item, to change in place.
fn tool_call_mut(item: &mut Js) -> Option<&mut Js> {
    let Js::Obj(fields) = item else { return None };
    fields
        .iter_mut()
        .find(|(key, call)| key == "toolCall" && matches!(call, Js::Obj(_)))
        .map(|(_, call)| call)
}

/// coc's `isSameToolName`: `ask_user` is also an MCP-qualified `…__ask_user`.
fn same_tool_name(event_name: &str, tool_name: &str) -> bool {
    event_name == tool_name
        || event_name.ends_with(&format!("__{tool_name}"))
        || event_name.ends_with(&format!(".{tool_name}"))
}

fn is_content(item: &Js) -> bool {
    text(item, "type") == "content"
}

fn text<'a>(value: &'a Js, key: &str) -> &'a str {
    match value.get(key) {
        Some(Js::Str(text)) => text,
        _ => "",
    }
}

fn now() -> Js {
    Js::Str(iso_from_millis(now_millis()))
}

fn stringify(value: &Js) -> String {
    value.stringify().unwrap_or_else(|| "null".to_owned())
}

/// A write failed: the turn fails, naming the switch that put it here.
pub fn write_failed(what: &str, error: impl std::fmt::Display) -> String {
    format!("coc-server could not {what} ({SWITCH}): {error}")
}

/// The final turn as stored, and every turn of the chat.
pub struct Finished {
    pub turn_index: i64,
    pub all_turns: String,
}

/// What [`LiveTurn::finish`] did.
pub enum Finish {
    Stored(Finished),
    /// The chat is gone.
    Gone,
    /// The chat's head is not the one the updates were made from: nothing
    /// was stored; here is the head as it is now, to make them again.
    HeadChanged(String),
}

impl LiveTurn {
    fn new(process: &str, thread_runs: Arc<Notify>) -> Self {
        Self {
            process: process.to_owned(),
            thread_runs,
            state: Mutex::default(),
            writes: tokio::sync::Mutex::new(()),
        }
    }

    pub fn process(&self) -> &str {
        &self.process
    }

    pub(crate) fn thread_run_saved(&self) {
        self.thread_runs.notify_one();
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn finalized(&self) -> bool {
        self.lock().finalized
    }

    /// The reply so far, as coc's `getLiveStreamingTurn`.
    pub fn live(&self) -> Js {
        self.lock().live()
    }

    /// What the agent has running beside its reply (coc's
    /// `BackgroundTasksRegistry`).
    pub fn background_tasks(&self) -> Option<Js> {
        self.lock().background_tasks.clone()
    }

    fn close(&self) {
        let mut state = self.lock();
        state.closed = true;
        state.followers.clear();
    }

    /// Reply text from the provider; `true` when the row is due a write.
    pub fn chunk(&self, chunk: &str) -> bool {
        let mut state = self.lock();
        state.first_output.get_or_insert_with(now_millis);
        state.content.push_str(chunk);
        let item = Js::obj(vec![
            ("type", Js::str("content")),
            ("timestamp", now()),
            ("content", Js::str(chunk)),
        ]);
        state.push(item.clone());
        let event = Js::obj(vec![("type", Js::str("chunk")), ("content", Js::str(chunk))]);
        state.send(Line::Event { event, item: Some(item) });
        state.due()
    }

    /// A provider tool event (coc's `ToolEvent`), as coc's
    /// `buildToolEventHandler` records and relays it; `true` when the row is
    /// due a write.
    pub fn tool(&self, event: &Js) -> bool {
        let kind = text(event, "type");
        let status = match kind {
            "tool-start" => "running",
            "tool-complete" => "completed",
            "tool-failed" => "failed",
            "tool-progress" => return self.progress(event),
            _ => return false,
        };
        let mut state = self.lock();
        if kind == "tool-complete" && text(event, "toolName") == SUGGESTIONS_TOOL {
            state.suggest(event);
            return false;
        }
        // A gated call settles its approval before it ends: the outcome rides
        // on its end row and event.
        let approval = match kind {
            "tool-start" => None,
            _ => match event.prop("toolCallId") {
                Js::Str(id) => state.approvals.get(&id).cloned(),
                _ => None,
            },
        };
        let args = tool_args(&state.timeline, event, kind);
        let (id, at) = (event.prop("toolCallId"), now());
        let name = match event.prop("toolName") {
            name if name.truthy() => name,
            _ => Js::str("unknown"),
        };
        let parent = event.prop("parentToolCallId");
        let mut call = vec![
            ("id", id.clone()),
            ("name", name),
            ("status", Js::str(status)),
            ("startTime", at.clone()),
        ];
        if kind != "tool-start" {
            call.push(("endTime", at.clone()));
        }
        call.extend([("args", args.clone()), ("result", event.prop("result"))]);
        call.push(("error", event.prop("error")));
        let mut relayed =
            vec![("type", Js::str(kind)), ("toolCallId", id), ("toolName", event.prop("toolName"))];
        if parent.truthy() {
            call.push(("parentToolCallId", parent.clone()));
            relayed.push(("parentToolCallId", parent));
        }
        relayed.extend([
            ("parameters", args),
            ("result", event.prop("result")),
            ("error", event.prop("error")),
        ]);
        if let Some(outcome) = approval {
            call.push(("approvalOutcome", outcome.clone()));
            relayed.push(("approvalOutcome", outcome));
        }
        let item =
            Js::obj(vec![("type", Js::str(kind)), ("timestamp", at), ("toolCall", Js::obj(call))]);
        state.push(item.clone());
        state.send(Line::Event { event: Js::obj(relayed), item: Some(item) });
        state.due()
    }

    /// coc's `applyToolProgress`: the running call's newest row takes the
    /// message in place (no new row), and the event is relayed. A message
    /// for a call that is not running is dropped.
    fn progress(&self, event: &Js) -> bool {
        let message = text(event, "progressMessage").trim().to_owned();
        if message.is_empty() {
            return false;
        }
        let id = event.prop("toolCallId");
        let mut state = self.lock();
        let Some(call) = state.latest_call(|call| call.prop("id") == id) else { return false };
        if text(call, "status") != "running" {
            return false;
        }
        call.set("progressMessage", Js::str(message.clone()));
        let mut relayed = vec![
            ("type", Js::str("tool-progress")),
            ("toolCallId", id),
            ("toolName", event.prop("toolName")),
        ];
        let parent = event.prop("parentToolCallId");
        if parent.truthy() {
            relayed.push(("parentToolCallId", parent));
        }
        relayed.push(("progressMessage", Js::str(message)));
        state.send(Line::Event { event: Js::obj(relayed), item: None });
        state.due()
    }

    /// coc's `recordLlmToolApproval`: how the approval gate settled a gated
    /// call. Its running row takes the outcome now, its end row when it ends.
    /// Without the provider's id (CoC tools reached over the MCP bridge), the
    /// newest running, unstamped call of that tool is the one. The id of the
    /// call whose row took it, if one did.
    pub fn approval(&self, tool_call_id: Option<&str>, tool_name: &str, outcome: Js) -> Option<Js> {
        let mut state = self.lock();
        let given = tool_call_id.filter(|id| !id.is_empty()).map(Js::str);
        let target = match &given {
            Some(id) => {
                state.latest_call(|call| call.prop("id") == *id).map(|call| call.prop("id"))
            }
            None => None,
        };
        let target = match target {
            Some(id) => Some(id),
            None => Self::running(&state, tool_name, |call| !call.prop("approvalOutcome").truthy()),
        };
        let id = target.clone().or(given)?;
        let Js::Str(key) = id.clone() else { return None };
        if target.is_some() {
            if let Some(call) = state.latest_call(|call| call.prop("id") == id) {
                call.set("approvalOutcome", outcome.clone());
            }
        }
        state.approvals.insert(key, outcome);
        target
    }

    /// The newest running call of tool `name` that `fits`.
    fn running(state: &State, name: &str, fits: impl Fn(&Js) -> bool) -> Option<Js> {
        state
            .timeline
            .iter()
            .rev()
            .map(|item| item.prop("toolCall"))
            .filter(|call| {
                call.truthy()
                    && text(call, "status") == "running"
                    && same_tool_name(text(call, "name"), name)
                    && fits(call)
            })
            .map(|call| call.prop("id"))
            .find(|id| !state.settled(id))
    }

    /// A call a tool script made, as coc's `buildNestedToolEventHandler` puts
    /// it on the reply; `true` when the row is due a write. A script reached
    /// over the MCP bridge gives an id no row has: its calls go under the
    /// newest running script, the same one for all of them.
    pub fn nested(&self, event: &Js) -> bool {
        let mut event = event.clone();
        if let Js::Str(given) = event.prop("parentToolCallId") {
            let mut state = self.lock();
            let known = state.scripts.get(&given).cloned();
            let parent = known.unwrap_or_else(|| {
                let own = Js::str(given.clone());
                match state.latest_call(|call| call.prop("id") == own) {
                    Some(_) => own,
                    None => Self::running(&state, SCRIPT_TOOL, |_| true).unwrap_or(own),
                }
            });
            state.scripts.insert(given, parent.clone());
            event.set("parentToolCallId", parent);
        }
        self.tool(&event)
    }

    /// A stopped turn's open tool calls fail, as coc's `settleStoppedTools`.
    pub fn settle_stopped(&self) {
        let mut open: Vec<(Js, Js)> = Vec::new();
        for item in &self.lock().timeline {
            let call = item.prop("toolCall");
            if !call.truthy() {
                continue;
            }
            let id = call.prop("id");
            match text(item, "type") {
                "tool-start" if !open.iter().any(|(known, _)| *known == id) => {
                    open.push((id, call.prop("name")));
                }
                "tool-start" => {}
                _ => open.retain(|(known, _)| *known != id),
            }
        }
        for (id, name) in open {
            self.tool(&Js::obj(vec![
                ("type", Js::str("tool-failed")),
                ("toolCallId", id),
                ("toolName", name),
                ("error", Js::str(STOPPED)),
            ]));
        }
    }

    /// An event Node made for the chat. `true` for `complete`: the turn's
    /// events are over.
    pub fn publish(&self, event: Js) -> bool {
        let complete = text(&event, "type") == "complete";
        let mut state = self.lock();
        state.send(Line::Event { event, item: None });
        if complete {
            state.closed = true;
            state.followers.clear();
        }
        complete
    }

    /// This process publishes the turn's events: a `suggestions` event names
    /// `turn_index` (coc's `computeTurnIndex`).
    pub fn publish_suggestions(&self, turn_index: f64) {
        self.lock().suggestion_turn = Some(turn_index);
    }

    /// When the first text came (epoch ms).
    pub fn first_output(&self) -> Option<i64> {
        self.lock().first_output
    }

    /// The follow-ups the turn offered (coc's `getPendingSuggestions`).
    pub fn suggestions(&self) -> Option<Js> {
        self.lock().suggestions.clone()
    }

    /// The reply's text and its timeline as a final turn stores it (coc's
    /// `capturePartialTurn`).
    pub fn reply(&self) -> (String, Vec<Js>) {
        let state = self.lock();
        (state.content.clone(), merge_content(state.visible()))
    }

    /// How many items the timeline has, to read [`LiveTurn::tool_calls`] from.
    pub fn mark(&self) -> usize {
        self.lock().timeline.len()
    }

    /// The tool calls of the timeline from `from` on, each as its newest row
    /// has it, in the order they started.
    pub fn tool_calls(&self, from: usize) -> Vec<Js> {
        let state = self.lock();
        let mut calls: Vec<Js> = Vec::new();
        for item in state.timeline.iter().skip(from) {
            let call = item.prop("toolCall");
            if !call.truthy() {
                continue;
            }
            let id = call.prop("id");
            match calls.iter_mut().find(|known| known.prop("id") == id) {
                Some(known) => *known = call,
                None => calls.push(call),
            }
        }
        calls
    }

    /// One timeline item per id, changed in place as it settles, and its
    /// event: coc's `buildCompactionHandler` (`compaction`, merged) and
    /// `buildGoalCheckHandler` (`goal-check` / `goalCheck`, replaced).
    /// `true` when the row is due a write.
    pub fn keyed(&self, kind: &str, key: &str, value: Js, merge: bool) -> bool {
        let mut state = self.lock();
        let id = value.prop("id");
        let found = state.timeline.iter_mut().find(|item| {
            text(item, "type") == kind && item.prop(key).truthy() && item.prop(key).prop("id") == id
        });
        let value = match found {
            Some(item) => {
                let value = match (merge, item.prop(key)) {
                    (true, Js::Obj(mut fields)) => {
                        for (name, field) in value.spread_entries() {
                            match fields.iter_mut().find(|(known, _)| *known == name) {
                                Some(slot) => slot.1 = field,
                                None => fields.push((name, field)),
                            }
                        }
                        Js::Obj(fields)
                    }
                    _ => value,
                };
                item.set(key, value.clone());
                value
            }
            None => {
                let item = Js::obj(vec![
                    ("type", Js::str(kind)),
                    ("timestamp", now()),
                    (key, value.clone()),
                ]);
                state.push(item);
                value
            }
        };
        let event = Js::obj(vec![("type", Js::str(kind)), (key, value)]);
        state.send(Line::Event { event, item: None });
        state.due()
    }

    /// coc's `steerRunningTurn`, before the provider is asked: the marker of
    /// steering `id` goes in at the reply's current end, not yet part of the
    /// reply. `None` once the turn takes no more steering. Settle the
    /// [`Place`] with the provider's answer.
    pub fn steer(self: &Arc<Self>, id: &str) -> Option<Place> {
        let mut state = self.lock();
        if state.finalized || state.steering_closed {
            return None;
        }
        let offset = state.content.encode_utf16().count() as f64;
        state.timeline.push(Js::obj(vec![
            ("type", Js::str("steering")),
            ("steeringId", Js::str(id)),
            ("contentOffset", Js::Num(offset)),
            ("timestamp", now()),
        ]));
        state.pending_steers.push(id.to_owned());
        Some(Place { turn: Some(Arc::clone(self)), id: id.to_owned() })
    }

    /// The provider answered steering `id`: a message it did not take leaves
    /// no marker; one it took keeps its marker, which learns where it sits.
    fn settle_steering(&self, id: &str, taken: bool) -> Option<Js> {
        let mut state = self.lock();
        state.pending_steers.retain(|pending| pending != id);
        let is_marker =
            |item: &Js| text(item, "type") == "steering" && text(item, "steeringId") == id;
        let at = state.timeline.iter().position(is_marker)?;
        if !taken {
            state.timeline.remove(at);
            return None;
        }
        let merged = merge_content(state.visible());
        let index = merged.iter().position(is_marker)?;
        let events = merged[..index]
            .iter()
            .filter(|item| !matches!(text(item, "type"), "content" | "steering"))
            .count();
        let marker = &mut state.timeline[at];
        marker.set("timelineIndex", Js::Num(index as f64));
        marker.set("eventOffset", Js::Num(events as f64));
        Some(Js::obj(vec![
            ("steeringId", Js::str(id)),
            ("contentOffset", marker.prop("contentOffset")),
            ("timelineIndex", Js::Num(index as f64)),
            ("eventOffset", Js::Num(events as f64)),
            ("timestamp", marker.prop("timestamp")),
        ]))
    }

    /// The turn takes no more steering (coc's `settleSteering`).
    pub fn close_steering(&self) {
        self.lock().steering_closed = true;
    }

    /// The reply so far (`null` when there is none) and every line after it,
    /// in one step. The stream of a turn whose events ended ends at once.
    pub fn follow(&self) -> (Js, mpsc::UnboundedReceiver<Line>) {
        let mut state = self.lock();
        let (tx, rx) = mpsc::unbounded_channel();
        if !state.closed {
            state.followers.push(tx);
        }
        (state.live(), rx)
    }

    /// The reply so far for a reader that reads the stored turns after it
    /// (`null` once the final turn is stored, or before any output): a write
    /// in progress ends first, and the reply's row is stored before it.
    pub async fn stored_live(&self, database: Database) -> Result<Js, String> {
        let _write = self.writes.lock().await;
        self.store_row(database).await?;
        Ok(self.lock().live())
    }

    /// [`LiveTurn::follow`] once the reply's row is stored and a write in
    /// progress ended.
    pub async fn stored_follow(
        &self,
        database: Database,
    ) -> Result<(Js, mpsc::UnboundedReceiver<Line>), String> {
        let _write = self.writes.lock().await;
        self.store_row(database).await?;
        Ok(self.follow())
    }

    /// [`LiveTurn::follow`] right after the reply's row is stored as it stands
    /// (as Node's `chat-activity`, which flushes the turn before it reads,
    /// even one with no output yet, but not one whose turn has not begun).
    pub async fn flushed_follow(
        &self,
        database: Database,
    ) -> Result<(Js, mpsc::UnboundedReceiver<Line>), String> {
        let _write = self.writes.lock().await;
        self.write_row(database, true).await?;
        Ok(self.follow())
    }

    /// Stores the reply's row unless it is stored, or there is none to store.
    async fn store_row(&self, database: Database) -> Result<(), String> {
        let due = {
            let state = self.lock();
            !state.row_stored && state.live() != Js::Null
        };
        if due {
            self.write_row(database, true).await?;
        }
        Ok(())
    }

    /// Whether the turn itself waits for what comes before it.
    pub fn set_waiting(&self, waiting: bool) {
        self.lock().waiting = waiting;
    }

    /// Store the reply's row as it stands, as coc's `flushConversationTurn`;
    /// nothing once the final turn is stored.
    pub async fn flush(&self, database: Database, streaming: bool) -> Result<(), String> {
        let _write = self.writes.lock().await;
        self.write_row(database, streaming).await
    }

    /// [`LiveTurn::flush`] now when `due`, else once [`THROTTLE_TIME`] has
    /// passed since the last write, unless a write came before that. A write
    /// that failed, as when another process held the database for long, is
    /// made again later: only a final turn that cannot be stored fails a turn.
    pub async fn store_if(self: &Arc<Self>, due: bool, database: Database) {
        if due {
            let Err(error) = self.flush(database.clone(), true).await else { return };
            eprintln!("[coc-server] {error}");
        }
        self.store_later(database);
    }

    /// [`LiveTurn::store_if`] for a part that is not due.
    pub fn store_later(self: &Arc<Self>, database: Database) {
        if std::mem::replace(&mut self.lock().storing_later, true) {
            return;
        }
        let turn = Arc::clone(self);
        tokio::spawn(async move {
            while let Some(at) = turn.next_store() {
                tokio::time::sleep_until(at).await;
            }
            // The next write, or the final turn, stores what this one could not.
            if let Err(error) = turn.store_left(database).await {
                eprintln!("[coc-server] {error}");
            }
        });
    }

    /// When [`LiveTurn::store_later`] may write; `None` once it may.
    fn next_store(&self) -> Option<Instant> {
        let mut state = self.lock();
        let at = state.last_flush.map(|at| at + THROTTLE_TIME).filter(|at| *at > Instant::now());
        state.storing_later = at.is_some();
        at
    }

    /// Stores what came since the last write, unless the turn's events are over.
    async fn store_left(&self, database: Database) -> Result<(), String> {
        {
            let mut state = self.lock();
            if state.closed || state.chunks_since_flush == 0 {
                return Ok(());
            }
            state.last_flush = Some(Instant::now());
        }
        self.flush(database, true).await
    }

    /// [`LiveTurn::flush`], its caller holding `writes`.
    async fn write_row(&self, database: Database, streaming: bool) -> Result<(), String> {
        let (content, timeline) = {
            let mut state = self.lock();
            if state.finalized || state.waiting {
                return Ok(());
            }
            state.chunks_since_flush = 0;
            (state.content.clone(), stringify(&Js::Arr(merge_content(state.visible()))))
        };
        let process_id = self.process.clone();
        let stored = tokio::task::spawn_blocking(move || {
            let timeline = domain::timeline_column(&timeline)?;
            let timestamp = iso_from_millis(now_millis());
            let input = StreamingTurnInput { process_id, content, streaming, timeline, timestamp };
            process_writes::upsert_streaming_turn(&database, &input)
        })
        .await;
        let failed = match stored {
            Ok(Ok(())) => {
                self.lock().row_stored = true;
                return Ok(());
            }
            Ok(Err(error)) => write_failed("store the streaming reply", error),
            Err(error) => write_failed("store the streaming reply", error),
        };
        let mut state = self.lock();
        state.chunks_since_flush = state.chunks_since_flush.max(1);
        state.last_flush = Some(Instant::now());
        Err(failed)
    }

    /// Store the final turn with the process updates, as forge's
    /// `appendConversationTurn`. With `head`, the updates were made from that
    /// head (forge's `additionalUpdates(current)`): they are stored only if
    /// it is still the chat's head, read in the same transaction. The reply
    /// is no longer live from here on, even when the write fails, unless the
    /// head changed.
    pub async fn finish(
        &self,
        database: Database,
        turn: Js,
        updates: Option<(String, Vec<String>)>,
        filter_streaming: bool,
        head: Option<String>,
    ) -> Result<Finish, String> {
        let _write = self.writes.lock().await;
        let process = self.process.clone();
        let stored = tokio::task::spawn_blocking(move || {
            database.transaction(|| {
                let Some(current) = process_ops::get_process_head_json(&database, &process, false)?
                else {
                    return Ok((Finish::Gone, false));
                };
                if head.is_some_and(|head| head != current) {
                    return Ok((Finish::HeadChanged(current), false));
                }
                let index = conversation::claim_turn_index(&database, &process, filter_streaming)?;
                let mut turn = turn;
                turn.set("turnIndex", Js::Num(index as f64));
                process_ops::insert_turn_json(&database, &process, &stringify(&turn))?;
                conversation::touch_process(
                    &database,
                    &process,
                    &iso_from_millis(now_millis()),
                    None,
                )?;
                if let Some((updates, keys)) = &updates {
                    process_ops::update_process_json(&database, &process, updates, keys)?;
                }
                let captured = crate::thread_runs::capture_or_log(&database, &process);
                let all_turns = process_ops::get_turns_json(&database, &process)?;
                Ok((Finish::Stored(Finished { turn_index: index, all_turns }), captured))
            })
        })
        .await;
        if !matches!(stored, Ok(Ok((Finish::HeadChanged(_), _)))) {
            let mut state = self.lock();
            state.finalized = true;
            state.send(Line::Finalized);
        }
        match stored {
            Ok(Ok((finished, captured))) => {
                if captured {
                    self.thread_run_saved();
                }
                Ok(finished)
            }
            Ok(Err(error)) => Err(write_failed("store the final turn", error)),
            Err(error) => Err(write_failed("store the final turn", error)),
        }
    }
}

/// The reply a run writes as it streams: its chat's live turn, and the
/// database that turn is stored in.
pub struct Reply {
    live: Arc<LiveTurn>,
    database: Database,
}

impl Reply {
    /// Where the run `body` asks for (`writesTurn`, `processId`) writes its
    /// reply, if it asks; refused, before anything runs, when this process
    /// does not own `chats` or it is not open.
    pub fn asked(body: &Value, chats: Option<&ChatDatabase>) -> Result<Option<Self>, ChannelError> {
        if !body["writesTurn"].as_bool().unwrap_or(false) {
            return Ok(None);
        }
        let process = process_field(body)?;
        Self::of(&process, chats)
            .map(Some)
            .map_err(|error| ChannelError::new(ErrorCode::Unavailable, error))
    }

    /// The reply of chat `process`, whose live turn is begun unless it runs.
    pub fn of(process: &str, chats: Option<&ChatDatabase>) -> Result<Self, String> {
        let refused = |why: &str| format!("coc-server cannot write this turn ({SWITCH}): {why}");
        let chats = chats.ok_or_else(|| refused("it does not own the chat database"))?;
        let database = chats.get().ok_or_else(|| refused("the chat database is not open"))?;
        Ok(Self { live: chats.live_turns().begin(process), database })
    }

    /// Reply text into the live turn, its row stored when due.
    pub async fn chunk(&self, text: &str) {
        self.live.store_if(self.live.chunk(text), self.database.clone()).await;
    }

    /// A tool event (JSON) into the live turn, its row stored when due:
    /// tool-only replies are stored too, as coc's throttle does.
    pub async fn tool(&self, event: &str) {
        let due = self.live.tool(&Js::parse(event).unwrap_or(Js::Null));
        self.live.store_if(due, self.database.clone()).await;
    }

    /// The turn was stopped: its open tool calls fail.
    pub fn settle_stopped(&self) {
        self.live.settle_stopped();
    }
}

/// coc's `toolCallArgs`: a finished call without arguments keeps the ones it
/// started with.
fn tool_args(timeline: &[Js], event: &Js, kind: &str) -> Js {
    let given = event.prop("parameters");
    let filled = |args: &Js| matches!(args, Js::Obj(fields) if !fields.is_empty());
    let or_empty = |args: Js| if args.truthy() { args } else { Js::obj(vec![]) };
    if kind == "tool-start" || filled(&given) {
        return or_empty(given);
    }
    let id = event.prop("toolCallId");
    for item in timeline.iter().rev() {
        let call = item.prop("toolCall");
        if call.prop("id") == id && filled(&call.prop("args")) {
            return call.prop("args");
        }
    }
    or_empty(given)
}

fn invalid(message: impl Into<String>) -> ChannelError {
    ChannelError::new(ErrorCode::InvalidArgument, message)
}

fn process_field(body: &Value) -> Result<String, ChannelError> {
    body["processId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| invalid("`processId` is required"))
}

fn json_field(body: &Value, key: &str) -> Result<Js, ChannelError> {
    body[key]
        .as_str()
        .and_then(Js::parse)
        .ok_or_else(|| invalid(format!("`{key}` must be JSON text")))
}

/// One line of a `follow` stream.
fn line_value(line: Line) -> Value {
    match line {
        Line::Event { event, item } => match item {
            Some(item) => json!({ "event": stringify(&event), "item": stringify(&item) }),
            None => json!({ "event": stringify(&event) }),
        },
        Line::Finalized => json!({ "finalized": true }),
    }
}

/// The chat database and its live turns, as this process's channel serves them.
#[derive(Clone)]
pub struct TurnWrites {
    chats: ChatDatabase,
}

impl TurnWrites {
    pub fn new(chats: ChatDatabase) -> Self {
        Self { chats }
    }

    /// The open database; an error naming the switch before Node opened it.
    pub fn database(chats: &ChatDatabase) -> Result<Database, String> {
        chats.get().ok_or_else(|| write_failed("write the turn", "the chat database is not open"))
    }

    fn turn(&self, body: &Value) -> Result<Arc<LiveTurn>, ChannelError> {
        let process = process_field(body)?;
        self.chats.live_turns().get(&process).ok_or_else(|| {
            ChannelError::new(
                ErrorCode::NotFound,
                format!("no turn of chat `{process}` is written in coc-server ({SWITCH})"),
            )
        })
    }

    /// Serve the operations on `registry`.
    pub fn register(&self, registry: &mut Registry) {
        let writes = self.clone();
        registry.register_stream(AREA, "follow", move |body| {
            let writes = writes.clone();
            async move {
                let process = process_field(&body)?;
                let live = writes.chats.live_turns();
                let turn = match body["begin"].as_bool().unwrap_or(false) {
                    true => {
                        let waiting = body["waiting"].as_bool().unwrap_or(false);
                        Some(live.begin_with(&process, waiting))
                    }
                    false => live.get(&process),
                };
                let (out, lines) = mpsc::channel(LINE_QUEUE);
                let Some(turn) = turn else {
                    let _ = out.send(json!({ "live": null })).await;
                    return Ok(lines);
                };
                let (first, mut events) = turn.follow();
                let first = match first {
                    Js::Null => Value::Null,
                    live => Value::String(stringify(&live)),
                };
                let _ = out.send(json!({ "live": first })).await;
                tokio::spawn(async move {
                    loop {
                        tokio::select! {
                            line = events.recv() => {
                                let Some(line) = line else { return };
                                if out.send(line_value(line)).await.is_err() {
                                    return;
                                }
                            }
                            () = out.closed() => return,
                        }
                    }
                });
                Ok(lines)
            }
        });
        let writes = self.clone();
        registry.register(AREA, "publish", move |body| {
            let writes = writes.clone();
            async move {
                let turn = writes.turn(&body)?;
                if turn.publish(json_field(&body, "eventJson")?) {
                    writes.chats.live_turns().forget(&turn);
                }
                Ok(Value::Null)
            }
        });
        let writes = self.clone();
        registry.register(AREA, "flush", move |body| {
            let writes = writes.clone();
            async move {
                let turn = writes.turn(&body)?;
                let database = Self::database(&writes.chats)
                    .map_err(|error| ChannelError::new(ErrorCode::Internal, error))?;
                let streaming = body["streaming"].as_bool().unwrap_or(true);
                turn.flush(database, streaming)
                    .await
                    .map_err(|error| ChannelError::new(ErrorCode::Internal, error))?;
                Ok(Value::Null)
            }
        });
        let writes = self.clone();
        registry.register(AREA, "finish", move |body| {
            let writes = writes.clone();
            async move {
                let turn = writes.turn(&body)?;
                let made = json_field(&body, "turnJson")?;
                if text(&made, "role") != "assistant" {
                    return Err(invalid("only an assistant turn is finished here"));
                }
                let updates = match (&body["updatesJson"], &body["updateKeys"]) {
                    (Value::String(updates), Value::Array(keys)) => Some((
                        updates.clone(),
                        keys.iter()
                            .map(|key| key.as_str().map(str::to_owned))
                            .collect::<Option<Vec<_>>>()
                            .ok_or_else(|| invalid("`updateKeys` must be strings"))?,
                    )),
                    (Value::Null, _) => None,
                    _ => return Err(invalid("`updatesJson` needs `updateKeys`")),
                };
                let filter = body["filterStreaming"].as_bool().unwrap_or(false);
                let head = match &body["headJson"] {
                    Value::String(head) => Some(head.clone()),
                    Value::Null => None,
                    _ => return Err(invalid("`headJson` must be JSON text")),
                };
                let database = Self::database(&writes.chats)
                    .map_err(|error| ChannelError::new(ErrorCode::Internal, error))?;
                let finished = turn
                    .finish(database, made, updates, filter, head)
                    .await
                    .map_err(|error| ChannelError::new(ErrorCode::Internal, error))?;
                Ok(match finished {
                    Finish::Stored(finished) => {
                        json!({ "turnIndex": finished.turn_index, "allTurns": finished.all_turns })
                    }
                    Finish::Gone => Value::Null,
                    Finish::HeadChanged(head) => json!({ "head": head }),
                })
            }
        });
        let writes = self.clone();
        registry.register(AREA, "approval", move |body| {
            let writes = writes.clone();
            async move {
                let turn = writes.turn(&body)?;
                let name =
                    body["toolName"].as_str().ok_or_else(|| invalid("`toolName` is required"))?;
                let outcome = match &body["outcome"] {
                    Value::String(outcome) if !outcome.is_empty() => Js::str(outcome.clone()),
                    _ => return Err(invalid("`outcome` is required")),
                };
                let stamped = turn.approval(body["toolCallId"].as_str(), name, outcome);
                Ok(json!({ "stamped": stamped.map(|id| Value::String(id.js_string())) }))
            }
        });
        let writes = self.clone();
        registry.register(AREA, "nested", move |body| {
            let writes = writes.clone();
            async move {
                let turn = writes.turn(&body)?;
                let due = turn.nested(&json_field(&body, "eventJson")?);
                let database = Self::database(&writes.chats)
                    .map_err(|error| ChannelError::new(ErrorCode::Internal, error))?;
                turn.store_if(due, database).await;
                Ok(Value::Null)
            }
        });
        let writes = self.clone();
        registry.register(AREA, "release", move |body| {
            let writes = writes.clone();
            async move {
                writes.chats.live_turns().release(&process_field(&body)?);
                Ok(Value::Null)
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn js(text: &str) -> Js {
        Js::parse(text).unwrap()
    }

    fn drain(rx: &mut mpsc::UnboundedReceiver<Line>) -> Vec<String> {
        let mut lines = Vec::new();
        while let Ok(line) = rx.try_recv() {
            lines.push(line_value(line).to_string());
        }
        lines
    }

    #[test]
    fn a_steered_message_has_its_place_until_the_provider_answers() {
        let turns = LiveTurns::default();
        let turn = turns.begin("p");
        turn.chunk("Before ");
        let place = turn.steer("st1").expect("a running turn takes steering");
        assert_eq!(turn.reply().1.len(), 1, "not part of the reply yet");
        turn.chunk("after");
        let boundary = place.settle(true).expect("taken");
        assert_eq!(
            boundary,
            json!({
                "steeringId": "st1", "contentOffset": 7, "timelineIndex": 1, "eventOffset": 0,
                "timestamp": boundary["timestamp"],
            })
        );
        let kinds: Vec<String> =
            turn.reply().1.iter().map(|i| text(i, "type").to_owned()).collect();
        assert_eq!(kinds, ["content", "steering", "content"]);

        // One the provider refused, or nobody settled, leaves no marker.
        assert_eq!(turn.steer("st2").unwrap().settle(false), None);
        drop(turn.steer("st3").unwrap());
        assert_eq!(turn.reply().1.len(), 3);
        turn.close_steering();
        assert!(turn.steer("st4").is_none(), "no more steering once it is closed");
    }

    #[test]
    fn text_and_tools_build_the_reply_as_node_does() {
        let turns = LiveTurns::default();
        let turn = turns.begin("p");
        assert!(turn.chunk("Hel"), "the first chunk stores the row");
        assert!(!turn.chunk("lo"));
        turn.tool(&js(r#"{"type":"tool-start","toolCallId":"t1","toolName":"shell","parameters":{"cmd":"ls"}}"#));
        turn.tool(&js(r#"{"type":"tool-complete","toolCallId":"t1","toolName":"shell","parameters":{},"result":"ok"}"#));
        turn.tool(&js(r#"{"type":"tool-complete","toolCallId":"s","toolName":"suggest_follow_ups","result":"{}"}"#));
        turn.chunk("!");
        let (live, mut rx) = turn.follow();
        assert_eq!(text(&live, "content"), "Hello!");
        let Js::Arr(timeline) = live.prop("timeline") else { panic!("a list") };
        assert_eq!(timeline.len(), 4);
        assert_eq!(text(&timeline[0], "content"), "Hello");
        let done = timeline[2].prop("toolCall");
        assert_eq!(
            done.prop("args").to_json(),
            r#"{"cmd":"ls"}"#,
            "a finished call keeps its arguments"
        );
        assert_eq!(text(&done, "status"), "completed");
        assert_eq!(done.prop("error"), Js::Undef);
        turn.chunk("x");
        let lines = drain(&mut rx);
        assert_eq!(lines.len(), 1);
        assert!(lines[0].contains(r#"{\"type\":\"chunk\",\"content\":\"x\"}"#), "{}", lines[0]);
    }

    #[test]
    fn the_last_output_is_now_while_a_tool_call_is_open() {
        let turns = LiveTurns::default();
        let turn = turns.begin("p");
        assert!(turns.last_output_times().is_empty());
        turn.chunk("a");
        let last = turn.lock().last_event;
        assert_eq!(turn.lock().last_output(i64::MAX), last);
        assert_eq!(turns.last_output_times()["p"], iso_from_millis(last.unwrap()));
        turn.tool(&js(r#"{"type":"tool-start","toolCallId":"t1","toolName":"shell"}"#));
        assert_eq!(turn.lock().last_output(i64::MAX), Some(i64::MAX));
        turn.tool(&js(r#"{"type":"tool-complete","toolCallId":"t1","toolName":"shell"}"#));
        assert_ne!(turn.lock().last_output(i64::MAX), Some(i64::MAX));
        turn.publish(js(r#"{"type":"complete"}"#));
        assert!(turns.last_output_times().is_empty());
    }

    #[test]
    fn a_stop_fails_the_open_tool_calls() {
        let turn = LiveTurns::default().begin("p");
        turn.tool(&js(r#"{"type":"tool-start","toolCallId":"a","toolName":"one"}"#));
        turn.tool(&js(r#"{"type":"tool-start","toolCallId":"b"}"#));
        turn.tool(&js(r#"{"type":"tool-failed","toolCallId":"a","toolName":"one","error":"x"}"#));
        let (_, mut rx) = turn.follow();
        turn.settle_stopped();
        let lines = drain(&mut rx);
        assert_eq!(lines.len(), 1);
        let line: Value = serde_json::from_str(&lines[0]).unwrap();
        assert_eq!(
            line["event"],
            r#"{"type":"tool-failed","toolCallId":"b","toolName":"unknown","parameters":{},"error":"Stopped by user"}"#
        );
    }

    #[test]
    fn the_calls_of_a_script_go_under_its_row() {
        let turn = LiveTurns::default().begin("p");
        let start = |id: &str, tool: &str, parent: &str| {
            js(&json!({
                "type": "tool-start", "toolCallId": id, "toolName": tool, "parentToolCallId": parent,
            })
            .to_string())
        };
        let (_, mut rx) = turn.follow();
        turn.tool(&start("one", "mcp__coc__run_tool_script", ""));
        turn.nested(&start("one-1", "mcp_call", "bridge-1"));
        turn.tool(&start("two", "mcp__coc__run_tool_script", ""));
        turn.nested(&start("one-2", "mcp_call", "bridge-1"));
        turn.nested(&start("two-1", "mcp_call", "bridge-2"));
        turn.nested(&start("one-3", "mcp_call", "one"));
        turn.tool(&js(
            r#"{"type":"tool-complete","toolCallId":"one","toolName":"mcp__coc__run_tool_script"}"#,
        ));
        turn.tool(&js(
            r#"{"type":"tool-complete","toolCallId":"two","toolName":"mcp__coc__run_tool_script"}"#,
        ));
        turn.nested(&start("late", "mcp_call", "bridge-3"));
        let parents: Vec<(String, Value)> = drain(&mut rx)
            .iter()
            .map(|line| {
                let line: Value = serde_json::from_str(line).unwrap();
                let event: Value = serde_json::from_str(line["event"].as_str().unwrap()).unwrap();
                (
                    event["toolCallId"].as_str().unwrap().to_owned(),
                    event["parentToolCallId"].clone(),
                )
            })
            .filter(|(_, parent)| !parent.is_null())
            .collect();
        let expected = [
            ("one-1", "one"),
            ("one-2", "one"),
            ("two-1", "two"),
            ("one-3", "one"),
            ("late", "bridge-3"),
        ];
        assert_eq!(parents, expected.map(|(id, parent)| (id.to_owned(), json!(parent))));
    }

    #[test]
    fn an_approval_and_progress_go_on_the_rows_as_node_puts_them() {
        let turn = LiveTurns::default().begin("p");
        turn.tool(&js(r#"{"type":"tool-start","toolCallId":"a","toolName":"mcp__coc__ask_user"}"#));
        turn.tool(&js(r#"{"type":"tool-start","toolCallId":"b","toolName":"shell"}"#));
        // Over the MCP bridge: no provider id, the newest running call of the tool.
        assert_eq!(turn.approval(None, "ask_user", Js::str("allow")), Some(Js::str("a")));
        assert_eq!(turn.approval(Some("gone"), "x", Js::str("deny")), None, "no row: only kept");
        assert_eq!(turn.approval(None, "nothing", Js::str("deny")), None);
        let (_, mut rx) = turn.follow();
        turn.tool(&js(r#"{"type":"tool-progress","toolCallId":"b","progressMessage":"  half  "}"#));
        turn.tool(&js(r#"{"type":"tool-progress","toolCallId":"b","progressMessage":" "}"#));
        turn.tool(&js(r#"{"type":"tool-complete","toolCallId":"a","toolName":"mcp__coc__ask_user","result":"ok"}"#));
        turn.tool(&js(r#"{"type":"tool-progress","toolCallId":"a","progressMessage":"late"}"#));
        let lines: Vec<Value> =
            drain(&mut rx).iter().map(|line| serde_json::from_str(line).unwrap()).collect();
        assert_eq!(lines.len(), 2, "an empty or late progress is dropped");
        assert_eq!(
            lines[0]["event"],
            r#"{"type":"tool-progress","toolCallId":"b","progressMessage":"half"}"#
        );
        assert!(lines[0].get("item").is_none(), "progress adds no row");
        let ended = lines[1]["event"].as_str().unwrap();
        assert!(ended.ends_with(r#""result":"ok","approvalOutcome":"allow"}"#), "{ended}");
        let Js::Arr(rows) = turn.live().prop("timeline") else { panic!("a list") };
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].prop("toolCall").prop("approvalOutcome"), Js::str("allow"));
        assert_eq!(rows[1].prop("toolCall").prop("progressMessage"), Js::str("half"));
        assert_eq!(rows[2].prop("toolCall").prop("approvalOutcome"), Js::str("allow"));
        assert_eq!(rows[1].prop("toolCall").prop("approvalOutcome"), Js::Undef);
    }

    #[test]
    fn complete_ends_the_streams_and_a_new_turn_replaces_a_finished_one() {
        let turns = LiveTurns::default();
        let turn = turns.begin("p");
        assert!(Arc::ptr_eq(&turn, &turns.begin("p")), "one live turn per chat");
        let (live, mut rx) = turn.follow();
        assert_eq!(live, Js::Null);
        assert!(turn.publish(js(r#"{"type":"complete","status":"completed","duration":"1ms"}"#)));
        assert_eq!(drain(&mut rx).len(), 1);
        assert!(rx.try_recv().is_err());
        turns.forget(&turn);
        assert!(turns.get("p").is_none());
        let next = turns.begin("p");
        next.lock().finalized = true;
        assert!(!Arc::ptr_eq(&next, &turns.begin("p")));
    }
}
