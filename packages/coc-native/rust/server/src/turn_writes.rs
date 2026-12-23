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
//! - `follow` (streamed) `{processId, begin?}`: first `{"live": <json>|null}`
//!   (the reply so far, as coc's `getLiveStreamingTurn`), then
//!   `{"event": <json>, "item"?: <json>}` for each event (`item`: the timeline
//!   item it added to the reply), `{"finalized": true}` once the final turn
//!   is stored; the stream ends when the turn's events end (`complete`, or
//!   `release`). With `begin` it starts the chat's live turn when it has none
//!   (or only a finished one): Node's server opens it before the run, so its
//!   own event bus carries every event of the turn.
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
//! [`LiveTurn::flush`] when they say the row is due, [`LiveTurn::publish`]
//! for the turn's other events, [`LiveTurn::settle_stopped`] once `cancel`
//! stopped it); store the final turn with [`LiveTurn::finish`], its process
//! updates made from the head it reads (`head`, again on
//! [`Finish::HeadChanged`]); only then publish `complete`; and
//! [`LiveTurns::release`] the chat once its events end. A failed write ends
//! the attempt as `Outcome::Failed` naming [`SWITCH`], never a run in Node.
//! What the final turn and the process updates say is built in Node's
//! executors today and would have to move with it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::ralph::json::Js;
use coc_native_core::sqlite::process_writes::{self, StreamingTurnInput};
use coc_native_core::sqlite::Database;
use coc_native_core::store::{conversation, domain, process_ops};
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::chat_database::ChatDatabase;
use crate::internal::{ChannelError, ErrorCode, Registry};

/// The channel area of these operations.
pub const AREA: &str = "turn_writes";
/// The switch that makes this process the turn's writer, named by every
/// failure to write.
pub const SWITCH: &str = "COC_STORE_OWNER_SQLITE=server";
/// forge's `USER_STOP_INTERRUPTION_REASON`.
const STOPPED: &str = "Stopped by user";
/// coc's `BaseExecutor` throttle: the reply's row is stored on its first
/// chunk, then every 400 chunks or 5 s.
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
#[derive(Clone, Default)]
pub struct LiveTurns {
    turns: Arc<Mutex<HashMap<String, Arc<LiveTurn>>>>,
}

impl LiveTurns {
    /// `process`'s live turn, if its turn is written here.
    pub fn get(&self, process: &str) -> Option<Arc<LiveTurn>> {
        self.lock().get(process).cloned()
    }

    /// `process`'s live turn; a new one when it has none or only a finished
    /// one (whose readers' streams end).
    pub fn begin(&self, process: &str) -> Arc<LiveTurn> {
        let mut turns = self.lock();
        if let Some(turn) = turns.get(process) {
            if !turn.finalized() {
                return Arc::clone(turn);
            }
            turn.close();
        }
        let turn = Arc::new(LiveTurn::new(process));
        turns.insert(process.to_owned(), Arc::clone(&turn));
        turn
    }

    /// The turn is over: its readers' streams end.
    pub fn release(&self, process: &str) {
        if let Some(turn) = self.lock().remove(process) {
            turn.close();
        }
    }

    /// Drops `turn` once its events ended, unless a newer turn replaced it.
    fn forget(&self, turn: &Arc<LiveTurn>) {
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
    /// The reply's row is in the database.
    row_stored: bool,
    /// How the approval gate settled each gated call, for its end row.
    approvals: HashMap<String, Js>,
    /// The row each script's calls go under, by the id the script gave.
    scripts: HashMap<String, Js>,
}

impl State {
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
        self.followers.retain(|follower| follower.send(line.clone()).is_ok());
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

