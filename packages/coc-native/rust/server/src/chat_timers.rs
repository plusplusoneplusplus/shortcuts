//! The timers of chats, when this front owns them
//! (`COC_STORE_OWNER_CHAT_TIMERS=server`): repeating messages (crons) and
//! one-shot wake-ups. For `node` they are coc's `server/cron/cron-executor.ts`
//! and `wakeup-executor.ts`.
//!
//! Both processes write the rows (`store::cron`): each adds, pauses, resumes
//! and cancels them for the requests it answers, and Node then says which one
//! changed (`chat_timers/changed`). A
//! timer that is due reads its row again before it does anything, so a change
//! that comes late or twice is harmless.
//!
//! This process decides what a due timer does, and Node tells the open pages
//! (the `chat-timer-changed` event). Who sends the message is who owns that:
//!
//! - [`ChatDelivery`]: this process, once for each time a timer is due, also
//!   when it or Node went away in between. A cron's receipt names the time it
//!   was due, which its row keeps until the turn has ended.
//! - else Node (the `cron-fire` and `wakeup-fire` queries), which says when a
//!   cron's turn ended (`chat_timers/cron_done`). A wake-up whose turn a restart
//!   cuts off is sent again.
//!
//! The clocks start once Node is healthy ([`ChatTimers::start`]) and stop when
//! it closes (`chat_timers/stop`).

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

use coc_base::store_owner::StoreId;
use coc_native_core::processes::waiting_message::{start_of, Kind, Note};
use coc_native_core::ralph::json::Js;
use coc_native_core::sandbox_manager::date_parse;
use coc_native_core::schedules::cron_policy::{
    cancel_cron, complete_cron_tick, cron_tick_action, expire_cron, pause_active_cron, pause_cron,
    resume_cron, wakeup_delay_ms, wakeup_times, CronResume, CronTickAction, CronTickInput,
    CronTickOutcome,
};
use coc_native_core::schedules::iso_from_ms;
use coc_native_core::shared_runtime;
use coc_native_core::sqlite::{Database, Error};
use coc_native_core::store::chat_move::chats_of;
use coc_native_core::store::cron::{self, CronRecord, WakeupRecord};
use coc_native_core::store::process::get_status_and_metadata;
use coc_native_core::thread_moves::sides;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;

use crate::chat_database::ChatDatabase;
use crate::chat_delivery::{ChatDelivery, Message, Outcome};
use crate::clocks::Clocks;
use crate::internal::{argument, ChannelError, ErrorCode, Registry};
use crate::rpc::{self, RpcError, Upstream};
use crate::services::pull_request_cache::now_ms;
use crate::startup_retry;
use crate::timer_lane::{Handover, Lane, Place};

/// How long ended wake-ups are kept (coc's `WAKEUP_RETENTION_MS`).
const WAKEUP_RETENTION_MS: f64 = 7.0 * 24.0 * 60.0 * 60.0 * 1000.0;
/// How long to wait before a due timer that could not read or write its row
/// tries again.
const TRY_AGAIN_MS: f64 = 60_000.0;
/// How much of a cron's prompt names its task when it has no description.
const NAME_LENGTH: usize = 40;
/// Wake-ups that continue a chat a restart cut off.
const RESTART_RESUME_PREFIX: &str = "restart-resume_";

#[derive(Clone)]
pub struct ChatTimers(Arc<Shared>);

struct Shared {
    chats: ChatDatabase,
    /// Sends the messages; Node does when `None`.
    delivery: Option<ChatDelivery>,
    /// Set once Node is healthy and has chat timers on; no clock runs before.
    node: OnceLock<Upstream>,
    /// Whether chat timers are on: `None` until Node said.
    known: tokio::sync::watch::Sender<Option<bool>>,
    clocks: Clocks<Timer>,
    stop: CancellationToken,
    /// Due timers hand their messages over earliest due first.
    lane: Arc<Lane>,
    state: Mutex<State>,
}

#[derive(Default)]
struct State {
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
    /// Send its message.
    Send(Box<CronRecord>),
}

/// Node's answer to `wakeup-fire`, once the turn has ended.
#[derive(Deserialize)]
struct Fired {
    /// Why the turn failed.
    error: Option<String>,
}

/// What a person does with a cron.
#[derive(Clone, Copy, Debug)]
pub enum CronChange {
    Pause,
    Resume,
    /// For good; it stays listed.
    Cancel,
}

