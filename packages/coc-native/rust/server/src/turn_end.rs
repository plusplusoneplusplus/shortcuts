//! How a chat turn that runs here ends: step 4 of `chat_turns`. Node's
//! executors end it today (`ChatBaseExecutor.execute` with the lifecycle
//! runner for a chat's first turn, `FollowUpExecutor` for a later one,
//! `BaseExecutor`'s steering, stop and goal-check handlers, the turn
//! performance tracker and the `/goal` loop); this is the same in Rust, for a
//! [`crate::turns::Runner`] that runs the turn in this process.
//!
//! A runner drives a turn this way:
//!
//! 1. [`TurnEnd::begin`] before anything else: the chat's live turn begins
//!    and the chat is read (a follow-up's is marked running). When
//!    [`TurnEnd::failed`] says it could not be, go to step 5.
//! 2. `turn_settings`, `turn_prompt`; a failure goes to step 5 with what
//!    there is.
//! 3. [`Provider::run`] with the [`Prepared`] turn, its events handed one by
//!    one, in order, to [`TurnEnd::event`] (session, usage, compaction, guard
//!    decisions; the runner hands background tasks, the tool inventory and
//!    sign-ins to Node). A message the user steers in takes its place in the
//!    reply with [`LiveTurn::steer`] before the provider is asked, and
//!    [`crate::turn_writes::Place::settle`] with the provider's answer gives
//!    Node's `SteeringBoundary`.
//! 4. For a `/goal` message (`turn_goal::parse_command`), step 3 runs in
//!    rounds inside [`TurnEnd::goal`], which judges each with the checker.
//! 5. [`TurnEnd::end`], exactly once: it writes what Node writes when a turn
//!    ends: the final turn (through [`LiveTurn::finish`], its process updates
//!    made again when the chat's head changed), the chat's status, result,
//!    session, token totals and metadata (its style, once the model
//!    answered), the `turn_performance` row, and the live `token-usage` and
//!    `complete` events; removes the turn's saved attachments and pasted
//!    message; and answers the queue's [`Outcome`]: `Done` with the result
//!    JSON the queue stores (a first turn's `ChatModeExecutionResult`, none
//!    for a follow-up), `Failed` with Node's message, `Cancelled` once
//!    stopped. Node's pages hear of each write of the chat (`chat-changed`).
//!
//! No fallback: every failed write ends the attempt as `Failed`, naming
//! `COC_STORE_OWNER_SQLITE=server` (Node never writes the turn instead). Node
//! swallows some of these (the performance row, the guard audit, the session
//! binding); here they fail the turn. The chat's style is the exception, as
//! in Node: a failure to record it is logged, since the turn has its reply.
//!
//! Left to the runner or to Node, as in the executors' surroundings: creating
//! the chat of a first turn (the lifecycle runner's `addProcess`), the user
//! turn of an automation follow-up that has none yet, background tasks
//! ([`Event::BackgroundTasks`], and clearing them when the turn ends), the
//! tool inventory ([`Event::Tools`]), the OAuth sign-in of an MCP server
//! ([`Event::SignIn`]), live status lines, and the work after a turn (title,
//! pull request bindings, plan file, draining queued messages, cron and
//! trigger notices). What follows a Ralph task is `services::ralph_follow`'s.

use std::future::Future;
use std::sync::{Arc, Mutex, PoisonError};

use coc_native_core::agent_contract::{AgentCostSource, TokenUsage};
use coc_native_core::dreams::{iso_from_millis, now_millis};
use coc_native_core::executors::process_lifecycle::{self, settled_status, Outcome as Settled};
use coc_native_core::executors::reply_text::resolve_reply_text;
use coc_native_core::executors::turn_perf;
use coc_native_core::processes::chat_rules;
use coc_native_core::processes::restart_intent::is_stale_restart_error;
use coc_native_core::ralph::grilling;
use coc_native_core::ralph::json::Js;
use coc_native_core::shared_runtime::PROMPT_NOT_DELIVERED_REASON;
use coc_native_core::sqlite::Database;
use coc_native_core::store::tool_output::process_result_text;
use coc_native_core::store::turn_performance::{self, TurnPerformanceRecord};
use coc_native_core::store::{process, process_ops};
use coc_native_core::usage_cost::{conversation_cost_estimate, CostTurn};
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::chat_database::ChatDatabase;
use crate::chat_scripts;
#[cfg(doc)]
use crate::chat_turns::Provider;
use crate::chat_turns::{Ask, Event, Prepared, Prompt, Reply, Settings, Start, Style};
use crate::rpc::{send_event, Upstream};
use crate::turn_goal::{self, GoalChecker, Verdict};
use crate::turn_writes::{write_failed, Finish, Finished, LiveTurn, LiveTurns, TurnWrites};
use crate::turns::Outcome;

/// forge's `USER_STOP_INTERRUPTION_REASON`.
pub const STOPPED: &str = "Stopped by user";
/// What a first turn answers when the model only called tools.
const TOOLS_ONLY: &str = "(Task completed via tool execution — no text response produced)";
/// What a follow-up stores when the model said nothing.
const NO_TEXT: &str = "(No text response)";
const STRICT_RESUME_MISMATCH: &str = "Provider did not resume the stopped SDK session.";
const STRICT_RESUME_FAILED_REASON: &str = "strict-resume-failed";
const STRICT_RESUME_FAILED_MESSAGE: &str = "This stopped chat cannot be continued because the saved SDK session could not be resumed. Start a new chat manually.";
/// Guard decisions a chat keeps (`DANGEROUS_COMMAND_AUDIT_LIMIT`).
const GUARD_DECISIONS: usize = 100;
/// The process fields a store update sends, in forge's order
/// (`PROCESS_FIELDS` of coc-native's `process-store.ts`).
const PROCESS_FIELDS: [&str; 40] = [
    "id",
    "type",
    "promptPreview",
    "fullPrompt",
    "status",
    "startTime",
    "endTime",
    "error",
    "result",
    "resultFilePath",
    "rawStdoutFilePath",
    "metadata",
    "groupMetadata",
    "codeReviewMetadata",
    "discoveryMetadata",
    "codeReviewGroupMetadata",
    "structuredResult",
    "parentProcessId",
    "sdkSessionId",
    "activeProviderSession",
    "backend",
    "workingDirectory",
    "title",
    "customTitle",
    "lastMessagePreview",
    "tokenLimit",
    "currentTokens",
    "systemTokens",
    "toolDefinitionsTokens",
    "conversationTokens",
    "cumulativeTokenUsage",
    "stale",
    "dataFilePath",
    "pendingMessages",
    "pendingAskUser",
    "pendingAskUserAnswer",
    "decisions",
    "lastEventAt",
    "pinnedAt",
    "archived",
];
/// `cumulativeTokenUsage` in the order Node builds it.
const CUMULATIVE_KEYS: [&str; 14] = [
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "totalTokens",
    "turnCount",
    "cost",
    "actualUsdCost",
    "duration",
    "tokenLimit",
    "currentTokens",
    "systemTokens",
    "toolDefinitionsTokens",
    "conversationTokens",
];

/// What the settings say, for the writes.
#[derive(Clone, Default)]
struct Picked {
    provider: String,
    mode: String,
    model: Option<String>,
    effort: Option<String>,
    /// The session a stopped chat's continuation must resume.
    strict: Option<String>,
}

impl Picked {
    fn from(settings: &Settings) -> Self {
        Self {
            provider: settings.provider.clone(),
            mode: settings.chat_mode.clone(),
            model: settings.model.clone(),
            effort: settings.reasoning_effort.clone(),
            strict: settings.session_id.clone().filter(|_| settings.strict_resume),
        }
    }
}

/// What the provider's reports change while it runs.
#[derive(Default)]
struct Moving {
    /// The provider segment a new session began.
    segment: Option<String>,
    /// A strict resume's provider reported another session.
    mismatch: bool,
    /// The first write that failed while the provider ran.
    failure: Option<String>,
}

/// One turn's end, from its start. See the module doc for the order of calls.
pub struct TurnEnd {
    live: Arc<LiveTurn>,
    turns: LiveTurns,
    /// What the turn writes; the error when its start could not be read.
    ending: Result<Ending, String>,
}