    /// coc's `liveStreamingTurn`: nothing once finished or before any output.
    fn live(&self) -> Js {
        if self.finalized || (self.content.is_empty() && self.timeline.is_empty()) {
            return Js::Null;
        }
        Js::obj(vec![
            ("content", Js::str(self.content.clone())),
            ("timeline", Js::Arr(self.timeline.clone())),
        ])
    }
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
fn write_failed(what: &str, error: impl std::fmt::Display) -> String {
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
    fn new(process: &str) -> Self {
        Self {
            process: process.to_owned(),
            state: Mutex::default(),
            writes: tokio::sync::Mutex::new(()),
        }
    }

    pub fn process(&self) -> &str {
        &self.process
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

    fn close(&self) {
        let mut state = self.lock();
        state.closed = true;
        state.followers.clear();
    }

    /// Reply text from the provider; `true` when the row is due a write.
    pub fn chunk(&self, chunk: &str) -> bool {
        let mut state = self.lock();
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
        if kind == "tool-complete" && text(event, "toolName") == SUGGESTIONS_TOOL {
            return false;
        }
        let mut state = self.lock();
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
    /// even one with no output yet).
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

    /// Store the reply's row as it stands, as coc's `flushConversationTurn`;
    /// nothing once the final turn is stored.
    pub async fn flush(&self, database: Database, streaming: bool) -> Result<(), String> {
        let _write = self.writes.lock().await;
        self.write_row(database, streaming).await
    }

    /// [`LiveTurn::flush`], its caller holding `writes`.
    async fn write_row(&self, database: Database, streaming: bool) -> Result<(), String> {
        let (content, timeline) = {
            let state = self.lock();
            if state.finalized {
                return Ok(());
            }
            (state.content.clone(), stringify(&Js::Arr(state.timeline.clone())))
        };
        let process_id = self.process.clone();
        let stored = tokio::task::spawn_blocking(move || {
            let timeline = domain::timeline_column(&timeline)?;
            let timestamp = iso_from_millis(now_millis());
            let input = StreamingTurnInput { process_id, content, streaming, timeline, timestamp };
            process_writes::upsert_streaming_turn(&database, &input)
        })
        .await;
        match stored {
            Ok(Ok(())) => {
                self.lock().row_stored = true;
                Ok(())
            }
            Ok(Err(error)) => Err(write_failed("store the streaming reply", error)),
            Err(error) => Err(write_failed("store the streaming reply", error)),
        }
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
                    return Ok(Finish::Gone);
                };
                if head.is_some_and(|head| head != current) {
                    return Ok(Finish::HeadChanged(current));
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
                let all_turns = process_ops::get_turns_json(&database, &process)?;
                Ok(Finish::Stored(Finished { turn_index: index, all_turns }))
            })
        })
        .await;
        if !matches!(stored, Ok(Ok(Finish::HeadChanged(_)))) {
            let mut state = self.lock();
            state.finalized = true;
            state.send(Line::Finalized);
        }
        match stored {
            Ok(Ok(finished)) => Ok(finished),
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
    pub async fn chunk(&self, text: &str) -> Result<(), String> {
        self.store_if(self.live.chunk(text)).await
    }

    /// A tool event (JSON) into the live turn, its row stored when due:
    /// tool-only replies are stored too, as coc's throttle does.
    pub async fn tool(&self, event: &str) -> Result<(), String> {
        self.store_if(self.live.tool(&Js::parse(event).unwrap_or(Js::Null))).await
    }

    /// The turn was stopped: its open tool calls fail.
    pub fn settle_stopped(&self) {
        self.live.settle_stopped();
    }

    async fn store_if(&self, due: bool) -> Result<(), String> {
        match due {
            true => self.live.flush(self.database.clone(), true).await,
            false => Ok(()),
        }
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
                    true => Some(live.begin(&process)),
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
                if turn.nested(&json_field(&body, "eventJson")?) {
                    let database = Self::database(&writes.chats)
                        .map_err(|error| ChannelError::new(ErrorCode::Internal, error))?;
                    turn.flush(database, true)
                        .await
                        .map_err(|error| ChannelError::new(ErrorCode::Internal, error))?;
                }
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
