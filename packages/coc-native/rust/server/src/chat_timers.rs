//! The timers of chats, when this front owns them
//! (`COC_STORE_OWNER_CHAT_TIMERS=server`): repeating messages (crons) and
//! one-shot wake-ups. For `node` they are coc's `server/cron/cron-executor.ts`
//! and `wakeup-executor.ts`.
//!
//! Both processes write the rows (`store::cron`): Node adds, pauses, resumes
//! and cancels them, then says which one changed (`chat_timers/changed`). A
//! timer that is due reads its row again before it does anything, so a change
//! that comes late or twice is harmless.
//!
//! This process decides what a due timer does. Node still sends the message
//! (the `cron-fire` and `wakeup-fire` queries), says when a cron's turn ended
//! (`chat_timers/cron_done`), and tells the open pages (the `chat-timer-changed`
//! event).
//!
//! The clocks start once Node is healthy ([`ChatTimers::start`]) and stop when
//! it closes (`chat_timers/stop`).

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;

use coc_base::store_owner::StoreId;
use coc_native_core::sandbox_manager::date_parse;
use coc_native_core::schedules::cron_policy::{
    complete_cron_tick, cron_tick_action, expire_cron, pause_cron, wakeup_delay_ms, CronTickAction,
    CronTickInput, CronTickOutcome,
};
use coc_native_core::schedules::iso_from_ms;
use coc_native_core::shared_runtime;
use coc_native_core::sqlite::{Database, Error, Parameters, Value as SqlValue};
use coc_native_core::store::cron::{self, CronRecord, WakeupRecord};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::chat_database::ChatDatabase;
use crate::internal::{ChannelError, ErrorCode, Registry};
use crate::rpc::{self, RpcError, Upstream};
use crate::services::pull_request_cache::now_ms;

/// How long ended wake-ups are kept (coc's `WAKEUP_RETENTION_MS`).
const WAKEUP_RETENTION_MS: f64 = 7.0 * 24.0 * 60.0 * 60.0 * 1000.0;
/// The longest sleep before the wall clock is read again: a computer that was
/// suspended or had its clock set still fires in time.
const LONGEST_SLEEP_MS: f64 = 30_000.0;
/// How long to wait before a due timer that could not read or write its row
/// tries again.
const TRY_AGAIN_MS: f64 = 60_000.0;
/// Wake-ups that continue a chat a restart cut off.
const RESTART_RESUME_PREFIX: &str = "restart-resume_";

#[derive(Clone)]
pub struct ChatTimers(Arc<Shared>);

struct Shared {
    chats: ChatDatabase,
    /// Set once Node is healthy and has chat timers on; no clock runs before.
    node: OnceLock<Upstream>,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
    /// The number of each timer's clock. A clock stops when it no longer finds
    /// its own.
    clocks: HashMap<Timer, u64>,
    numbers: u64,
    stopped: bool,
    /// The chats that have a cron's message queued or running.
    ticking: HashSet<String>,
    /// The cron messages each chat got since the start.
    ticks: HashMap<String, f64>,
    /// The wake-ups whose message is being sent.
    firing: HashSet<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Deserialize)]
#[serde(tag = "kind", content = "id", rename_all = "lowercase")]
enum Timer {
    Cron(String),
    Wakeup(String),
}

/// What a due cron does once its row says so.
enum Tick {
    Nothing,
    /// The row changed: tell the pages.
    Tell(&'static str),
    /// Try again at this time.
    Wait(f64),
    /// Send its message to this chat.
    Send(String),
}

/// Node's answer to `wakeup-fire`, once the turn has ended.
#[derive(Deserialize)]
struct Fired {
    /// Why the turn failed.
    error: Option<String>,
}

impl ChatTimers {
    pub fn new(chats: ChatDatabase) -> Self {
        Self(Arc::new(Shared { chats, node: OnceLock::new(), state: Mutex::default() }))
    }

    /// The calls Node makes.
    pub fn register(&self, registry: &mut Registry) {
        let store = StoreId::ChatTimers.as_str();
        let timers = self.clone();
        registry.register(store, "changed", move |body| {
            let timers = timers.clone();
            async move {
                let timer = argument::<Timer>(body)?;
                timers.changed(timer).await.map(|()| Value::Null).map_err(failed)
            }
        });
        let timers = self.clone();
        registry.register(store, "cron_done", move |body| {
            let timers = timers.clone();
            async move {
                #[derive(Deserialize)]
                struct Done {
                    id: String,
                    success: bool,
                }
                let Done { id, success } = argument(body)?;
                timers.cron_done(id, success).await.map(|()| Value::Null).map_err(failed)
            }
        });
        let timers = self.clone();
        registry.register(store, "fire_now", move |body| {
            let timers = timers.clone();
            async move {
                #[derive(Deserialize)]
                struct Now {
                    id: String,
                    note: Option<String>,
                }
                let Now { id, note } = argument(body)?;
                // The turn can take hours.
                tokio::spawn(timers.fire(id, note));
                Ok(Value::Null)
            }
        });
        let timers = self.clone();
        registry.register(store, "stop", move |_| {
            let mut state = timers.state();
            state.stopped = true;
            state.clocks.clear();
            async { Ok(Value::Null) }
        });
    }