/// A turn whose chat was read at its start.
struct Ending {
    database: Database,
    node: Upstream,
    live: Arc<LiveTurn>,
    process: String,
    start: Start,
    task_type: String,
    /// The performance row's `kind`.
    kind: String,
    workspace: Option<String>,
    /// The chat's provider session when the turn started.
    binding: Js,
    /// `conversationTurns.length` when the turn started.
    turn_count: f64,
    /// The index the reply's events name.
    running_index: f64,
    /// The performance row's `turnIndex` of a follow-up.
    ordinal: usize,
    /// The user turn a style is recorded on (coc's `styleTurnIndex`).
    style_turn: Option<f64>,
    /// The automation that sent a follow-up.
    turn_source: Js,
    /// Set by [`TurnEnd::end`].
    picked: Picked,
    /// The provider segment the reply belongs to, once known; set by
    /// [`TurnEnd::end`].
    segment: Option<String>,
    started_at: i64,
    enqueued_at: Option<f64>,
    /// When the turn itself began and ended, when scripts ran around it.
    within: Option<(i64, i64)>,
    /// What came before the turn failed, so there was none.
    skipped: bool,
    moving: Mutex<Moving>,
    /// The Ralph session whose goal this chat is an interview for.
    interview: Option<Interview>,
}

/// The chat of a Ralph interview.
struct Interview {
    data_dir: String,
    workspace: String,
    session: String,
}

impl Interview {
    /// The interview that a chat with this `metadata` is.
    fn of(metadata: &Js, chats: &ChatDatabase) -> Option<Self> {
        let ralph = metadata.prop("ralph");
        if !ralph.prop("phase").strict_eq(&Js::str("grilling")) {
            return None;
        }
        Some(Self {
            data_dir: chats.data_dir()?.to_string_lossy().into_owned(),
            workspace: text_of(&metadata.prop("workspaceId"))?,
            session: text_of(&ralph.prop("sessionId")).filter(|id| !id.is_empty())?,
        })
    }
}

/// Tool calls as they are stored: none is no list.
fn some_calls(calls: Vec<Js>) -> Option<Js> {
    (!calls.is_empty()).then_some(Js::Arr(calls))
}

pub(crate) fn now_iso() -> Js {
    Js::Str(iso_from_millis(now_millis()))
}

fn js(value: &Value) -> Js {
    Js::from_value(value)
}

pub(crate) fn to_value(value: &Js) -> Value {
    value.stringify().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null)
}

fn opt_str(value: &Option<String>) -> Js {
    Js::opt_str(value.as_deref())
}

pub(crate) fn text_of(value: &Js) -> Option<String> {
    match value {
        Js::Str(text) => Some(text.clone()),
        _ => None,
    }
}

/// The session that continues the chat, as coc's `readActiveProviderSession`.
pub(crate) fn active_session(head: &Js) -> Result<Js, String> {
    chat_rules::run(&Js::obj(vec![
        ("op", Js::str("activeSession")),
        ("stored", head.prop("activeProviderSession")),
        ("provider", head.prop("metadata").prop("provider")),
        ("sessionId", head.prop("sdkSessionId")),
    ]))
}

/// Runs a database step off the async threads; a failure names the switch.
pub(crate) async fn blocking<T: Send + 'static>(
    database: &Database,
    what: &'static str,
    step: impl FnOnce(&Database) -> coc_native_core::sqlite::Result<T> + Send + 'static,
) -> Result<T, String> {
    let database = database.clone();
    match tokio::task::spawn_blocking(move || step(&database)).await {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(error)) => Err(write_failed(what, error)),
        Err(error) => Err(write_failed(what, error)),
    }
}