/// Whether the chat waits for a move to another server, or has moved by now.
fn moving(database: &Database, process_id: &str) -> Result<bool, Error> {
    let Some((_, metadata)) = chat(database, process_id)? else { return Ok(false) };
    let workspace = metadata["workspaceId"].as_str().unwrap_or_default();
    sides::holds(database, workspace).map_err(Error::InvalidArgument)
}

impl ChatTimers {
    pub fn new(chats: ChatDatabase, delivery: Option<ChatDelivery>) -> Self {
        Self(Arc::new(Shared {
            chats,
            delivery,
            node: OnceLock::new(),
            known: tokio::sync::watch::Sender::new(None),
            clocks: Clocks::new(now_ms),
            stop: CancellationToken::new(),
            lane: Arc::default(),
            state: Mutex::default(),
        }))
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
                timers.turn_done(id, success).await.map(|()| Value::Null).map_err(failed)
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
                tokio::spawn(timers.fire(id, note, None));
                Ok(Value::Null)
            }
        });
        let timers = self.clone();
        registry.register(store, "stop", move |_| {
            timers.0.stop.cancel();
            timers.0.clocks.stop();
            async { Ok(Value::Null) }
        });
    }

    /// Start a clock for every active cron and pending wake-up. What came due
    /// while the server was down fires now.
    pub async fn start(self, node: Upstream, stop: CancellationToken) {
        let enabled = tokio::select! {
            biased;
            () = self.0.stop.cancelled() => return,
            enabled = startup_retry::until_ready(
                &stop,
                "[coc-server] chat timers: checking whether they are on",
                || async { rpc::query_as::<bool>(&node, "chat-timers-on", &json!({})).await },
            ) => enabled,
        };
        match enabled {
            Some(true) => {}
            Some(false) => {
                self.0.known.send_replace(Some(false));
                return;
            }
            // Stopped before Node said.
            None => return,
        }
        // Before the rows are read: a change from now on sets its own clock.
        let _ = self.0.node.set(node);
        self.0.known.send_replace(Some(true));
        let read = self.0.chats.transaction(|database| {
            cron::ensure_crons_table(database)?;
            cron::ensure_wakeups_table(database)?;
            let cutoff = iso(now_ms() - WAKEUP_RETENTION_MS)?;
            cron::prune_terminal_wakeups(database, &cutoff)?;
            Ok((cron::active_crons(database)?, cron::pending_wakeups(database)?))
        });
        match read.await {
            Ok((crons, wakeups)) => {
                startup_retry::say(format_args!(
                    "[coc-server] chat timers: {} active cron(s), {} pending wake-up(s)",
                    crons.len(),
                    wakeups.len()
                ));
                crons.iter().for_each(|cron| self.arm_cron(cron));
                wakeups.iter().for_each(|wakeup| self.arm_wakeup(wakeup));
            }
            Err(error) => {
                startup_retry::say(format_args!("[coc-server] chat timers are off: {error}"));
            }
        }
    }

    /// Go by a timer's row as it is now.
    async fn changed(&self, timer: Timer) -> Result<(), String> {
        // `start` reads every row.
        if self.0.node.get().is_none() {
            return Ok(());
        }
        self.0.clocks.clear(&timer);
        match timer {
            Timer::Cron(id) => {
                if let Some(cron) =
                    self.0.chats.transaction(move |database| cron::get_cron(database, &id)).await?
                {
                    self.arm_cron(&cron);
                }
            }
            Timer::Wakeup(id) => {
                let row = self
                    .0
                    .chats
                    .transaction(move |database| cron::get_wakeup(database, &id))
                    .await?;
                if let Some(wakeup) = row {
                    self.arm_wakeup(&wakeup);
                }
            }
        }
        Ok(())
    }

    // ------------------------------------------------------------------
    // What a person or an agent changes
    // ------------------------------------------------------------------

    /// Whether Node said that crons are on.
    pub fn on(&self) -> bool {
        self.0.node.get().is_some()
    }

    /// Whether crons and wake-ups are on, once Node said; waits up to `limit`
    /// for that after a start. `None`: Node has not said within it.
    pub async fn known_on(&self, limit: std::time::Duration) -> Option<bool> {
        let mut known = self.0.known.subscribe();
        let said = known.wait_for(Option::is_some);
        let said = tokio::time::timeout(limit, async { said.await.map(|on| *on) }).await;
        said.ok()?.ok().flatten()
    }

    pub async fn add_cron(&self, cron: CronRecord) -> Result<(), String> {
        let id = cron.id.clone();
        let add = move |database: &Database| {
            cron::ensure_crons_table(database)?;
            cron::insert_cron(database, &cron)
        };
        self.0.chats.transaction(add).await?;
        // Before `start` there is no one to tell, and `start` sets the clock.
        if let Some(node) = self.0.node.get() {
            self.changed(Timer::Cron(id.clone())).await?;
            tell(node, "cron-created", &id).await;
        }
        Ok(())
    }

    /// Add a wake-up that is due in `delay_ms`.
    pub async fn add_wakeup(&self, wakeup: WakeupRecord, delay_ms: f64) -> Result<(), String> {
        self.add_wakeup_when(wakeup, delay_ms, |_| Ok(true)).await.map(drop)
    }

    /// Add it if `store`, in the same transaction, says so; whether it did.
    pub async fn add_wakeup_when(
        &self,
        mut wakeup: WakeupRecord,
        delay_ms: f64,
        store: impl FnOnce(&Database) -> Result<bool, Error> + Send + 'static,
    ) -> Result<bool, String> {
        (wakeup.created_at, wakeup.fires_at) = wakeup_times(now_ms(), delay_ms)?;
        let id = wakeup.id.clone();
        let add = move |database: &Database| {
            cron::ensure_wakeups_table(database)?;
            let stored = store(database)?;
            if stored {
                cron::insert_wakeup(database, &wakeup)?;
            }
            Ok(stored)
        };
        let added = self.0.chats.transaction(add).await?;
        if added {
            self.changed(Timer::Wakeup(id)).await?;
        }
        Ok(added)
    }

    pub async fn cron(&self, id: String) -> Result<Option<CronRecord>, String> {
        self.0.chats.transaction(move |database| cron::get_cron(database, &id)).await
    }

    /// A chat's crons, newest first.
    pub async fn crons_of(&self, chat: String) -> Result<Vec<CronRecord>, String> {
        self.0.chats.transaction(move |database| cron::crons_by_process(database, &chat)).await
    }

    /// Change a cron; answers it, or why it can't. `None`: it is gone.
    pub async fn change_cron(
        &self,
        id: String,
        change: CronChange,
    ) -> Result<Option<Result<CronRecord, String>>, String> {
        let cron_id = id.clone();
        let changed = self.0.chats.transaction(move |database| {
            let Some(mut cron) = cron::get_cron(database, &cron_id)? else { return Ok(None) };
            let mut error = None;
            let event = match change {
                CronChange::Pause => match pause_active_cron(&mut cron, "user-paused") {
                    Ok(()) => "cron-paused",
                    Err(error) => return Ok(Some((None, Err(error)))),
                },
                CronChange::Resume => {
                    let expires_at = date_parse(&cron.expires_at);
                    match resume_cron(&mut cron, now_ms(), expires_at)
                        .map_err(Error::InvalidArgument)?
                    {
                        CronResume::Resumed => "cron-resumed",
                        CronResume::Refused(error) => return Ok(Some((None, Err(error)))),
                        CronResume::Expired(why) => {
                            error = Some(why);
                            "cron-expired"
                        }
                    }
                }
                CronChange::Cancel => {
                    cancel_cron(&mut cron);
                    "cron-cancelled"
                }
            };
            cron::update_cron(database, &cron)?;
            Ok(Some((Some(event), error.map_or(Ok(cron), Err))))
        });
        let Some((event, changed)) = changed.await? else { return Ok(None) };
        if let (Some(event), Some(node)) = (event, self.0.node.get()) {
            self.changed(Timer::Cron(id.clone())).await?;
            tell(node, event, &id).await;
        }
        Ok(Some(changed))
    }

    /// Set the clocks of the timers that came with the chats of `workspace`.
    pub(crate) async fn arm_workspace(&self, workspace: &str) -> Result<(), String> {
        for timer in self.of_workspace(workspace).await? {
            self.changed(timer).await?;
        }
        Ok(())
    }

    /// Cancel the timers of `workspace`, whose chats go on elsewhere.
    pub(crate) async fn cancel_workspace(&self, workspace: &str) -> Result<(), String> {
        for timer in self.of_workspace(workspace).await? {
            match timer {
                Timer::Cron(id) => drop(self.change_cron(id, CronChange::Cancel).await?),
                Timer::Wakeup(id) => self.cancel_wakeup(id).await?,
            }
        }
        Ok(())
    }

    async fn of_workspace(&self, workspace: &str) -> Result<Vec<Timer>, String> {
        let workspace = workspace.to_owned();
        let read = self.0.chats.transaction(move |database| {
            cron::ensure_crons_table(database)?;
            cron::ensure_wakeups_table(database)?;
            let mut timers = Vec::new();
            for chat in chats_of(database, &workspace)? {
                let crons = cron::crons_by_process(database, &chat)?.into_iter();
                let crons = crons.filter(|cron| cron.status == "active");
                timers.extend(crons.map(|cron| Timer::Cron(cron.id)));
                let wakeups = cron::wakeups_by_process(database, &chat)?.into_iter();
                let wakeups = wakeups.filter(|wakeup| wakeup.status == "pending");
                timers.extend(wakeups.map(|wakeup| Timer::Wakeup(wakeup.id)));
            }
            Ok(timers)
        });
        read.await
    }

    pub async fn cancel_wakeup(&self, id: String) -> Result<(), String> {
        let wakeup_id = id.clone();
        let cancel = move |database: &Database| cron::cancel_wakeup(database, &wakeup_id);
        if self.0.chats.transaction(cancel).await? {
            self.0.clocks.clear(&Timer::Wakeup(id.clone()));
            if let Some(node) = self.0.node.get() {
                tell(node, "wakeup-cancelled", &id).await;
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
            let fires_at = date_parse(&wakeup.fires_at);
            let due = now + wakeup_delay_ms(fires_at, now);
            // An overdue one goes by when it was due, like a cron.
            let since = if fires_at.is_nan() { due } else { fires_at.min(due) };
            self.arm_since(Timer::Wakeup(wakeup.id.clone()), due, since);
        }
    }

    fn arm(&self, timer: Timer, due_ms: f64) {
        self.arm_since(timer, due_ms, due_ms);
    }

    /// Fire `timer` at `due_ms`, in the lane as one due since `since_ms`.
    fn arm_since(&self, timer: Timer, due_ms: f64, since_ms: f64) {
        // One that is due already takes its place now, before any of those set
        // with it can go: they all go at once, and must go in due order.
        let place = (due_ms <= now_ms()).then(|| self.0.lane.join(since_ms));
        self.0.clocks.set(timer.clone(), due_ms, self.clone().due(timer, since_ms, place));
    }

    async fn due(self, timer: Timer, since_ms: f64, place: Option<Place>) {
        let place = place.unwrap_or_else(|| self.0.lane.join(since_ms));
        let handover = place.first().await;
        match timer {
            Timer::Cron(id) => self.tick(id, handover).await,
            Timer::Wakeup(id) => self.fire(id, None, Some(handover)).await,
        }
    }

    // ------------------------------------------------------------------
    // Crons
    // ------------------------------------------------------------------

    /// `handover` is let go once Node or the chat has the message.
    async fn tick(self, id: String, handover: Handover) {
        let Some(node) = self.0.node.get() else { return };
        let (timers, cron_id) = (self.clone(), id.clone());
        let tick =
            self.0.chats.transaction(move |database| timers.decide(database, &cron_id)).await;
        let cron = match tick {
            Ok(Tick::Nothing) => return,
            Ok(Tick::Tell(event)) => return tell(node, event, &id).await,
            Ok(Tick::Wait(due_ms)) => return self.arm(Timer::Cron(id), due_ms),
            Ok(Tick::Send(cron)) => cron,
            Err(error) => {
                eprintln!("[coc-server] cron {id} could not tick: {error}");
                return self.arm(Timer::Cron(id), now_ms() + TRY_AGAIN_MS);
            }
        };
        *self.state().ticks.entry(cron.process_id.clone()).or_default() += 1.0;
        if let Some(delivery) = &self.0.delivery {
            let what = filled(Some(&cron.description)).map(str::to_owned);
            let what = what.unwrap_or_else(|| start_of(&cron.prompt, NAME_LENGTH));
            let message = Message {
                chat: &cron.process_id,
                note: Note {
                    receipt: &cron_receipt(&cron),
                    text: &cron.prompt,
                    model: filled(cron.model.as_deref()),
                    source: source("cron", "cronId", &id),
                    kind: Kind::Timer,
                },
                name: Some(&format!("[Cron] {what}")),
            };
            let sent = delivery.send_then(node, &message, || handover.done()).await;
            let done = match sent {
                // Someone who takes the message back is not a failure.
                Ok(outcome) => {
                    let good = matches!(outcome, Outcome::Completed | Outcome::Removed);
                    self.cron_done(id.clone(), good).await
                }
                Err(error) => Err(error),
            };
            if let Err(error) = done {
                eprintln!("[coc-server] cron {id} could not send its message: {error}");
                self.state().ticking.remove(&cron.process_id);
                self.arm(Timer::Cron(id), now_ms() + TRY_AGAIN_MS);
            }
            return;
        }
        let fired = rpc::slow_query(node, "cron-fire", &json!({ "id": id })).await;
        drop(handover);
        if let Err(error) = fired {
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
        if moving(database, &cron.process_id)? {
            return Ok(Tick::Wait(now_ms() + TRY_AGAIN_MS));
        }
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
            CronTickAction::Enqueue => return Ok(Tick::Send(Box::new(cron))),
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

    /// What Node's `cron_done` says: the turn of a cron's message ended
    /// ([`crate::turn_after`] says so for a turn that ran here).
    pub(crate) async fn turn_done(&self, id: String, success: bool) -> Result<(), String> {
        if self.0.delivery.is_some() {
            // The message is followed here.
            return Ok(());
        }
        self.cron_done(id, success).await
    }

    /// The turn of a cron's message ended.
    async fn cron_done(&self, id: String, success: bool) -> Result<(), String> {
        let (timers, cron_id) = (self.clone(), id.clone());
        let done = self.0.chats.transaction(move |database| {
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
    /// `handover`, of a wake-up that came due, is let go once Node or the chat
    /// has the message.
    async fn fire(self, id: String, note: Option<String>, handover: Option<Handover>) {
        let Some(node) = self.0.node.get() else { return };
        {
            let clocks = &self.0.clocks;
            if clocks.stopped() || !self.state().firing.insert(id.clone()) {
                return;
            }
            clocks.clear(&Timer::Wakeup(id.clone()));
        }
        let fired = self.fire_once(node, &id, note, handover).await;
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
        handover: Option<Handover>,
    ) -> Result<Option<&'static str>, String> {
        let handed_over = || {
            if let Some(handover) = &handover {
                handover.done();
            }
        };
        let wakeup_id = id.to_owned();
        let still_wanted = self.0.chats.transaction(move |database| {
            let waiting = cron::get_wakeup(database, &wakeup_id)?.filter(|w| w.status == "pending");
            let Some(wakeup) = waiting else { return Ok(None) };
            if moving(database, &wakeup.process_id)? {
                return Err(Error::InvalidArgument("its thread is being moved".into()));
            }
            let wanted = resumes(database, &wakeup)?;
            if !wanted {
                cron::cancel_wakeup(database, &wakeup_id)?;
            }
            Ok(Some(wanted.then_some(wakeup)))
        });
        let wakeup = match still_wanted.await? {
            None => return Ok(None),
            Some(None) => return Ok(Some("wakeup-cancelled")),
            Some(Some(wakeup)) => wakeup,
        };
        let failure = if let Some(delivery) = &self.0.delivery {
            let text = match note.as_deref().filter(|note| !note.is_empty()) {
                Some(note) => format!("{note}\n\n{}", wakeup.prompt),
                None => wakeup.prompt.clone(),
            };
            let message = Message {
                chat: &wakeup.process_id,
                note: Note {
                    receipt: &format!("wakeup:{id}"),
                    text: &text,
                    model: filled(wakeup.model.as_deref()),
                    source: source("wakeup", "wakeupId", id),
                    kind: Kind::Timer,
                },
                name: None,
            };
            delivery.send_then(node, &message, handed_over).await?.failure()
        } else {
            let body = json!({ "id": id, "note": note });
            match rpc::query_and_wait(node, "wakeup-fire", &body).await {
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
            }
        };
        let wakeup_id = id.to_owned();
        let recorded = self.0.chats.transaction(move |database| {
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
}

fn filled(text: Option<&str>) -> Option<&str> {
    text.filter(|text| !text.is_empty())
}

fn source(kind: &str, key: &str, id: &str) -> Js {
    Js::obj(vec![("source", Js::str(kind)), (key, Js::str(id))])
}

/// The same for as long as a tick is not over, which moves its time.
fn cron_receipt(cron: &CronRecord) -> String {
    let due = cron.next_tick_at.as_deref().unwrap_or_default();
    format!("cron:{}:{}:{due}", cron.id, cron.tick_count)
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
    Ok(get_status_and_metadata(database, id)?
        .map(|(status, metadata)| (status, serde_json::from_str(&metadata).unwrap_or_default())))
}

/// Tell the open pages that a timer changed; `event` is the page's own name for it.
async fn tell(node: &Upstream, event: &str, id: &str) {
    rpc::send_event(node, "chat-timer-changed", &json!({ "type": event, "id": id })).await;
}

fn failed(error: String) -> ChannelError {
    ChannelError::new(ErrorCode::Internal, error)
}