    /// Start a clock for every active cron and pending wake-up. What came due
    /// while the server was down fires now.
    pub async fn start(self, node: Upstream) {
        match rpc::query_as::<bool>(&node, "chat-timers-on", &json!({})).await {
            Ok(true) => {}
            Ok(false) => return,
            Err(error) => {
                eprintln!(
                    "[coc-server] chat timers are off: cannot ask whether they are on: {error}"
                );
                return;
            }
        }
        // Before the rows are read: a change from now on sets its own clock.
        let _ = self.0.node.set(node);
        let read = self.with_rows(|database| {
            cron::ensure_crons_table(database)?;
            cron::ensure_wakeups_table(database)?;
            let cutoff = iso(now_ms() - WAKEUP_RETENTION_MS)?;
            cron::prune_terminal_wakeups(database, &cutoff)?;
            Ok((cron::active_crons(database)?, cron::pending_wakeups(database)?))
        });
        match read.await {
            Ok((crons, wakeups)) => {
                eprintln!(
                    "[coc-server] chat timers: {} active cron(s), {} pending wake-up(s)",
                    crons.len(),
                    wakeups.len()
                );
                crons.iter().for_each(|cron| self.arm_cron(cron));
                wakeups.iter().for_each(|wakeup| self.arm_wakeup(wakeup));
            }
            Err(error) => eprintln!("[coc-server] chat timers are off: {error}"),
        }
    }

    /// Go by a timer's row as it is now.
    async fn changed(&self, timer: Timer) -> Result<(), String> {
        // `start` reads every row.
        if self.0.node.get().is_none() {
            return Ok(());
        }
        self.state().clocks.remove(&timer);
        match timer {
            Timer::Cron(id) => {
                if let Some(cron) =
                    self.with_rows(move |database| cron::get_cron(database, &id)).await?
                {
                    self.arm_cron(&cron);
                }
            }
            Timer::Wakeup(id) => {
                let row = self.with_rows(move |database| cron::get_wakeup(database, &id)).await?;
                if let Some(wakeup) = row {
                    self.arm_wakeup(&wakeup);
                }
            }
        }
        Ok(())
    }

    // ------------------------------------------------------------------
    // Clocks
    // ------------------------------------------------------------------

    fn arm_cron(&self, cron: &CronRecord) {
        if cron.status != "active" {
            return;
        }
        // Without a readable next time: one interval from now.
        let next = cron.next_tick_at.as_deref().map(date_parse).filter(|next| !next.is_nan());
        self.arm(Timer::Cron(cron.id.clone()), next.unwrap_or_else(|| now_ms() + cron.interval_ms));
    }

    fn arm_wakeup(&self, wakeup: &WakeupRecord) {
        if wakeup.status == "pending" {
            let now = now_ms();
            let due = now + wakeup_delay_ms(date_parse(&wakeup.fires_at), now);
            self.arm(Timer::Wakeup(wakeup.id.clone()), due);
        }
    }

    /// Start `timer`'s clock, in place of the one it has.
    fn arm(&self, timer: Timer, due_ms: f64) {
        let mut state = self.state();
        if state.stopped {
            return;
        }
        state.numbers += 1;
        let number = state.numbers;
        state.clocks.insert(timer.clone(), number);
        drop(state);
        tokio::spawn(self.clone().run(timer, number, due_ms));
    }

    /// A clock's task.
    async fn run(self, timer: Timer, number: u64, due_ms: f64) {
        loop {
            let left = due_ms - now_ms();
            if left <= 0.0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(left.min(LONGEST_SLEEP_MS).ceil() as u64))
                .await;
            if self.state().clocks.get(&timer) != Some(&number) {
                return;
            }
        }
        // Whoever replaced or stopped this clock got here first.
        {
            let mut state = self.state();
            if state.clocks.get(&timer) != Some(&number) {
                return;
            }
            state.clocks.remove(&timer);
        }
        match timer {
            Timer::Cron(id) => self.tick(id).await,
            Timer::Wakeup(id) => self.fire(id, None).await,
        }
    }

    // ------------------------------------------------------------------
    // Crons
    // ------------------------------------------------------------------