/// A process update as forge's store sends it: its fields in
/// [`PROCESS_FIELDS`] order, and the keys, `undefined` ones too.
pub(crate) fn ordered(mut fields: Vec<(&'static str, Js)>) -> (String, Vec<String>) {
    fields.sort_by_key(|(key, _)| PROCESS_FIELDS.iter().position(|known| known == key));
    let keys = fields.iter().map(|(key, _)| (*key).to_owned()).collect();
    (Js::obj(fields).stringify().unwrap_or_else(|| "{}".to_owned()), keys)
}

/// `{...metadata, ...patch}`.
pub(crate) fn spread(metadata: &Js, patch: Vec<(&str, Js)>) -> Js {
    match metadata {
        Js::Obj(_) => metadata.spread(patch),
        _ => Js::obj(patch),
    }
}

/// The session and cumulative token fields a finished turn writes
/// (`finishedTurnTokenUpdates`, `buildSessionTokenUpdates` with
/// `buildCumulativeTokenUsage`), the totals in Node's key order.
pub(crate) fn token_updates(current: &Js, usage: Option<&Value>) -> Vec<(&'static str, Js)> {
    let current = to_value(current);
    let made = process_lifecycle::token_updates(Some(&current), usage);
    let mut out = Vec::new();
    for key in [
        "tokenLimit",
        "currentTokens",
        "systemTokens",
        "toolDefinitionsTokens",
        "conversationTokens",
    ] {
        if let Some(value) = made.get(key) {
            out.push((key, js(value)));
        }
    }
    if let Some(Value::Object(totals)) = made.get("cumulativeTokenUsage") {
        let ordered = match usage {
            Some(_) => Js::obj(
                CUMULATIVE_KEYS
                    .iter()
                    .filter_map(|key| totals.get(*key).map(|value| (*key, js(value))))
                    .collect(),
            ),
            None => current_cumulative(&current),
        };
        out.push(("cumulativeTokenUsage", ordered));
    }
    out
}

fn current_cumulative(current: &Value) -> Js {
    js(&current["cumulativeTokenUsage"])
}

/// coc's `buildLiveConversationCostEstimate`.
fn cost_estimate(head: &Js, turns: &Js) -> Js {
    if !head.prop("cumulativeTokenUsage").truthy() {
        return Js::Undef;
    }
    let model = match head.prop("metadata").prop("model") {
        Js::Str(model) if !model.trim().is_empty() => Some(model.trim().to_owned()),
        _ => None,
    };
    let Js::Arr(turns) = turns else { return Js::Undef };
    let count = |usage: &Js, key: &str| match usage.prop(key) {
        Js::Num(n) => n,
        _ => f64::NAN,
    };
    let costed: Vec<CostTurn> = turns
        .iter()
        .map(|turn| {
            let usage = turn.prop("tokenUsage");
            CostTurn {
                role: turn.prop("role").js_string(),
                model: text_of(&turn.prop("model")),
                token_usage: matches!(usage, Js::Obj(_)).then(|| TokenUsage {
                    input_tokens: count(&usage, "inputTokens"),
                    output_tokens: count(&usage, "outputTokens"),
                    cache_read_tokens: count(&usage, "cacheReadTokens"),
                    cache_write_tokens: count(&usage, "cacheWriteTokens"),
                    total_tokens: count(&usage, "totalTokens"),
                    cost: None,
                    actual_usd_cost: match usage.prop("actualUsdCost") {
                        Js::Num(n) => Some(n),
                        _ => None,
                    },
                    estimated_usd_cost: None,
                    displayed_usd_cost: None,
                    displayed_usd_cost_source: None,
                    cost_breakdown: None,
                    pricing_source: None,
                    pricing_unavailable: None,
                    duration: None,
                    turn_count: count(&usage, "turnCount"),
                    token_limit: None,
                    current_tokens: None,
                    system_tokens: None,
                    tool_definitions_tokens: None,
                    conversation_tokens: None,
                }),
            }
        })
        .collect();
    let Some(cost) = conversation_cost_estimate(&costed, model.as_deref()) else {
        return Js::Undef;
    };
    let source = cost.displayed_usd_cost_source.map(|source| match source {
        AgentCostSource::Native => "native",
        AgentCostSource::Estimated => "estimated",
        AgentCostSource::Mixed => "mixed",
    });
    let parts = &cost.cost_breakdown;
    Js::obj(vec![
        ("estimatedUsdCost", Js::Num(cost.estimated_usd_cost)),
        (
            "costBreakdown",
            Js::obj(vec![
                ("inputUsd", Js::Num(parts.input_usd)),
                ("cachedInputUsd", Js::Num(parts.cached_input_usd)),
                ("cacheWriteUsd", Js::Num(parts.cache_write_usd)),
                ("outputUsd", Js::Num(parts.output_usd)),
            ]),
        ),
        ("unpricedTurnCount", Js::Num(cost.unpriced_turn_count)),
        ("pricingUnavailable", Js::Bool(cost.pricing_unavailable)),
        ("actualUsdCost", Js::opt_num(cost.actual_usd_cost)),
        ("displayedUsdCost", Js::opt_num(cost.displayed_usd_cost)),
        ("displayedUsdCostSource", Js::opt_str(source)),
        ("pricingSource", Js::opt_str(cost.pricing_source.as_deref())),
    ])
}

/// A new provider segment's id (`seg-<base36 time>-<8 base36>`).
fn segment_id() -> String {
    fn base36(mut n: u128) -> String {
        let digits = b"0123456789abcdefghijklmnopqrstuvwxyz";
        let mut out = Vec::new();
        loop {
            out.push(digits[(n % 36) as usize]);
            n /= 36;
            if n == 0 {
                break;
            }
        }
        out.reverse();
        String::from_utf8(out).unwrap_or_default()
    }
    let random = u128::from(rand_u64()) % 36u128.pow(8);
    format!("seg-{}-{:0>8}", base36(now_millis().max(0) as u128), base36(random))
}

fn rand_u64() -> u64 {
    let mut bytes = [0u8; 8];
    // The id only has to differ from the chat's other segments.
    let _ = getrandom::getrandom(&mut bytes);
    u64::from_le_bytes(bytes)
}

/// A `/goal` round's reply merged into the turn's (`mergeRound`).
fn merge_round(total: Option<Reply>, round: Reply) -> Reply {
    let Some(total) = total else { return round };
    let texts: Vec<&str> = [total.text.as_str(), round.text.as_str()]
        .into_iter()
        .filter(|t| !t.trim().is_empty())
        .collect();
    Reply {
        error: round.error,
        text: texts.join("\n\n"),
        usage: turn_goal::add_usage(total.usage.as_ref(), round.usage.as_ref()),
        session_id: round.session_id.or(total.session_id),
        model: round.model.or(total.model),
        user_message_event_id: total.user_message_event_id,
        // A list even when no round has any, as in Node.
        tool_calls: Some(
            [total.tool_calls, round.tool_calls].into_iter().flatten().flatten().collect(),
        ),
    }
}

/// The tool calls of a turn.
fn made_calls(reply: &Reply, live: &LiveTurn) -> Option<Js> {
    match &reply.tool_calls {
        Some(calls) => Some(Js::Arr(calls.clone())),
        None => some_calls(live.tool_calls(0)),
    }
}

/// What a first turn answers.
fn response_text(reply: &Reply, calls: Option<&Js>) -> String {
    let calls = calls.map(to_value);
    let text = resolve_reply_text(Some(&json!(reply.text)), calls.as_ref());
    if text.is_empty() {
        TOOLS_ONLY.to_owned()
    } else {
        text
    }
}

/// Where a `/goal` turn is, shared with the stop watcher.
#[derive(Default)]
struct GoalState {
    round: u32,
    ended: bool,
}

/// Removes a file or folder the turn made for itself, as Node's cleanups do:
/// one that is gone already, or will not go, is left be.
fn remove(path: &str) {
    let path = std::path::Path::new(path);
    let _ = if path.is_dir() { std::fs::remove_dir_all(path) } else { std::fs::remove_file(path) };
}

impl TurnEnd {
    /// The turn starts, before its settings are picked: its live turn begins
    /// and the chat as it is now is read; a follow-up's chat is marked running
    /// first, as the lifecycle runner does. `enqueued_at` (epoch ms) is when
    /// a first turn's task was queued, for the performance row's queue wait;
    /// neither [`Ask`] nor [`crate::turns::Turn`] carries it.
    ///
    /// When the chat can't be read, [`TurnEnd::failed`] says why: the runner
    /// goes straight to [`TurnEnd::end`], which fails the attempt with it
    /// and writes nothing more.
    pub async fn begin(
        chats: &ChatDatabase,
        node: &Upstream,
        ask: &Ask,
        enqueued_at: Option<f64>,
    ) -> Self {
        let live = chats.live_turns().begin(&ask.turn.process_id);
        live.set_waiting(chat_scripts::any(ask));
        let ending = Ending::begin(chats, node, ask, enqueued_at, &live).await;
        if let Ok(ending) = &ending {
            live.publish_suggestions(ending.running_index);
        }
        Self { live, turns: chats.live_turns().clone(), ending }
    }

    /// Why the turn can't be written, when its start could not be read.
    pub fn failed(&self) -> Option<&str> {
        self.ending.as_ref().err().map(String::as_str)
    }

    /// Scripts ran around the turn: its performance is what it did between
    /// `began` and `ended` (epoch ms).
    pub fn ran_within(&mut self, began: i64, ended: i64) {
        if let Ok(ending) = &mut self.ending {
            ending.within = Some((began, ended));
        }
    }

    /// The turn will not run: there is no performance to store.
    pub fn skip(&mut self) {
        if let Ok(ending) = &mut self.ending {
            ending.skipped = true;
        }
    }

    /// A first turn's answer as the chat shows it.
    pub fn response(&self, reply: &Reply) -> String {
        response_text(reply, made_calls(reply, &self.live).as_ref())
    }

    /// The live turn the provider writes its text and tools into, and steered
    /// messages go into ([`LiveTurn::steer`]).
    pub fn live(&self) -> &Arc<LiveTurn> {
        &self.live
    }

    /// What the provider reported, as Node's callbacks take it, in the order
    /// it came: [`Event::Session`] (`onSessionCreated`), [`Event::Usage`]
    /// (`buildMidTurnTokenUsageHandler`), [`Event::Compaction`]
    /// (`buildCompactionHandler`), [`Event::Guarded`]
    /// (`recordDangerousCommandDecision`) and [`Event::BackgroundTasks`],
    /// which stores the reply once only its tasks go on. The runner hands
    /// that one and the other events to Node; the others are ignored here. A
    /// failed write fails the turn at its end, but for the streaming reply's.
    pub async fn event(&self, turn: &Prepared, event: Event) {
        let Ok(ending) = &self.ending else { return };
        let done = match event {
            Event::Session(id) => ending.session(&turn.settings, id).await,
            Event::Usage(usage) => {
                ending.usage(&js(&usage));
                Ok(())
            }
            Event::Compaction(compaction) => {
                if self.live.keyed("compaction", "compaction", js(&compaction), true) {
                    ending.flush().await;
                }
                Ok(())
            }
            Event::Guarded(record) => ending.guarded(js(&record)).await,
            // The reply is complete but the turn stays open for the tasks, and
            // no more text may come to store it: any read until then sees all.
            Event::BackgroundTasks(tasks)
                if tasks["agentIdle"] == true
                    && tasks["backgroundTotalActive"].as_f64() > Some(0.0) =>
            {
                ending.flush().await;
                Ok(())
            }
            Event::BackgroundTasks(_) | Event::Tools(_) | Event::SignIn(_) => Ok(()),
        };
        ending.note_failure(done);
    }

    /// Node's `runGoalRounds` for a `/goal` message
    /// (`turn_goal::parse_command` of [`Ask::text`] gives `condition`):
    /// `round` runs the provider once on the turn it is given, as for any
    /// other turn (its events to [`TurnEnd::event`], steering served), and
    /// answers its reply. Rounds go on until the checker says met or
    /// impossible, a round fails, two checks in a row fail, or `cancel`
    /// fires. Each check is a `goal-check` item in the reply. Answers the
    /// rounds' reply merged, for [`TurnEnd::end`].
    pub async fn goal<F, Fut>(
        &self,
        turn: &Prepared,
        condition: &str,
        checker: &dyn GoalChecker,
        cancel: &CancellationToken,
        mut round: F,
    ) -> Reply
    where
        F: FnMut(Prepared) -> Fut,
        Fut: Future<Output = Reply>,
    {
        let ending = match &self.ending {
            Ok(ending) => ending,
            Err(error) => return Reply { error: Some(error.clone()), ..Reply::default() },
        };
        let state = Arc::new(Mutex::new(GoalState { round: 1, ended: false }));
        // A stop writes "Goal stopped" at once, not when the round returns.
        let watcher = {
            let (state, live, cancel, database) = (
                Arc::clone(&state),
                Arc::clone(&self.live),
                cancel.clone(),
                ending.database.clone(),
            );
            tokio::spawn(async move {
                cancel.cancelled().await;
                let round = {
                    let mut state = state.lock().unwrap_or_else(PoisonError::into_inner);
                    if state.ended {
                        return;
                    }
                    state.ended = true;
                    state.round
                };
                if live.keyed(
                    "goal-check",
                    "goalCheck",
                    turn_goal::check_event(round, "error", None),
                    false,
                ) {
                    let _ = live.flush(database, true).await;
                }
            })
        };
        let mut next = turn.clone();
        next.prompt.prompt = turn_goal::rewrite_prompt(&turn.prompt.prompt);
        let mut total: Option<Reply> = None;
        let mut rounds: Vec<String> = Vec::new();
        let mut previous: Option<String> = None;
        let mut failures = 0;
        let mut number: u32 = 1;
        let ended = loop {
            state.lock().unwrap_or_else(PoisonError::into_inner).round = number;
            let mark = self.live.mark();
            let mut reply = round(next.clone()).await;
            if reply.error.is_some() {
                break merge_round(total.take(), reply);
            }
            let calls = self.live.tool_calls(mark);
            let description = turn_goal::describe_round(number, &reply.text, &calls);
            if reply.tool_calls.is_none() && !calls.is_empty() {
                reply.tool_calls = Some(calls);
            }
            let merged = merge_round(total.take(), reply);
            if cancel.is_cancelled() {
                break merged;
            }
            rounds.push(description);
            ending.goal_check(&state, number, "checking", None).await;
            let prompt = turn_goal::check_prompt(
                condition,
                &turn_goal::transcript(&rounds, turn_goal::TRANSCRIPT_MAX),
                previous.as_deref(),
            );
            let checked = tokio::select! {
                checked = checker.check(&prompt) => Some(checked),
                () = cancel.cancelled() => None,
            };
            let Some(checked) = checked else { break merged };
            let parsed = match &checked {
                Ok(answer) => {
                    failures = 0;
                    turn_goal::parse_verdict(answer)
                }
                Err(error) => {
                    failures += 1;
                    if failures >= turn_goal::MAX_CHECK_FAILURES {
                        let why = if error.is_empty() { "no answer" } else { error.as_str() };
                        let reason = format!("The goal check failed: {why}");
                        ending.goal_check(&state, number, "error", Some(&reason)).await;
                        break merged;
                    }
                    None
                }
            };
            let (verdict, reason) = parsed.unwrap_or((
                Verdict::NotMet,
                "The check gave no verdict; keep working and show the evidence.".to_owned(),
            ));
            ending.goal_check(&state, number, verdict.phase(), Some(&reason)).await;
            if verdict != Verdict::NotMet {
                break merged;
            }
            next.prompt.prompt = turn_goal::continuation(condition, &reason);
            next.settings.attachments.clear();
            next.settings.strict_resume = false;
            if let Value::Object(payload) = &mut next.ask.payload {
                // Not `enqueue` either, which no mode at all would mean.
                payload.insert("deliveryMode".into(), Value::Null);
            }
            if let Some(session) = merged.session_id.clone() {
                next.settings.session_id = Some(session);
            }
            previous = Some(reason);
            total = Some(merged);
            number += 1;
        };
        if cancel.is_cancelled() {
            // What the stop writes comes before the final reply.
            let _ = watcher.await;
        } else {
            watcher.abort();
        }
        ended
    }

    /// The turn is over: called once, also when its settings or prompt could
    /// not be made (`settings` / `prompt` then `None`, and `reply` has only
    /// the error). Settle every steered message's [`crate::turn_writes::Place`]
    /// before. Writes what Node writes when a turn ends: the final turn, the
    /// chat's status, result, session, token totals and metadata (the chat's
    /// style once the model answered), the `turn_performance` row, and the
    /// live `token-usage` and `complete` events; removes the turn's saved
    /// attachments and pasted message; and answers the queue's [`Outcome`].
    pub async fn end(
        self,
        settings: Option<&Settings>,
        prompt: Option<&Prompt>,
        reply: Reply,
        cancelled: bool,
    ) -> Outcome {
        let TurnEnd { live, turns, ending } = self;
        // coc's `settleSteering`: no more steering.
        live.close_steering();
        let outcome = match ending {
            Err(error) => {
                if cancelled {
                    Outcome::Cancelled
                } else {
                    Outcome::Failed(error)
                }
            }
            Ok(mut ending) => {
                if let Some(settings) = settings {
                    ending.picked = Picked::from(settings);
                }
                let mut moving = std::mem::take(&mut *ending.moving());
                ending.segment = moving.segment.take().or_else(|| {
                    // A follow-up that resumes the chat's session stays in
                    // its segment.
                    let resumes = settings.is_some_and(|s| s.session_id.is_some());
                    (ending.start != Start::First && resumes)
                        .then(|| text_of(&ending.binding.prop("segmentId")))
                        .flatten()
                });
                // Node keeps no goal of a first turn that failed.
                let keeps_goal = ending.start != Start::First || reply.error.is_none();
                let mut outcome = match (settings, prompt) {
                    (Some(_), Some(prompt)) => {
                        ending.finish(reply, prompt.style.as_ref(), moving, cancelled).await
                    }
                    _ => {
                        let message = reply
                            .error
                            .unwrap_or_else(|| "The turn could not be prepared.".to_owned());
                        ending.fail_before_start(message, cancelled).await
                    }
                };
                if keeps_goal {
                    if let Err(error) = ending.keep_goal().await {
                        outcome = Outcome::Failed(error);
                    }
                }
                ending.changed().await;
                outcome
            }
        };
        turns.end(&live);
        if let Some(dir) = settings.and_then(|s| s.attachments_dir.as_deref()) {
            remove(dir);
        }
        if let Some(file) = prompt.and_then(|p| p.paste_file.as_deref()) {
            remove(file);
        }
        outcome
    }
}

impl Ending {
    async fn begin(
        chats: &ChatDatabase,
        node: &Upstream,
        ask: &Ask,
        enqueued_at: Option<f64>,
        live: &Arc<LiveTurn>,
    ) -> Result<Self, String> {
        let database = TurnWrites::database(chats)?;
        let started_at = now_millis();
        let process = ask.turn.process_id.clone();
        let first = ask.start == Start::First;
        if !first {
            let (json, keys) = ordered(vec![("status", Js::str("running"))]);
            let id = process.clone();
            blocking(&database, "mark the chat running", move |db| {
                process_ops::update_process_json(db, &id, &json, &keys)
            })
            .await?;
            send_event(node, "chat-changed", &json!({ "chatId": process, "change": "updated" }))
                .await;
        }
        let id = process.clone();
        let (head, turns) = blocking(&database, "read the chat", move |db| {
            Ok((
                process_ops::get_process_head_json(db, &id, false)?,
                process_ops::get_turns_json(db, &id)?,
            ))
        })
        .await?;
        let head = head
            .and_then(|head| Js::parse(&head))
            .ok_or_else(|| format!("Process not found: {process}"))?;
        let listed: Value = serde_json::from_str(&turns).unwrap_or(Value::Array(Vec::new()));
        let list = listed.as_array().cloned().unwrap_or_default();
        let next =
            list.iter().filter_map(|turn| turn["turnIndex"].as_f64()).fold(-1.0, f64::max) + 1.0;
        let metadata = head.prop("metadata");
        let workspace = text_of(&metadata.prop("workspaceId"))
            .or_else(|| ask.payload["workspaceId"].as_str().map(str::to_owned))
            .or_else(|| Some(ask.turn.repo_id.clone()).filter(|id| !id.is_empty()));
        let kind = if first {
            ask.turn.task_type.clone()
        } else {
            text_of(&metadata.prop("type"))
                .or_else(|| text_of(&head.prop("type")))
                .unwrap_or_default()
        };
        let binding = active_session(&head)?;
        let turn_source = match first {
            true => Js::Undef,
            false => match chat_rules::run(&Js::obj(vec![
                ("op", Js::str("automationSource")),
                ("context", js(&ask.payload["context"])),
            ]))? {
                Js::Null => Js::Undef,
                source => source,
            },
        };
        // The lifecycle runner records a first turn's style on the chat's
        // last turn; a follow-up on its cut-off turn, or its last user turn.
        let style_turn = match first {
            true => list.last().and_then(|turn| turn["turnIndex"].as_f64()),
            false => ask.payload["historyCutoffTurnIndex"].as_f64().or_else(|| {
                list.iter()
                    .rev()
                    .find(|turn| turn["role"] == "user")
                    .and_then(|turn| turn["turnIndex"].as_f64())
            }),
        };
        Ok(Self {
            database,
            node: node.clone(),
            live: Arc::clone(live),
            process,
            start: ask.start,
            task_type: ask.turn.task_type.clone(),
            kind,
            workspace,
            binding,
            turn_count: list.len() as f64,
            running_index: if first { 1.0 } else { next },
            ordinal: turn_perf::assistant_response_ordinal(Some(&listed)),
            style_turn,
            turn_source,
            picked: Picked::default(),
            segment: None,
            started_at,
            enqueued_at: if first { enqueued_at } else { None },
            within: None,
            skipped: false,
            moving: Mutex::default(),
            interview: Interview::of(&metadata, chats),
        })
    }

    fn moving(&self) -> std::sync::MutexGuard<'_, Moving> {
        self.moving.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn note_failure(&self, result: Result<(), String>) {
        if let Err(error) = result {
            self.moving().failure.get_or_insert(error);
        }
    }

    /// Node's store announces each write of the chat: its pages read it again.
    async fn changed(&self) {
        let body = json!({ "chatId": self.process, "change": "updated" });
        send_event(&self.node, "chat-changed", &body).await;
    }

    async fn update(&self, fields: Vec<(&'static str, Js)>) -> Result<(), String> {
        let (json, keys) = ordered(fields);
        let id = self.process.clone();
        let captured = blocking(&self.database, "store the chat", move |db| {
            db.transaction(|| {
                process_ops::update_process_json(db, &id, &json, &keys)?;
                Ok(crate::thread_runs::capture_or_log(db, &id))
            })
        })
        .await?;
        if captured {
            self.live.thread_run_saved();
        }
        Ok(())
    }

    /// Stores what differs between `next` and the `metadata` it was made from:
    /// Node writes to it during a turn too.
    async fn change_metadata(&self, metadata: &Js, next: Js) -> Result<(), String> {
        let (json, keys) = ordered(vec![("metadata", next)]);
        let id = self.process.clone();
        let made_from = metadata.stringify().unwrap_or_default();
        blocking(&self.database, "store the chat", move |db| {
            process_ops::change_process_json(db, &id, &json, &keys, &made_from).map(|_| ())
        })
        .await
    }

    async fn head(&self) -> Result<Js, String> {
        let id = self.process.clone();
        let head = blocking(&self.database, "read the chat", move |db| {
            process_ops::get_process_head_json(db, &id, false)
        })
        .await?;
        Ok(head.and_then(|head| Js::parse(&head)).unwrap_or(Js::Undef))
    }

    async fn flush(&self) {
        self.live.store_if(true, self.database.clone()).await;
    }

    /// The goal an interview's reply wrote is kept with its session, and one
    /// that no longer holds is dropped (Node's `reconcileRalphGoal`).
    async fn keep_goal(&self) -> Result<(), String> {
        let Some(interview) = &self.interview else { return Ok(()) };
        let id = self.process.clone();
        let chat = blocking(&self.database, "read the chat", move |db| {
            process_ops::get_process_json(db, &id)
        })
        .await?;
        let Some(chat) = chat.and_then(|chat| Js::parse(&chat)) else { return Ok(()) };
        let metadata = chat.prop("metadata");
        let (repo, session) = (Js::str(&*interview.workspace), Js::str(&*interview.session));
        if !metadata.prop("workspaceId").strict_eq(&repo)
            || !metadata.prop("ralph").prop("sessionId").strict_eq(&session)
        {
            return Ok(());
        }
        let op = Js::obj(vec![
            ("op", Js::str("reconcile")),
            ("ws", repo),
            ("sid", session),
            ("process", chat),
        ]);
        let data_dir = interview.data_dir.clone();
        let kept = tokio::task::spawn_blocking(move || grilling::run(&data_dir, &op)).await;
        let kept = kept.map_err(|error| error.to_string())?;
        let patch = kept.map_err(|error| error.to_string())?.prop("patch");
        if !patch.truthy() {
            return Ok(());
        }
        let kind = Some(metadata.prop("type")).filter(|kind| !kind.is_nullish());
        let kind = kind.unwrap_or_else(|| Js::str("chat"));
        let mut next = metadata.spread(vec![("type", kind)]);
        for (key, value) in patch.spread_entries() {
            next.set(&key, value);
        }
        self.change_metadata(&metadata, next).await
    }

    /// coc's `buildMidTurnTokenUsageHandler`: streamed only.
    fn usage(&self, usage: &Js) {
        if usage.prop("tokenLimit").is_nullish() && usage.prop("currentTokens").is_nullish() {
            return;
        }
        let mut fields = vec![("type", Js::str("token-usage"))];
        for (from, to) in [
            ("tokenLimit", "sessionTokenLimit"),
            ("currentTokens", "sessionCurrentTokens"),
            ("systemTokens", "sessionSystemTokens"),
            ("toolDefinitionsTokens", "sessionToolTokens"),
            ("conversationTokens", "sessionConversationTokens"),
        ] {
            if !usage.prop(from).is_nullish() {
                fields.push((to, usage.prop(from)));
            }
        }
        self.live.publish(Js::obj(fields));
    }

    /// coc's `onSessionCreated`: the provider session is bound to the chat in
    /// one write, and announced.
    async fn session(&self, settings: &Settings, id: String) -> Result<(), String> {
        let picked = Picked::from(settings);
        if picked.strict.as_ref().is_some_and(|strict| *strict != id) {
            // Strict resume keeps the stopped session; the turn fails at its end.
            self.moving().mismatch = true;
            return Ok(());
        }
        let first = self.start == Start::First;
        let advanced = chat_rules::run(&Js::obj(vec![
            ("op", Js::str("advanceSession")),
            ("current", if first { Js::Undef } else { self.binding.clone() }),
            ("provider", Js::str(picked.provider)),
            ("sessionId", Js::str(id)),
            ("turnIndex", Js::Num(if first { 0.0 } else { self.turn_count })),
            ("now", now_iso()),
            ("segmentId", Js::Str(segment_id())),
        ]))?;
        let binding = advanced.prop("binding");
        self.moving().segment = text_of(&binding.prop("segmentId"));
        self.live.publish(Js::obj(vec![
            ("type", Js::str("provider-session")),
            ("activeProviderSession", binding.clone()),
            ("turnIndex", Js::Num(self.running_index)),
        ]));
        self.update(vec![
            ("activeProviderSession", binding.clone()),
            ("sdkSessionId", binding.prop("sessionId")),
        ])
        .await?;
        self.changed().await;
        Ok(())
    }

    /// coc's `recordDangerousCommandDecision`: the chat keeps its last 100.
    async fn guarded(&self, record: Js) -> Result<(), String> {
        let head = self.head().await?;
        if head == Js::Undef {
            return Ok(());
        }
        let metadata = head.prop("metadata");
        let mut decisions = match metadata.prop("dangerousCommandGuard").prop("decisions") {
            Js::Arr(decisions) => decisions,
            _ => Vec::new(),
        };
        decisions.push(record);
        let keep = decisions.len().saturating_sub(GUARD_DECISIONS);
        let decisions = decisions.split_off(keep);
        let typed = match metadata.prop("type") {
            Js::Undef | Js::Null => Js::str("chat"),
            known => known,
        };
        let mut next = Js::obj(vec![("type", typed)]);
        for (key, value) in metadata.spread_entries() {
            next.set(&key, value);
        }
        next.set("dangerousCommandGuard", Js::obj(vec![("decisions", Js::Arr(decisions))]));
        self.change_metadata(&metadata, next).await?;
        self.changed().await;
        Ok(())
    }

    /// One goal check in the timeline and live (coc's
    /// `buildGoalCheckHandler`), until the goal has ended.
    async fn goal_check(
        &self,
        state: &Mutex<GoalState>,
        round: u32,
        phase: &str,
        reason: Option<&str>,
    ) {
        {
            let mut state = state.lock().unwrap_or_else(PoisonError::into_inner);
            if state.ended {
                return;
            }
            if phase != "checking" && phase != "not_met" {
                state.ended = true;
            }
        }
        if self.live.keyed(
            "goal-check",
            "goalCheck",
            turn_goal::check_event(round, phase, reason),
            false,
        ) {
            self.flush().await;
        }
    }

    /// coc's `recordChatStyle` (`persistChatStyleOnUserTurn`): the style's
    /// block goes before the user's message as stored, and the chat's
    /// `chatStyleContext` says what was applied. As in Node, a failure is
    /// logged and does not fail a turn that has its reply: the block is only
    /// sent again with the next message.
    async fn record_style(&self, style: &Style) {
        if let Err(error) = self.write_style(style).await {
            eprintln!(
                "[coc-server] [ChatStyle] Failed to record the style for {}: {error}",
                self.process
            );
        }
    }

    async fn write_style(&self, style: &Style) -> Result<(), String> {
        let (id, wanted, block) = (self.process.clone(), self.style_turn, style.block.clone());
        let (index, through) = blocking(&self.database, "record the chat's style", move |db| {
            let turns: Value =
                serde_json::from_str(&process_ops::get_turns_json(db, &id)?).unwrap_or_default();
            let turns = turns.as_array().cloned().unwrap_or_default();
            let user = turns.iter().rev().find(|turn| {
                turn["role"] == "user"
                    && wanted.is_none_or(|wanted| turn["turnIndex"].as_f64() == Some(wanted))
            });
            let Some(user) = user else { return Ok(None) };
            let index = user["turnIndex"].as_f64().unwrap_or_default();
            if let Some(block) = &block {
                let content = user["content"].as_str().unwrap_or_default();
                let lead = format!("{block}\n\n");
                if !content.starts_with(&lead) {
                    let with = format!("{lead}{content}");
                    process::update_turn_content(db, &id, index as i64, &with)?;
                }
            }
            let through = turns.last().and_then(|turn| turn["turnIndex"].as_f64());
            Ok(Some((index, through.unwrap_or(index))))
        })
        .await?
        .ok_or_else(|| "Chat style user turn is unavailable".to_owned())?;
        let head = self.head().await?;
        if head == Js::Undef {
            return Err("Chat style process is unavailable".to_owned());
        }
        let metadata = head.prop("metadata");
        let typed = match metadata.prop("type") {
            Js::Undef | Js::Null => Js::str("chat"),
            known => known,
        };
        let context = Js::obj(vec![
            ("style", Js::str(style.name.clone())),
            ("block", opt_str(&style.block)),
            ("turnIndex", Js::Num(index)),
            ("throughTurnIndex", Js::Num(through)),
            ("injectedAt", now_iso()),
        ]);
        let next = spread(&metadata, vec![("type", typed), ("chatStyleContext", context)]);
        self.change_metadata(&metadata, next).await
    }

    /// End the turn the provider ran.
    async fn finish(
        &self,
        mut reply: Reply,
        style: Option<&Style>,
        moving: Moving,
        stopped: bool,
    ) -> Outcome {
        if stopped {
            self.live.settle_stopped();
        }
        if reply.error.is_none() {
            if let Some(failure) = moving.failure {
                reply.error = Some(failure);
            }
        }
        let first = self.start == Start::First;
        if !first && reply.error.is_none() {
            let strict = &self.picked.strict;
            let other = reply.session_id.as_ref().is_some_and(|id| Some(id) != strict.as_ref());
            if strict.is_some() && (moving.mismatch || other) {
                reply.error = Some(STRICT_RESUME_MISMATCH.to_owned());
            }
        }
        if reply.error.is_none() {
            if let Some(style) = style {
                self.record_style(style).await;
            }
        }
        let calls = made_calls(&reply, &self.live);
        let ended = match (first, reply.error.clone()) {
            (true, None) => self.first_done(reply, calls, stopped).await,
            (true, Some(error)) => self.first_failed(error, stopped).await,
            (false, None) => self.follow_up_done(reply, calls, stopped).await,
            (false, Some(error)) => self.follow_up_failed(error, stopped).await,
        };
        ended.unwrap_or_else(Outcome::Failed)
    }

    /// A step before the provider failed (`settleEarlyFailure` for a
    /// follow-up; the lifecycle runner's failure path for a first turn).
    async fn fail_before_start(&self, message: String, stopped: bool) -> Outcome {
        let ended = match self.start {
            Start::First => self.first_failed(message, stopped).await,
            _ => self.early_failure(message, stopped).await,
        };
        ended.unwrap_or_else(Outcome::Failed)
    }

    fn complete(&self, status: &str, duration: Option<i64>) {
        let duration = duration.unwrap_or_else(|| now_millis() - self.started_at);
        self.live.publish(Js::obj(vec![
            ("type", Js::str("complete")),
            ("status", Js::str(status)),
            ("duration", Js::Str(format!("{duration}ms"))),
        ]));
    }

    fn attribution(&self, turn: &mut Vec<(&'static str, Js)>) {
        if !self.picked.provider.is_empty() {
            turn.push(("provider", Js::str(self.picked.provider.clone())));
        }
        if let Some(segment) = &self.segment {
            turn.push(("segmentId", Js::str(segment.clone())));
        }
    }

    /// Store the final turn; `updates` are made from the chat's head, again
    /// when it changed before the write.
    async fn store(
        &self,
        turn: Js,
        updates: Option<&MakeUpdates>,
        filter_streaming: bool,
    ) -> Result<Finished, String> {
        let database = self.database.clone();
        let mut head: Option<String> = None;
        loop {
            let (made, from) = match updates {
                Some(make) => {
                    let current = match head.take() {
                        Some(head) => head,
                        None => {
                            let id = self.process.clone();
                            blocking(&database, "read the chat", move |db| {
                                process_ops::get_process_head_json(db, &id, false)
                            })
                            .await?
                            .ok_or_else(|| format!("Process not found: {}", self.process))?
                        }
                    };
                    let fields = make(&Js::parse(&current).unwrap_or(Js::Undef));
                    (Some(ordered(fields)), Some(current))
                }
                None => (None, None),
            };
            match self
                .live
                .finish(database.clone(), turn.clone(), made, filter_streaming, from)
                .await?
            {
                Finish::Stored(finished) => return Ok(finished),
                Finish::Gone => return Err(format!("Process not found: {}", self.process)),
                Finish::HeadChanged(now) => head = Some(now),
            }
        }
    }

    /// The `turn_performance` row (coc's `settleTurnPerformance`).
    async fn performance(
        &self,
        ordinal: usize,
        model: Option<String>,
        effort: Option<String>,
        usage: Option<&Value>,
        status: &str,
    ) -> Result<(), String> {
        if self.skipped {
            return Ok(());
        }
        let (started, ended) = self.within.unwrap_or_else(|| (self.started_at, now_millis()));
        let mut timing = json!({ "startedAt": started });
        if let Some(enqueued) = self.enqueued_at {
            timing["enqueuedAt"] = json!(enqueued);
        }
        if let Some(first) = self.live.first_output() {
            timing["firstOutputAt"] = json!(first);
        }
        let mut context = json!({
            "turnIndex": ordinal,
            "workspaceId": self.workspace,
            "provider": Some(self.picked.provider.clone()).filter(|p| !p.is_empty()),
            "model": model,
            "effortTier": effort,
            "mode": Some(self.picked.mode.clone()).filter(|m| !m.is_empty()),
            "kind": Some(self.kind.clone()).filter(|k| !k.is_empty()),
            "status": status,
        });
        if let Some(usage) = usage {
            context["tokenUsage"] = usage.clone();
        }
        let event = turn_perf::derive_event(&self.process, &timing, &context, ended as f64);
        let string = |key: &str| event[key].as_str().map(str::to_owned);
        let number = |key: &str| event[key].as_f64();
        let record = TurnPerformanceRecord {
            id: string("id").unwrap_or_default(),
            process_id: self.process.clone(),
            turn_index: ordinal as f64,
            workspace_id: string("workspaceId"),
            provider: string("provider"),
            model: string("model"),
            effort_tier: string("effortTier"),
            mode: string("mode"),
            kind: string("kind"),
            enqueued_at: string("enqueuedAt"),
            started_at: string("startedAt").unwrap_or_default(),
            first_output_at: string("firstOutputAt"),
            ended_at: string("endedAt").unwrap_or_default(),
            ttft_ms: number("ttftMs"),
            queue_wait_ms: number("queueWaitMs"),
            generation_ms: number("generationMs"),
            wall_ms: number("wallMs").unwrap_or_default(),
            input_tokens: number("inputTokens"),
            output_tokens: number("outputTokens"),
            total_tokens: number("totalTokens"),
            tps_generation: number("tpsGeneration"),
            tps_wall: number("tpsWall"),
            status: status.to_owned(),
        };
        blocking(&self.database, "store the turn's performance", move |db| {
            turn_performance::ensure_turn_performance_table(db)?;
            turn_performance::record_turn(db, &record)
        })
        .await
    }

    async fn ordinal_now(&self) -> Result<usize, String> {
        let id = self.process.clone();
        let turns = blocking(&self.database, "read the chat", move |db| {
            process_ops::get_turns_json(db, &id)
        })
        .await?;
        let turns: Value = serde_json::from_str(&turns).unwrap_or(Value::Null);
        Ok(turn_perf::assistant_response_ordinal(Some(&turns)))
    }

    /// The live `token-usage` event of a finished turn (`emitTurnTokenUsage`).
    async fn token_usage(&self, finished: &Finished, usage: Option<&Value>) -> Result<(), String> {
        let Some(usage) = usage else { return Ok(()) };
        let usage = js(usage);
        let head = self.head().await?;
        // Cost is computed only for a usage event, after finish committed.
        let id = self.process.clone();
        let turns = blocking(&self.database, "read turns for cost", move |db| {
            process_ops::get_turns_json(db, &id)
        })
        .await?;
        let turns = Js::parse(&turns).unwrap_or(Js::Undef);
        let mut fields = vec![
            ("type", Js::str("token-usage")),
            ("turnIndex", Js::Num(finished.turn_index as f64)),
            ("tokenUsage", usage.clone()),
        ];
        if head.prop("cumulativeTokenUsage").truthy() {
            fields.push(("cumulativeTokenUsage", head.prop("cumulativeTokenUsage")));
        }
        if head != Js::Undef {
            fields.push(("conversationCostEstimate", cost_estimate(&head, &turns)));
        }
        fields.push(("sessionTokenLimit", usage.prop("tokenLimit")));
        fields.push(("sessionCurrentTokens", usage.prop("currentTokens")));
        for (from, to) in [
            ("systemTokens", "sessionSystemTokens"),
            ("toolDefinitionsTokens", "sessionToolTokens"),
            ("conversationTokens", "sessionConversationTokens"),
        ] {
            if !usage.prop(from).is_nullish() {
                fields.push((to, usage.prop(from)));
            }
        }
        self.live.publish(Js::obj(fields));
        Ok(())
    }

    /// A first turn that answered: `ChatBaseExecutor.execute`'s success path,
    /// then the lifecycle runner's.
    async fn first_done(
        &self,
        reply: Reply,
        calls: Option<Js>,
        stopped: bool,
    ) -> Result<Outcome, String> {
        let effective = reply.model.clone().or_else(|| self.picked.model.clone());
        let ordinal = self.ordinal_now().await?;
        self.performance(
            ordinal,
            effective.clone(),
            self.picked.effort.clone(),
            reply.usage.as_ref(),
            "completed",
        )
        .await?;
        let response = response_text(&reply, calls.as_ref());
        let (_, timeline) = self.live.reply();
        let suggestions = self.live.suggestions().unwrap_or(Js::Undef);
        let usage = reply.usage.as_ref().map(js).unwrap_or(Js::Undef);
        let mut result = vec![
            ("response", Js::str(response.clone())),
            ("sessionId", opt_str(&reply.session_id)),
            ("toolCalls", calls.clone().unwrap_or(Js::Undef)),
            ("timeline", Js::Arr(timeline.clone())),
            ("pendingSuggestions", suggestions.clone()),
            ("tokenUsage", usage.clone()),
            ("effectiveModel", opt_str(&effective)),
        ];
        self.attribution(&mut result);
        let result = Js::obj(result);
        let result_json = result.stringify().unwrap_or_else(|| "{}".to_owned());

        let user_stopped = stopped || self.head().await?.prop("status") == Js::str("cancelling");
        let mut turn = vec![("role", Js::str("assistant")), ("content", Js::str(response))];
        if user_stopped {
            turn.extend([
                ("interrupted", Js::Bool(true)),
                ("interruptionReason", Js::str(STOPPED)),
            ]);
        }
        turn.extend([
            ("timestamp", now_iso()),
            ("turnIndex", Js::Num(0.0)),
            ("toolCalls", calls.clone().unwrap_or(Js::Undef)),
            ("timeline", Js::Arr(timeline)),
            ("suggestions", suggestions),
        ]);
        if let Some(model) = &effective {
            turn.push(("model", Js::str(model.clone())));
        }
        if usage != Js::Undef {
            turn.push(("tokenUsage", usage));
        }
        self.attribution(&mut turn);
        let task_type = self.task_type.clone();
        let session = reply.session_id.clone();
        let usage_value = reply.usage.clone();
        let result_text = process_result_text(&result_json);
        let make = move |current: &Js| -> Vec<(&'static str, Js)> {
            let Some(status) = settled_status(
                Settled::Success,
                text_of(&current.prop("status")).as_deref(),
                stopped,
            ) else {
                return Vec::new();
            };
            let metadata = current.prop("metadata");
            let typed = match metadata.prop("type") {
                Js::Undef | Js::Null => Js::str(task_type.clone()),
                known => known,
            };
            let model = match &effective {
                Some(model) => Js::str(model.clone()),
                None => metadata.prop("model"),
            };
            let mut fields = vec![("status", Js::str(status)), ("endTime", now_iso())];
            if status == "completed"
                && is_stale_restart_error(text_of(&current.prop("error")).as_deref())
            {
                fields.push(("error", Js::Null));
            }
            fields.push(("result", Js::str(result_text.clone())));
            if let Some(session) = &session {
                fields.push(("sdkSessionId", Js::str(session.clone())));
            }
            fields.push(("metadata", spread(&metadata, vec![("type", typed), ("model", model)])));
            fields.extend(token_updates(current, usage_value.as_ref()));
            fields
        };
        let finished = self.store(Js::obj(turn), Some(&make), true).await?;
        self.token_usage(&finished, reply.usage.as_ref()).await?;
        let status = text_of(&self.head().await?.prop("status"));
        if !status.as_deref().is_some_and(process_lifecycle::is_terminal_status) {
            let final_status =
                if status.as_deref() == Some("cancelled") { "cancelled" } else { "completed" };
            self.complete(final_status, None);
        }
        Ok(if stopped { Outcome::Cancelled } else { Outcome::Done(Some(result_json)) })
    }

    /// A first turn that failed: the executor keeps what streamed, the
    /// lifecycle runner settles the status.
    async fn first_failed(&self, message: String, stopped: bool) -> Result<Outcome, String> {
        let ordinal = self.ordinal_now().await?;
        let status = if stopped { "cancelled" } else { "errored" };
        self.performance(
            ordinal,
            self.picked.model.clone(),
            self.picked.effort.clone(),
            None,
            status,
        )
        .await?;
        let (content, timeline) = self.live.reply();
        let partial = !content.is_empty() || !timeline.is_empty();
        if partial || stopped {
            let content = match (content.is_empty(), stopped) {
                (false, _) => content,
                (true, true) => String::new(),
                (true, false) => format!("Error: {message}"),
            };
            let mut turn = vec![
                ("role", Js::str("assistant")),
                ("content", Js::str(content)),
                ("timestamp", now_iso()),
                ("turnIndex", Js::Num(0.0)),
                ("timeline", Js::Arr(timeline)),
                ("interrupted", Js::Bool(true)),
                ("interruptionReason", Js::str(if stopped { STOPPED } else { message.as_str() })),
            ];
            if let Some(suggestions) = self.live.suggestions() {
                turn.push(("suggestions", suggestions));
            }
            self.attribution(&mut turn);
            self.store(Js::obj(turn), None, true).await?;
        }
        let current = text_of(&self.head().await?.prop("status"));
        if let Some(status) = settled_status(Settled::Failure, current.as_deref(), stopped) {
            let mut fields = vec![("status", Js::str(status)), ("endTime", now_iso())];
            if status == "failed" {
                fields.push(("error", Js::str(message.clone())));
            }
            self.update(fields).await?;
            self.complete(status, None);
        }
        Ok(if stopped { Outcome::Cancelled } else { Outcome::Failed(message) })
    }

    /// A follow-up that answered: `FollowUpExecutor`'s success path.
    async fn follow_up_done(
        &self,
        reply: Reply,
        calls: Option<Js>,
        stopped: bool,
    ) -> Result<Outcome, String> {
        let calls_value = calls.as_ref().map(to_value);
        let text = if stopped {
            reply.text.clone()
        } else {
            resolve_reply_text(Some(&json!(reply.text)), calls_value.as_ref())
        };
        let content = match (text.is_empty(), stopped) {
            (false, _) => text.clone(),
            (true, true) => String::new(),
            (true, false) => NO_TEXT.to_owned(),
        };
        let (_, timeline) = self.live.reply();
        let mut turn = vec![
            ("role", Js::str("assistant")),
            ("content", Js::str(content)),
            ("timestamp", now_iso()),
            ("turnIndex", Js::Num(0.0)),
            ("toolCalls", calls.clone().unwrap_or(Js::Undef)),
            ("timeline", Js::Arr(timeline)),
        ];
        if stopped {
            turn.extend([
                ("interrupted", Js::Bool(true)),
                ("interruptionReason", Js::str(STOPPED)),
            ]);
        }
        turn.push(("suggestions", self.live.suggestions().unwrap_or(Js::Undef)));
        turn.push(("tokenUsage", reply.usage.as_ref().map(js).unwrap_or(Js::Undef)));
        if let Some(model) = &reply.model {
            turn.push(("model", Js::str(model.clone())));
        }
        if self.turn_source != Js::Undef {
            turn.push(("turnSource", self.turn_source.clone()));
        }
        self.attribution(&mut turn);
        let effective = reply.model.clone();
        let usage_value = reply.usage.clone();
        let result = text.clone();
        let make = move |current: &Js| -> Vec<(&'static str, Js)> {
            let metadata = current.prop("metadata");
            let typed = match metadata.prop("type") {
                Js::Undef | Js::Null => Js::str("chat"),
                known => known,
            };
            let model = match &effective {
                Some(model) => Js::str(model.clone()),
                None => metadata.prop("model"),
            };
            let status = text_of(&current.prop("status"));
            let cancelled =
                stopped || matches!(status.as_deref(), Some("cancelling" | "cancelled"));
            let mut fields = vec![
                ("status", Js::str(if cancelled { "cancelled" } else { "completed" })),
                ("endTime", now_iso()),
            ];
            if !cancelled && is_stale_restart_error(text_of(&current.prop("error")).as_deref()) {
                fields.push(("error", Js::Null));
            }
            fields.push((
                "result",
                if result.is_empty() { Js::Undef } else { Js::str(result.clone()) },
            ));
            fields.push(("metadata", spread(&metadata, vec![("type", typed), ("model", model)])));
            fields.extend(token_updates(current, usage_value.as_ref()));
            fields
        };
        let finished = self.store(Js::obj(turn), Some(&make), true).await?;
        if let Some(event) = reply.user_message_event_id.clone().filter(|_| finished.turn_index > 0)
        {
            let (id, index) = (self.process.clone(), finished.turn_index - 1);
            blocking(&self.database, "store the message's provider id", move |db| {
                process::update_user_turn_field(db, &id, index, "sdk_event_id", &event).map(|_| ())
            })
            .await?;
        }
        self.token_usage(&finished, reply.usage.as_ref()).await?;
        let head = self.head().await?;
        let final_status =
            if head.prop("status") == Js::str("cancelled") { "cancelled" } else { "completed" };
        let model = reply.model.clone().or_else(|| self.picked.model.clone());
        self.performance(
            self.ordinal,
            model,
            self.picked.effort.clone(),
            reply.usage.as_ref(),
            final_status,
        )
        .await?;
        self.complete(final_status, None);
        Ok(self.follow_up_outcome(&head, stopped))
    }

    /// The lifecycle runner's answer after a follow-up: a chat that ended
    /// failed or cancelled fails the task with its error.
    fn follow_up_outcome(&self, head: &Js, stopped: bool) -> Outcome {
        if stopped {
            return Outcome::Cancelled;
        }
        let error = match head.prop("error") {
            Js::Undef => None,
            other => Some(to_value(&other)),
        };
        match process_lifecycle::follow_up_failure(
            text_of(&head.prop("status")).as_deref(),
            error.as_ref(),
        ) {
            Some(message) => Outcome::Failed(message),
            None => Outcome::Done(None),
        }
    }

    /// A follow-up that failed: `FollowUpExecutor`'s catch path.
    async fn follow_up_failed(&self, message: String, stopped: bool) -> Result<Outcome, String> {
        let strict_failed = self.picked.strict.clone().filter(|_| !stopped);
        let (content, timeline) = self.live.reply();
        let partial = !content.is_empty() || !timeline.is_empty();
        let keep = partial || stopped || message == PROMPT_NOT_DELIVERED_REASON;
        let mut turn = vec![
            ("role", Js::str("assistant")),
            ("content", Js::str(if keep { content } else { format!("Error: {message}") })),
            ("timestamp", now_iso()),
            ("turnIndex", Js::Num(0.0)),
            ("timeline", Js::Arr(if partial { timeline } else { Vec::new() })),
        ];
        if keep {
            turn.push(("interrupted", Js::Bool(true)));
            turn.push((
                "interruptionReason",
                Js::str(if stopped { STOPPED } else { message.as_str() }),
            ));
        }
        if partial {
            if let Some(suggestions) = self.live.suggestions() {
                turn.push(("suggestions", suggestions));
            }
        }
        if self.turn_source != Js::Undef {
            turn.push(("turnSource", self.turn_source.clone()));
        }
        self.attribution(&mut turn);
        let error = message.clone();
        let make = move |current: &Js| -> Vec<(&'static str, Js)> {
            let status = text_of(&current.prop("status"));
            let cancelled =
                stopped || matches!(status.as_deref(), Some("cancelling" | "cancelled"));
            let failed_at = now_iso();
            let mut fields = vec![
                ("status", Js::str(if cancelled { "cancelled" } else { "failed" })),
                ("endTime", failed_at.clone()),
                ("error", Js::str(error.clone())),
            ];
            if let Some(session) = &strict_failed {
                let metadata = current.prop("metadata");
                let typed = match metadata.prop("type") {
                    Js::Undef | Js::Null => Js::str("chat"),
                    known => known,
                };
                let resume = Js::obj(vec![
                    ("resumable", Js::Bool(false)),
                    ("reason", Js::str(STRICT_RESUME_FAILED_REASON)),
                    ("message", Js::str(STRICT_RESUME_FAILED_MESSAGE)),
                    ("failedAt", failed_at),
                    ("sdkSessionId", Js::str(session.clone())),
                ]);
                fields.push((
                    "metadata",
                    spread(&metadata, vec![("type", typed), ("stoppedChatResume", resume)]),
                ));
            }
            fields
        };
        self.store(Js::obj(turn), Some(&make), true).await?;
        let status = if stopped { "cancelled" } else { "errored" };
        self.performance(self.ordinal, self.picked.model.clone(), None, None, status).await?;
        let head = self.head().await?;
        let final_status =
            if head.prop("status") == Js::str("cancelled") { "cancelled" } else { "failed" };
        self.complete(final_status, None);
        Ok(self.follow_up_outcome(&head, stopped))
    }

    /// `settleEarlyFailure`: a follow-up that failed before its turn began.
    async fn early_failure(&self, message: String, stopped: bool) -> Result<Outcome, String> {
        let head = self.head().await?;
        let outcome = if stopped { Outcome::Cancelled } else { Outcome::Failed(message.clone()) };
        let status = text_of(&head.prop("status"));
        if head == Js::Undef || matches!(status.as_deref(), Some("failed" | "cancelled")) {
            return Ok(outcome);
        }
        if status.as_deref() == Some("cancelling") {
            self.update(vec![("status", Js::str("cancelled")), ("endTime", now_iso())]).await?;
            self.complete("cancelled", Some(0));
            return Ok(outcome);
        }
        let turn = Js::obj(vec![
            ("role", Js::str("assistant")),
            ("content", Js::Str(format!("Error: {message}"))),
            ("timestamp", now_iso()),
            ("turnIndex", Js::Num(0.0)),
            ("timeline", Js::Arr(Vec::new())),
        ]);
        let error = message.clone();
        let make = move |_: &Js| -> Vec<(&'static str, Js)> {
            vec![
                ("status", Js::str("failed")),
                ("endTime", now_iso()),
                ("error", Js::str(error.clone())),
            ]
        };
        self.store(turn, Some(&make), false).await?;
        self.complete("failed", Some(0));
        Ok(outcome)
    }
}

/// Makes a final turn's process updates from the chat's head.
type MakeUpdates = dyn Fn(&Js) -> Vec<(&'static str, Js)> + Send + Sync;

#[cfg(test)]
mod tests;