    async fn tick(self, id: String) {
        let Some(node) = self.0.node.get() else { return };
        let (timers, cron_id) = (self.clone(), id.clone());
        let tick = self.with_rows(move |database| timers.decide(database, &cron_id)).await;
        let process_id = match tick {
            Ok(Tick::Nothing) => return,
            Ok(Tick::Tell(event)) => return tell(node, event, &id).await,
            Ok(Tick::Wait(due_ms)) => return self.arm(Timer::Cron(id), due_ms),
            Ok(Tick::Send(process_id)) => process_id,
            Err(error) => {
                eprintln!("[coc-server] cron {id} could not tick: {error}");
                return self.arm(Timer::Cron(id), now_ms() + TRY_AGAIN_MS);
            }
        };
        *self.state().ticks.entry(process_id).or_default() += 1.0;
        if let Err(error) = rpc::slow_query(node, "cron-fire", &json!({ "id": id })).await {
            eprintln!("[coc-server] cron {id} could not send its message: {error}");
            if let Err(error) = self.cron_done(id.clone(), false).await {
                eprintln!("[coc-server] cron {id} could not record that: {error}");
                self.arm(Timer::Cron(id), now_ms() + TRY_AGAIN_MS);
            }
        }
    }

    /// What a due cron does; its chat counts as ticking from then on when that
    /// is to send the message.
    fn decide(&self, database: &Database, id: &str) -> Result<Tick, Error> {
        let Some(mut cron) = cron::get_cron(database, id)? else { return Ok(Tick::Nothing) };
        let process_status = chat(database, &cron.process_id)?.map(|(status, _)| status);
        let now = now_ms();
        let (wakeup_count, inflight) = {
            let mut state = self.state();
            let count = state.ticks.get(&cron.process_id).copied().unwrap_or_default();
            (count, !state.ticking.insert(cron.process_id.clone()))
        };
        let action = cron_tick_action(&CronTickInput {
            status: cron.status.clone(),
            expires_at_ms: date_parse(&cron.expires_at),
            now_ms: now,
            wakeup_count,
            inflight,
            process_status,
        });
        if action != CronTickAction::Enqueue && !inflight {
            self.state().ticking.remove(&cron.process_id);
        }
        let tick = match action {
            CronTickAction::SkipInactive => return Ok(Tick::Nothing),
            CronTickAction::Enqueue => return Ok(Tick::Send(cron.process_id)),
            CronTickAction::Expire => {
                expire_cron(&mut cron);
                Tick::Tell("cron-expired")
            }
            CronTickAction::Pause(reason) => {
                pause_cron(&mut cron, &reason);
                Tick::Tell("cron-paused")
            }
            CronTickAction::Reschedule(_) => Tick::Wait(next_tick(&mut cron, now)?),
        };
        cron::update_cron(database, &cron)?;
        Ok(tick)
    }

    /// The turn of a cron's message ended.
    async fn cron_done(&self, id: String, success: bool) -> Result<(), String> {
        let (timers, cron_id) = (self.clone(), id.clone());
        let done = self.with_rows(move |database| {
            let Some(mut cron) = cron::get_cron(database, &cron_id)? else { return Ok(None) };
            timers.state().ticking.remove(&cron.process_id);
            let now = now_ms();
            let outcome =
                complete_cron_tick(&mut cron, success, now).map_err(Error::InvalidArgument)?;
            let event = match outcome {
                CronTickOutcome::Ignored => return Ok(None),
                CronTickOutcome::Paused => "cron-paused",
                CronTickOutcome::Reschedule => {
                    next_tick(&mut cron, now)?;
                    "cron-tick"
                }
            };
            cron::update_cron(database, &cron)?;
            Ok(Some((cron, event)))
        });
        // Before `start` there is no one to tell, and `start` sets the clock.
        if let (Some((cron, event)), Some(node)) = (done.await?, self.0.node.get()) {
            self.arm_cron(&cron);
            tell(node, event, &id).await;
        }
        Ok(())
    }

    // ------------------------------------------------------------------
    // Wake-ups
    // ------------------------------------------------------------------

    /// Send a wake-up's message, after `note` when it comes early, and record
    /// how its turn ended.
    async fn fire(self, id: String, note: Option<String>) {
        let Some(node) = self.0.node.get() else { return };
        {
            let mut state = self.state();
            if state.stopped || !state.firing.insert(id.clone()) {
                return;
            }
            state.clocks.remove(&Timer::Wakeup(id.clone()));
        }
        let fired = self.fire_once(node, &id, note).await;
        self.state().firing.remove(&id);
        match fired {
            Ok(Some(event)) => tell(node, event, &id).await,
            Ok(None) => {}
            Err(error) => {
                eprintln!("[coc-server] wake-up {id} could not fire: {error}");
                self.arm(Timer::Wakeup(id), now_ms() + TRY_AGAIN_MS);
            }
        }
    }

    /// The event that says what became of the wake-up; `None` when it was not
    /// waiting any more, or Node went away during its turn, which leaves it
    /// for the next start.
    async fn fire_once(
        &self,
        node: &Upstream,
        id: &str,
        note: Option<String>,
    ) -> Result<Option<&'static str>, String> {
        let wakeup_id = id.to_owned();
        let still_wanted = self.with_rows(move |database| {
            let waiting = cron::get_wakeup(database, &wakeup_id)?.filter(|w| w.status == "pending");
            let Some(wakeup) = waiting else { return Ok(None) };
            let wanted = resumes(database, &wakeup)?;
            if !wanted {
                cron::cancel_wakeup(database, &wakeup_id)?;
            }
            Ok(Some(wanted))
        });
        match still_wanted.await? {
            None => return Ok(None),
            Some(false) => return Ok(Some("wakeup-cancelled")),
            Some(true) => {}
        }
        let body = json!({ "id": id, "note": note });
        let failure = match rpc::query_and_wait(node, "wakeup-fire", &body).await {
            Ok(answer) => match serde_json::from_value::<Fired>(answer) {
                Ok(fired) => fired.error,
                Err(error) => Some(format!("undecodable response: {error}")),
            },
            Err(RpcError::Transport(error)) => {
                eprintln!(
                    "[coc-server] lost the Node server during the turn of wake-up {id}: {error}"
                );
                return Ok(None);
            }
            Err(error) => Some(error.to_string()),
        };
        let wakeup_id = id.to_owned();
        let recorded = self.with_rows(move |database| {
            let now = iso(now_ms())?;
            Ok(match failure {
                None => {
                    cron::mark_wakeup_fired(database, &wakeup_id, &now)?;
                    "wakeup-fired"
                }
                Some(reason) => {
                    cron::mark_wakeup_failed(database, &wakeup_id, &reason, &now)?;
                    "wakeup-failed"
                }
            })
        });
        recorded.await.map(Some)
    }

    // ------------------------------------------------------------------

    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// `work` in one transaction, which Node's writes can't come between.
    async fn with_rows<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Database) -> Result<T, Error> + Send + 'static,
    ) -> Result<T, String> {
        let database = self.0.chats.get().ok_or("the chat database is not open")?;
        tokio::task::spawn_blocking(move || database.transaction(|| work(&database)))
            .await
            .map_err(|error| error.to_string())?
            .map_err(|error| error.to_string())
    }
}

/// Set a cron's next tick one interval after `now`, and answer it.
fn next_tick(cron: &mut CronRecord, now: f64) -> Result<f64, Error> {
    let next = now + cron.interval_ms;
    cron.next_tick_at = Some(iso(next)?);
    Ok(next)
}

fn iso(ms: f64) -> Result<String, Error> {
    iso_from_ms(ms).map_err(Error::InvalidArgument)
}

/// Whether a wake-up may still fire. One that continues a chat a restart cut
/// off may be overdue at the start, before that chat was cleaned up: only the
/// chat's own, still current one may.
fn resumes(database: &Database, wakeup: &WakeupRecord) -> Result<bool, Error> {
    if !wakeup.id.starts_with(RESTART_RESUME_PREFIX) {
        return Ok(true);
    }
    let Some((status, metadata)) = chat(database, &wakeup.process_id)? else { return Ok(false) };
    let pending = shared_runtime::call("readPendingRestartResume", &json!([metadata, status]))
        .map_err(|error| Error::InvalidArgument(error.to_owned()))?;
    Ok(pending["wakeupId"] == *wakeup.id)
}

/// A chat's status and metadata.
fn chat(database: &Database, id: &str) -> Result<Option<(String, Value)>, Error> {
    let row = database
        .prepare("SELECT status, metadata FROM processes WHERE id = ?")
        .get(&Parameters::Positional(vec![SqlValue::Text(id.to_owned())]))?;
    Ok(row.map(|row| {
        let text = |name: &str| match row.get(name) {
            Some(SqlValue::Text(text)) => text.as_str(),
            _ => "",
        };
        (text("status").to_owned(), serde_json::from_str(text("metadata")).unwrap_or_default())
    }))
}

/// Tell the open pages that a timer changed; `event` is the page's own name for it.
async fn tell(node: &Upstream, event: &str, id: &str) {
    rpc::send_event(node, "chat-timer-changed", &json!({ "type": event, "id": id })).await;
}

fn argument<T: serde::de::DeserializeOwned>(body: Value) -> Result<T, ChannelError> {
    serde_json::from_value(body)
        .map_err(|error| ChannelError::new(ErrorCode::InvalidArgument, error.to_string()))
}

fn failed(error: String) -> ChannelError {
    ChannelError::new(ErrorCode::Internal, error)
}
